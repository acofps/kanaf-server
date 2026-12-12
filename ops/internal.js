import express from "express";
import crypto from "node:crypto";
import { query } from "../db/pool.js";
import { documentSlotStats } from "../invoicing/slot.js";
import { sweepDueCampaigns } from "../notifications/scheduler.js";
import { sweepDailyReminders } from "../notifications/reminders.js";
import { sweepAutoRenewals } from "../billing/autorenew.js";
import { serverError, expectedUnavailable } from "./http-errors.js";

/* ============================================================
   نقطة تشغيل محمية للمجدول + تنظيف الرموز المنتهية
   KANAF-ORD-0001: R15-14 · R15-15 · X10

   ------------------------------------------------------------
   لماذا
   ------------------------------------------------------------
   المسح كان يعمل على هامش طلبات المستخدمين فقط (sweepMiddleware):
   بلا حركة مرور لا تذكير ولا حملة مجدولة. هذه النقطة تسمح لمشغّل
   خارجي بسيط (Render Cron Job أو cron على cPanel أو أي خدمة تنادي
   عنواناً) بتشغيل نفس الدالتين في موعدهما — بلا Redis ولا Queue.

   ------------------------------------------------------------
   الحماية
   ------------------------------------------------------------
   • سرّ مستقل SWEEP_TRIGGER_TOKEN (لا SETUP_TOKEN: ذاك يفتح إنشاء
     المالك والترحيلات، ولا يجوز أن يقيم في مهمة دورية).
   • غيابه = النقطة معطّلة (404) — السلوك الحالي للإنتاج لا يتغيّر.
   • الرمز في ترويسة X-Sweep-Token فقط (لا في العنوان فيُكتب في السجلات)،
     ومقارنته بزمن ثابت.
   • التشغيل نفسه آمن للتكرار والتزامن: الأقفال الاستشارية في
     الدالتين تجعل النداء الثاني ينسحب، وقيود الفرادة تمنع التكرار.
   تفعيل المشغّل الخارجي قرار تشغيلي (D-07 في الأمر) — الكود جاهز.

   ------------------------------------------------------------
   التنظيف (R15-15)
   ------------------------------------------------------------
   يحذف بدفعات محدودة: أكواد التحقق المنتهية أو المستهلكة، وجلسات
   التجديد الملغاة أو المنتهية — الأقدم من AUTH_CLEANUP_RETENTION_DAYS.
   لا يمسّ جلسة فعّالة (غير ملغاة ولم تنتهِ) ولا كوداً صالحاً أبداً.
   غياب المتغيّر = لا تنظيف إطلاقاً: مدة الاحتفاظ قرار سياسة (D-01).
   ============================================================ */
export const internalRouter = express.Router();

const state = {
  lastRunAt: null, lastSuccessAt: null, lastFailureAt: null, lastFailureReason: null,
  lastResult: null, runs: 0,
};
export function internalSweepState() { return { ...state }; }

function tokenOk(req) {
  const expected = process.env.SWEEP_TRIGGER_TOKEN;
  const given = String(req.headers["x-sweep-token"] || "");
  if (!expected || expected.length < 24 || !given) return false;
  const h = (v) => crypto.createHash("sha256").update(v).digest();
  return crypto.timingSafeEqual(h(given), h(expected));
}

export async function cleanupExpiredAuthArtifacts({ retentionDays, batch = 500, maxBatches = 20 } = {}) {
  if (!Number.isInteger(retentionDays) || retentionDays < 1) throw new Error("retention_days_required");
  const counts = { verification_codes: 0, sessions: 0, login_unknown: 0, admin_ip: 0, batches: 0 };
  for (let i = 0; i < maxBatches; i++) {
    const a = await query(
      `DELETE FROM email_verification_codes WHERE id IN (
         SELECT id FROM email_verification_codes
         WHERE (consumed_at IS NOT NULL OR expires_at < now())
           AND created_at < now() - ($1 || ' days')::interval
         LIMIT $2)`, [String(retentionDays), batch]);
    const b = await query(
      `DELETE FROM user_sessions WHERE id IN (
         SELECT id FROM user_sessions
         WHERE (revoked_at IS NOT NULL OR expires_at < now())
           AND COALESCE(revoked_at, expires_at) < now() - ($1 || ' days')::interval
         LIMIT $2)`, [String(retentionDays), batch]);
    /* KANAF-ORD-0048 §2: عدّادات إخفاق الدخول لبريد غير مسجَّل (sha256 فقط، الترحيلة 034) — غير
       المقفلة الآن والأقدم من مدة الاحتفاظ. */
    const c = await query(
      `DELETE FROM login_unknown_email_state WHERE email_hash IN (
         SELECT email_hash FROM login_unknown_email_state
         WHERE (locked_until IS NULL OR locked_until < now())
           AND updated_at < now() - ($1 || ' days')::interval
         LIMIT $2)`, [String(retentionDays), batch]);
    /* KANAF-ORD-0049: حالة تهدئة دخول الإدارة على العنوان (HMAC فقط، الترحيلة 035) — غير المقفلة
       الآن والتي اضمحلّت (آخر إخفاق أقدم من يوم، والاضمحلال 30 دقيقة افتراضاً): لا قيمة لها بعدُ. */
    const d = await query(
      `DELETE FROM admin_ip_auth_state WHERE ip_key IN (
         SELECT ip_key FROM admin_ip_auth_state
         WHERE (locked_until IS NULL OR locked_until < now())
           AND updated_at < now() - interval '1 day'
         LIMIT $1)`, [batch]);
    counts.verification_codes += a.rowCount; counts.sessions += b.rowCount; counts.login_unknown += c.rowCount; counts.admin_ip += d.rowCount; counts.batches++;
    if (a.rowCount < batch && b.rowCount < batch && c.rowCount < batch && d.rowCount < batch) break;
  }
  return counts;
}

internalRouter.post("/sweep", async (req, res) => {
  if (!process.env.SWEEP_TRIGGER_TOKEN) return res.status(404).json({ error: "not_found" });
  if (!tokenOk(req)) return res.status(403).json({ error: "invalid_token" });
  state.lastRunAt = new Date().toISOString(); state.runs++;
  try {
    const campaigns = await sweepDueCampaigns();
    const reminders = await sweepDailyReminders();
    // KANAF-ORD-0013 §7: بلا AUTORENEW_ENABLED=1 يعود فوراً { skipped: autorenew_disabled } بلا أي استعلام.
    const autorenew = await sweepAutoRenewals({ log: (m) => console.log(m) });
    const days = process.env.AUTH_CLEANUP_RETENTION_DAYS ? Number(process.env.AUTH_CLEANUP_RETENTION_DAYS) : null;
    const cleanup = days ? await cleanupExpiredAuthArtifacts({ retentionDays: days }) : { skipped: "AUTH_CLEANUP_RETENTION_DAYS غير مضبوط (D-01)" };
    state.lastSuccessAt = new Date().toISOString();
    state.lastResult = {
      campaigns: { swept: campaigns.swept ?? 0, skipped: Boolean(campaigns.skipped) },
      reminders: { swept: reminders.swept ?? 0, failed: reminders.failed ?? 0, skipped: Boolean(reminders.skipped) },
      cleanup,
      autorenew: autorenew.skipped ? { skipped: autorenew.reason } : { noticed: autorenew.noticed, charged: autorenew.charged, attempted: autorenew.results.length },
    };
    res.json({ ok: true, ...state.lastResult });
  } catch (err) {
    state.lastFailureAt = new Date().toISOString();
    state.lastFailureReason = String(err.code || err.name || "error");
    return serverError(res, err, "internal/sweep", req, { body: { error: "sweep_failed" } });
  }
});

/* ============================================================
   X10 — جاهزية مفصولة عن الحياة.
   /api/health كما هو (حيّ = العملية تستجيب) لأن Render يفحصه.
   /api/ready يفحص القاعدة بقراءة واحدة ويعرض آخر نجاح/فشل للمجدول
   الخارجي — بلا أسرار ولا بيانات مستخدمين ولا عدّادات أعمال.
   ============================================================ */
internalRouter.get("/ready", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  try {
    await query("SELECT 1");
    res.json({ ok: true, db: "ok", sweep: { lastSuccessAt: state.lastSuccessAt, lastFailureAt: state.lastFailureAt }, documents: documentSlotStats(), version: process.env.RENDER_GIT_COMMIT?.slice(0, 7) || null });
  } catch {
    // فحص جاهزية لا عطب في مسار: الحالة معلنة للمراقب، ولا يُكتب في قاعدة غائبة أصلاً.
    expectedUnavailable(res, 503, { ok: false, db: "unreachable" });
  }
});

import crypto from "node:crypto";
import express from "express";
import { query } from "../db/pool.js";
import { serverError } from "../ops/http-errors.js";
import { requireVerifiedUser } from "../auth/middleware.js";

/* ============================================================
   POST /api/me/sanad-reports  { reply }   — KANAF-ORD-0042 §2 (AP-3)

   زرّ «الإجابة غير مناسبة أو غير آمنة» تحت جواب سند. كان يغيّر حالة محلية ويعرض
   «تم إرسال ملاحظتك» ولا يصل الخادمَ شيء — قناة سلامة تَعِد ولا تفعل.

   ما يُحفظ: نصّ جواب سند المبلَّغ عنه وحده، ومعرّف صاحب البلاغ (للمحو مع حسابه
   وتصديره له وحدّ المعدّل). 🔴 لا تُقبل رسالة المستخدم ولا سياق المحادثة: حقل غير
   reply في الجسم يُهمَل ولا يُخزَّن. والقراءة في اللوحة (admin/sanad-reports.js).

   الحدّ: 20 بلاغاً في 24 ساعة لكل حساب، فوق حدّ /api/me العام (600/ربع ساعة لكل
   مستخدم، index.js). والبلاغ نفسه من المستخدم نفسه صفّ واحد: ضغطتان، أو إعادة
   محاولة بعد انقطاع ردٍّ كان قد نجح، تردّان نجاحاً بلا صفّ ثانٍ.
   ============================================================ */
export const sanadReportsRouter = express.Router();

export const SANAD_REPORT_MAX_CHARS = 4000;
export const SANAD_REPORTS_PER_DAY = 20;

sanadReportsRouter.post("/sanad-reports", requireVerifiedUser, async (req, res) => {
  try {
    const reply = typeof req.body?.reply === "string" ? req.body.reply.trim() : "";
    if (!reply || reply.length > SANAD_REPORT_MAX_CHARS) return res.status(400).json({ error: "invalid_reply" });
    const sha = crypto.createHash("sha256").update(reply, "utf8").digest("hex");

    const { rows: dup } = await query(
      `SELECT 1 FROM sanad_safety_reports WHERE user_id = $1 AND reply_sha256 = $2`, [req.userId, sha]);
    if (dup[0]) return res.status(200).json({ ok: true });

    const { rows: [{ n }] } = await query(
      `SELECT count(*)::int AS n FROM sanad_safety_reports WHERE user_id = $1 AND created_at > now() - interval '24 hours'`,
      [req.userId]);
    if (n >= SANAD_REPORTS_PER_DAY) return res.status(429).json({ error: "too_many_reports" });

    await query(
      `INSERT INTO sanad_safety_reports (user_id, reply_text, reply_sha256) VALUES ($1, $2, $3)
       ON CONFLICT (user_id, reply_sha256) DO NOTHING`,
      [req.userId, reply, sha]);
    res.status(201).json({ ok: true });
  } catch (err) {
    return serverError(res, err, "me:sanad-report", req);
  }
});

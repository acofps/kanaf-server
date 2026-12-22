import express from "express";
import { serverError } from "../ops/http-errors.js";
import { query, withTransaction } from "../db/pool.js";
import { requireVerifiedUser } from "../auth/middleware.js";
import { comparePassword } from "../auth/tokens.js";

/* ============================================================
   الحساب الشخصي: خطة الأمان، دائرة الدعم، طلب الحذف، تصدير البيانات
   KANAF-ORD-0001: R15-01 · R15-02 · R15-03

   القواعد الثابتة هنا (نفس userdata/routes.js):
   • الهوية من req.userId (الرمز الموقَّع) لا من جسم الطلب.
   • نصوص خطة الأمان ودائرة الدعم محتوى نفسي خاص: لا يقرؤها أي مسار
     إداري، ولا تُكتب في السجل (الطول والسبب فقط عند الفشل).
   • «تم» لا تُقال قبل COMMIT.
   ============================================================ */
export const userAccountRouter = express.Router();

function fail(res, err, where) {
  if (err.status) return res.status(err.status).json({ error: err.message, ...(err.extra || {}) });
  return serverError(res, err, `account/${where}`, null, { body: { error: "internal_error" } }); // KANAF-ORD-0015 §2.2.3
}
const httpError = (status, message, extra) => Object.assign(new Error(message), { status, extra });

/* ---------- محدِّد بسيط في الذاكرة لكل مستخدم ----------
   للعمليات الحساسة التي تقبل كلمة مرور (الحذف والتصدير): رمز وصول
   مسروق لا يصلح لتخمين كلمة المرور بلا حد. حدّه الصادق: نسخة خادم
   واحدة (كبقية المحدِّدات في المشروع). */
const attempts = new Map();
function takeAttempt(key, max, windowMs) {
  const now = Date.now();
  const list = (attempts.get(key) || []).filter((t) => now - t < windowMs);
  if (list.length >= max) { attempts.set(key, list); return false; }
  list.push(now); attempts.set(key, list);
  return true;
}

async function verifyPasswordOf(userId, password) {
  if (typeof password !== "string" || !password) throw httpError(400, "password_required");
  const { rows } = await query(`SELECT password_hash FROM users WHERE id = $1 AND deleted_at IS NULL`, [userId]);
  const ok = await comparePassword(password, rows[0]?.password_hash || null);
  if (!ok) throw httpError(401, "invalid_password");
}

/* ============================================================
   1) خطة الأمان — R15-01
   ============================================================ */
const PLAN_FIELDS = { warningSigns: "warning_signs", copingStrategies: "coping_strategies", safePlace: "safe_place" };
const PLAN_MAX = 2000;

function planOut(row) {
  if (!row) return null;
  return {
    warningSigns: row.warning_signs, copingStrategies: row.coping_strategies, safePlace: row.safe_place,
    version: row.version, updatedAt: row.updated_at,
  };
}
function contactOut(c) {
  return { id: c.id, name: c.name, phone: c.phone, relationship: c.relationship, position: c.position };
}

userAccountRouter.get("/safety-plan", requireVerifiedUser, async (req, res) => {
  try {
    const [{ rows: p }, { rows: c }] = await Promise.all([
      query(`SELECT * FROM user_safety_plans WHERE user_id = $1`, [req.userId]),
      query(`SELECT id, name, phone, relationship, position FROM user_support_contacts WHERE user_id = $1 ORDER BY position`, [req.userId]),
    ]);
    res.setHeader("Cache-Control", "no-store");
    res.json({ plan: planOut(p[0]), contacts: c.map(contactOut) });
  } catch (err) { fail(res, err, "safety-plan/get"); }
});

userAccountRouter.put("/safety-plan", requireVerifiedUser, async (req, res) => {
  try {
    const body = req.body || {};
    const vals = {};
    for (const [k, col] of Object.entries(PLAN_FIELDS)) {
      const v = body[k] ?? "";
      if (typeof v !== "string") throw httpError(400, "invalid_field", { field: k });
      const t = v.trim();
      if (t.length > PLAN_MAX) throw httpError(400, "field_too_long", { field: k, max: PLAN_MAX });
      vals[col] = t;
    }
    const baseVersion = body.baseVersion == null ? null : Number(body.baseVersion);
    if (baseVersion !== null && !Number.isInteger(baseVersion)) throw httpError(400, "invalid_base_version");

    const saved = await withTransaction(async (client) => {
      const { rows: cur } = await client.query(`SELECT version FROM user_safety_plans WHERE user_id = $1 FOR UPDATE`, [req.userId]);
      // حفظ بلا baseVersion مقبول فقط حين لا خطة بعد. كان يُقبل دائماً، فإن فشل
      // تحميل الخطة عند الدخول (baseVersion = null) استبدل الحفظُ التالي خطةً
      // محفوظة لم يرها المستخدم أصلاً (KANAF-ORD-0001 R15-01، تدقيق البطاقات).
      if (cur[0] && (baseVersion === null || baseVersion !== cur[0].version)) {
        throw httpError(409, "safety_plan_changed_elsewhere", { currentVersion: cur[0].version });
      }
      /* KANAF-ORD-0012 §2.4: FOR UPDATE لا يقفل صفاً غير موجود. فكان حفظان أوّلان متزامنان
         (جهازان، أو إعادة إرسال) يمرّان معاً، ويستبدل الثاني الأول بصمت عبر ON CONFLICT DO UPDATE.
         الآن: الحفظ الأول إدراج فقط، ومن يخسر السباق يأخذ 409 كأي تعارض آخر. */
      const params = [req.userId, vals.warning_signs, vals.coping_strategies, vals.safe_place];
      const { rows } = cur[0]
        ? await client.query(
          `UPDATE user_safety_plans SET warning_signs = $2, coping_strategies = $3, safe_place = $4,
             version = version + 1, updated_at = now()
           WHERE user_id = $1 RETURNING *`, params)
        : await client.query(
          `INSERT INTO user_safety_plans (user_id, warning_signs, coping_strategies, safe_place)
           VALUES ($1, $2, $3, $4) ON CONFLICT (user_id) DO NOTHING RETURNING *`, params);
      if (!rows[0]) {
        const { rows: now } = await client.query(`SELECT version FROM user_safety_plans WHERE user_id = $1`, [req.userId]);
        throw httpError(409, "safety_plan_changed_elsewhere", { currentVersion: now[0]?.version ?? null });
      }
      return rows[0];
    });
    res.json({ plan: planOut(saved) });
  } catch (err) { fail(res, err, "safety-plan/put"); }
});

userAccountRouter.delete("/safety-plan", requireVerifiedUser, async (req, res) => {
  try {
    const { rowCount } = await query(`DELETE FROM user_safety_plans WHERE user_id = $1`, [req.userId]);
    res.json({ ok: true, deleted: rowCount });
  } catch (err) { fail(res, err, "safety-plan/delete"); }
});

/* ============================================================
   2) دائرة الدعم — R15-01 (شخصان كحد أقصى، مفروض في القاعدة)
   ============================================================ */
function normalizePhone(v) {
  if (typeof v !== "string") return null;
  const s = v.replace(/[\s\-().]/g, "").replace(/^00/, "+");
  return /^\+?[0-9]{5,15}$/.test(s) ? s : null;
}

userAccountRouter.post("/support-contacts", requireVerifiedUser, async (req, res) => {
  try {
    const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
    const relationship = typeof req.body?.relationship === "string" ? req.body.relationship.trim() : "";
    const phone = normalizePhone(req.body?.phone);
    if (!name || name.length > 80) throw httpError(400, "invalid_name");
    if (!phone) throw httpError(400, "invalid_phone");
    if (relationship.length > 60) throw httpError(400, "relationship_too_long");

    const row = await withTransaction(async (client) => {
      // قفل صف المستخدم يسلسل الإضافات المتزامنة لنفس الحساب، فلا
      // يتسابق طلبان على position واحدة ثم يفشل أحدهما بخطأ غامض.
      await client.query(`SELECT id FROM users WHERE id = $1 FOR UPDATE`, [req.userId]);
      const { rows: used } = await client.query(`SELECT position FROM user_support_contacts WHERE user_id = $1`, [req.userId]);
      const free = [1, 2].find((p) => !used.some((u) => u.position === p));
      if (!free) throw httpError(409, "support_circle_full", { max: 2 });
      const { rows } = await client.query(
        `INSERT INTO user_support_contacts (user_id, position, name, phone, relationship)
         VALUES ($1, $2, $3, $4, $5) RETURNING id, name, phone, relationship, position`,
        [req.userId, free, name, phone, relationship]
      );
      return rows[0];
    });
    res.status(201).json({ contact: contactOut(row) });
  } catch (err) { fail(res, err, "support-contacts/post"); }
});

userAccountRouter.delete("/support-contacts/:id", requireVerifiedUser, async (req, res) => {
  try {
    if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) throw httpError(404, "not_found");
    // شرط الملكية داخل العبارة نفسها: معرّف شخص في دائرة مستخدم آخر
    // يعطي نفس 404 — لا يُعرف منه أنه موجود.
    const { rowCount } = await query(`DELETE FROM user_support_contacts WHERE id = $1 AND user_id = $2`, [req.params.id, req.userId]);
    if (!rowCount) throw httpError(404, "not_found");
    res.json({ ok: true });
  } catch (err) { fail(res, err, "support-contacts/delete"); }
});

/* ============================================================
   3) طلب حذف الحساب — R15-02

   ما يحدث فعلاً عند الطلب (فوراً، في معاملة واحدة):
     • users.deleted_at = now()  ← كل مسارات الدخول والتجديد و
       requireVerifiedUser ترفض الحساب من هذه اللحظة.
     • إبطال كل جلسات التجديد (كل الأجهزة).
     • حذف اشتراكات Push، وإيقاف التذكير، ووسم رفض الرسائل التسويقية.
     • قيد في account_deletion_requests.
   ما لا يحدث هنا: الحذف النهائي للبيانات. ذلك في purgeDeletedAccount
   أدناه، ولا يُشغَّل تلقائياً حتى يعتمد المالك سياسة الحذف والاحتفاظ
   (D-01). ولا يُسترد أي مبلغ ولا تُمسّ الفواتير.
   رمز الوصول القائم (15 دقيقة) يُرفض أيضاً لأن requireVerifiedUser
   وجدار /api/chat و /api/plan يقرأون deleted_at في كل طلب.
   ============================================================ */
userAccountRouter.post("/account/delete", requireVerifiedUser, async (req, res) => {
  try {
    if (!takeAttempt(`del:${req.userId}`, 5, 15 * 60 * 1000)) throw httpError(429, "too_many_attempts");
    if (req.body?.confirm !== "DELETE") throw httpError(400, "confirmation_required");
    await verifyPasswordOf(req.userId, req.body?.password);

    const result = await withTransaction(async (client) => {
      const { rows: u } = await client.query(
        `UPDATE users SET deleted_at = now(), reminders_on = false, marketing_opt_out = true, updated_at = now()
         WHERE id = $1 AND deleted_at IS NULL RETURNING id`, [req.userId]);
      if (!u[0]) return { already: true };
      const s = await client.query(`UPDATE user_sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL`, [req.userId]);
      const p = await client.query(`DELETE FROM push_subscriptions WHERE user_id = $1`, [req.userId]);
      await client.query(
        `INSERT INTO account_deletion_requests (user_id, sessions_revoked, push_removed) VALUES ($1, $2, $3)`,
        [req.userId, s.rowCount, p.rowCount]);
      return { sessionsRevoked: s.rowCount, pushRemoved: p.rowCount };
    });
    res.json({ ok: true, status: "deactivated", ...result });
  } catch (err) { fail(res, err, "account/delete"); }
});

/**
 * الحذف النهائي لبيانات حساب طُلب حذفه. **لا يُستدعى من أي مسار ولا
 * مجدول** — مكتوب ومختبَر على القاعدة المعزولة، وتفعيله على الإنتاج
 * ينتظر سياسة الحذف والاحتفاظ (D-01): أي البيانات تُحذف، وبعد كم يوماً،
 * وما يبقى من السجلات المالية وكيف تُخفى هويته.
 *
 * ما يفعله: يحذف البيانات النفسية والشخصية ويخفي هوية صف users دون
 * حذفه (حذفه يمحو الفواتير بالتتابع — انظر الترحيل 011). ما يبقى:
 * invoices/payments/credit_notes/refunds/subscriptions والسجلات
 * الإدارية، مرتبطة بمعرّف بلا اسم ولا بريد.
 */
/* ------------------------------------------------------------
   السجلّ المجهول — KANAF-ORD-0013 §8 (قرار المالك: الاحتفاظ بلا هوية).
   أعداد وأشهر ومفاتيح محتوى فقط. لا user_id ولا بريد ولا اسم ولا طابع زمني دقيق،
   والمعرّف gen_random_uuid() من القاعدة لا من أي قيمة أصلية.
   ------------------------------------------------------------ */
async function recordCancelledMember(client, userId) {
  const one = async (sql) => (await client.query(sql, [userId])).rows[0] || {};
  const month = (col) => `to_char(${col}, 'YYYY-MM')`;
  const usage = async (table, col) => {
    const r = await one(`SELECT count(*)::int AS n, ${month(`min(${col})`)} AS f, ${month(`max(${col})`)} AS l FROM ${table} WHERE user_id = $1`);
    return r.n ? { count: r.n, first_month: r.f, last_month: r.l } : { count: 0 };
  };
  const base = await one(`SELECT ${month("created_at")} AS joined, ${month("COALESCE(deleted_at, now())")} AS cancelled,
                                 GREATEST(0, (COALESCE(deleted_at, now())::date - created_at::date))::int AS days
                            FROM users WHERE id = $1`);
  const sub = await one(`SELECT (SELECT plan_id FROM subscriptions WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1) AS plan,
                                COALESCE(sum(GREATEST(0, (COALESCE(canceled_at, current_period_end, now())::date - started_at::date))), 0)::int AS days,
                                bool_or(status = 'canceled') AS any_canceled
                           FROM subscriptions WHERE user_id = $1`);
  const services = {
    daily_logs: await usage("daily_logs", "created_at"),
    screenings: await usage("screenings", "created_at"),
    notebooks: await usage("user_notebook_entries", "started_at"),
    cbt_sessions: await usage("user_cbt_sessions", "started_at"),
    journeys: await usage("user_journey_enrollments", "started_at"),
    plans: await usage("user_plans", "created_at"),
  };
  const agg = async (sql) => Object.fromEntries((await client.query(sql, [userId])).rows.map((r) => [r.k, r.n]));
  const completed = {
    journeys: await agg(`SELECT journey_key AS k, count(*)::int AS n FROM user_journey_enrollments WHERE user_id = $1 AND status = 'completed' GROUP BY 1`),
    tools: await agg(`SELECT tool_id AS k, count(*)::int AS n FROM user_cbt_sessions WHERE user_id = $1 AND status = 'completed' GROUP BY 1`),
  };
  await client.query(
    `INSERT INTO cancelled_members (joined_month, cancelled_month, membership_days, plan_key, subscription_days, cancel_reason, services, completed, recorded_month)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, to_char(now(), 'YYYY-MM'))`,
    [base.joined, base.cancelled, base.days ?? 0, sub.plan || null, sub.plan ? sub.days : null,
     sub.any_canceled ? "account_deleted_after_subscription_cancel" : "account_deleted_by_member",
     JSON.stringify(services), JSON.stringify(completed)]);
}

export async function purgeDeletedAccount(userId, { policy } = {}) {
  if (!policy || typeof policy !== "string") throw new Error("purge_policy_required");
  return withTransaction(async (client) => {
    const { rows: u } = await client.query(`SELECT id, email, deleted_at FROM users WHERE id = $1 FOR UPDATE`, [userId]);
    if (!u[0]) throw new Error("user_not_found");
    if (!u[0].deleted_at) throw new Error("account_not_deactivated");
    /* KANAF-ORD-0013 §8: محو واحد لكل طلب. بلا هذا الحارس كان محو ثانٍ للحساب نفسه
       يكتب سجلاً مجهولاً ثانياً لشخص واحد (ويحرّف أعداد «الأعضاء الملغون»). */
    const { rows: open } = await client.query(
      `SELECT id FROM account_deletion_requests WHERE user_id = $1 AND status = 'deactivated' FOR UPDATE`, [userId]);
    if (!open[0]) throw new Error("no_open_deletion_request");

    /* KANAF-ORD-0013 §8: السجلّ المجهول يُكتب قبل المحو، في المعاملة نفسها — يُحفظ ما
       قرّر المالك إبقاءه (أعداد وأشهر ومفاتيح محتوى) ولا شيء يربطه بالحساب. */
    await recordCancelledMember(client, userId);

    const counts = {};
    const del = async (label, sql, params = [userId]) => { counts[label] = (await client.query(sql, params)).rowCount; };
    await del("daily_logs", `DELETE FROM daily_logs WHERE user_id = $1`);
    await del("screenings", `DELETE FROM screenings WHERE user_id = $1`);
    await del("user_notebook_entries", `DELETE FROM user_notebook_entries WHERE user_id = $1`);
    await del("user_cbt_sessions", `DELETE FROM user_cbt_sessions WHERE user_id = $1`);
    await del("user_journey_enrollments", `DELETE FROM user_journey_enrollments WHERE user_id = $1`);
    await del("user_plans", `DELETE FROM user_plans WHERE user_id = $1`);
    await del("user_safety_plans", `DELETE FROM user_safety_plans WHERE user_id = $1`);
    await del("user_support_contacts", `DELETE FROM user_support_contacts WHERE user_id = $1`);
    await del("user_avatars", `DELETE FROM user_avatars WHERE user_id = $1`);
    await del("user_profile", `DELETE FROM user_profile WHERE user_id = $1`);
    await del("user_reminder_prefs", `DELETE FROM user_reminder_prefs WHERE user_id = $1`);
    await del("user_notifications", `DELETE FROM user_notifications WHERE user_id = $1`);
    await del("push_subscriptions", `DELETE FROM push_subscriptions WHERE user_id = $1`);
    /* KANAF-ORD-0013 §7: رمز البطاقة ونصّ الموافقة (يذكر آخر أربعة أرقام) يُمحيان. الفواتير والدفعات
       الناتجة عن تجديدات سابقة باقية كما صدرت (سجلات مالية)، ودورات التجديد أثر تشغيلي يُمحى معها. */
    await del("renewal_attempts", `DELETE FROM renewal_attempts WHERE cycle_key IN (SELECT cycle_key FROM renewal_cycles WHERE user_id = $1)`);
    await del("renewal_cycles", `DELETE FROM renewal_cycles WHERE user_id = $1`);
    await del("autorenew_consents", `DELETE FROM autorenew_consents WHERE user_id = $1`);
    await del("payment_methods", `DELETE FROM payment_methods WHERE user_id = $1`);
    await del("user_sessions", `DELETE FROM user_sessions WHERE user_id = $1`);
    // إيصالات منع التكرار (014): معرّفات فقط، لكن الحذف النهائي يشملها — الحساب يُجهَّل لا يُحذف فلا يعمل CASCADE.
    await del("user_write_receipts", `DELETE FROM user_write_receipts WHERE user_id = $1`);
    // KANAF-ORD-0008 §3.4: سجل رسائل النظام (بلا نص) يتبع المستخدم — الترحيل 016.
    await del("system_message_log", `DELETE FROM system_message_log WHERE user_id = $1`);
    // KANAF-ORD-0042 §2: بلاغات سند (نصّ جواب قد يردّد كلام صاحبه) تتبع الحساب.
    await del("sanad_safety_reports", `DELETE FROM sanad_safety_reports WHERE user_id = $1`);
    // KANAF-ORD-0050 §3: عدّاد نداءات سند والخطة اليومي (أعداد بلا نصّ) — الترحيل 037.
    await del("assistant_daily_usage", `DELETE FROM assistant_daily_usage WHERE user_id = $1`);
    // KANAF-ORD-0053: رسائل «تواصل معنا» من بريد الحساب، وردودنا عليها — الترحيل 041.
    await del("contact_message_replies", `DELETE FROM contact_message_replies WHERE message_id IN (SELECT id FROM contact_messages WHERE LOWER(TRIM(email)) = LOWER($1))`, [u[0].email]);
    await del("contact_messages", `DELETE FROM contact_messages WHERE LOWER(TRIM(email)) = LOWER($1)`, [u[0].email]);
    await del("email_verification_codes", `DELETE FROM email_verification_codes WHERE LOWER(email) = LOWER($1)`, [u[0].email]);
    await client.query(
      `UPDATE users SET name = 'حساب محذوف', email = $2, password_hash = '!deleted', photo_url = NULL,
         age_range = NULL, gender = NULL, pin_hash = NULL, reminders_on = false, marketing_opt_out = true, updated_at = now()
       WHERE id = $1`, [userId, `deleted+${userId}@deleted.invalid`]);
    /* purge_counts: أسماء الجداول التي مُحيت وحدها، بلا أعداد. الأعداد كانت ستطابق
       أعداد الخدمات في السجل المجهول فتربطه بالحساب بالمقارنة (KANAF-ORD-0013 §8.1). */
    await client.query(
      `UPDATE account_deletion_requests SET status = 'purged', purged_at = now(), purge_policy = $2, purge_counts = $3
       WHERE user_id = $1 AND status = 'deactivated'`, [userId, policy, JSON.stringify({ tables: Object.keys(counts).filter((k) => counts[k] > 0).sort() })]);
    return counts;
  });
}

/* ============================================================
   4) تصدير بيانات المستخدم لنفسه — R15-03

   POST لا GET: يطلب كلمة المرور (حزمة فيها كل النصوص النفسية لا
   يكفيها رمز وصول قد يكون مسروقاً)، ولا يُخزَّن الملف في أي مكان —
   يُبنى في الذاكرة ويُرسل مرة واحدة بلا تخزين مؤقت.
   مستثنى عمداً: تجزئات كلمة المرور والـPIN والرموز، وسجلات الإدارة
   الداخلية، وملفات PDF للفواتير (تُنزَّل من صفحة الفواتير).
   ============================================================ */
export const EXPORT_SECTIONS = [
  ["profile", `SELECT u.name, u.email, u.age_range, u.gender, u.confirmed_adult, u.agreed_policy_at, u.email_verified_at,
                      u.reminders_on, u.marketing_opt_out, u.dark_mode, u.created_at,
                      p.country_code, p.phone_country_code, p.phone_national
               FROM users u LEFT JOIN user_profile p ON p.user_id = u.id WHERE u.id = $1`],
  ["reminder", `SELECT local_time, timezone, last_sent_on FROM user_reminder_prefs WHERE user_id = $1`],
  ["daily_logs", `SELECT logged_on, mood, sleep, energy, tags, note, created_at FROM daily_logs WHERE user_id = $1 ORDER BY logged_on`],
  ["screenings", `SELECT kind, total, band_label, answers, created_at FROM screenings WHERE user_id = $1 ORDER BY created_at`],
  ["journeys", `SELECT e.journey_key, e.journey_type, e.status, e.total_days, e.started_at, e.completed_at, e.client_state,
                       COALESCE((SELECT json_agg(json_build_object('day', d.day_number, 'status', d.status, 'completed_at', d.completed_at) ORDER BY d.day_number)
                                 FROM user_journey_day_states d WHERE d.enrollment_id = e.id), '[]') AS days
                FROM user_journey_enrollments e WHERE e.user_id = $1 ORDER BY e.started_at`],
  ["notebooks", `SELECT template_key, status, answers, helpfulness, started_at, completed_at FROM user_notebook_entries WHERE user_id = $1 ORDER BY started_at`],
  ["cbt_sessions", `SELECT tool_id, status, payload, started_at, completed_at FROM user_cbt_sessions WHERE user_id = $1 ORDER BY started_at`],
  ["weekly_plans", `SELECT week, source, status, summary, focus_areas, specialist_note, check_in, created_at, archived_at FROM user_plans WHERE user_id = $1 ORDER BY created_at`],
  ["safety_plan", `SELECT warning_signs, coping_strategies, safe_place, updated_at FROM user_safety_plans WHERE user_id = $1`],
  ["support_contacts", `SELECT name, phone, relationship FROM user_support_contacts WHERE user_id = $1 ORDER BY position`],
  ["notifications", `SELECT title, body, kind, read_at, created_at FROM user_notifications WHERE user_id = $1 ORDER BY created_at`],
  ["subscriptions", `SELECT plan_id, status, started_at, current_period_end, canceled_at, created_at FROM subscriptions WHERE user_id = $1 ORDER BY created_at`],
  ["invoices", `SELECT zatca_invoice_number AS invoice_number, plan_id, amount_sar, status, created_at FROM invoices WHERE user_id = $1 ORDER BY created_at`],
  ["payments", `SELECT amount, currency, status, method, card_brand, card_last4, refunded_amount, created_at FROM payments WHERE user_id = $1 ORDER BY created_at`],
  ["devices", `SELECT user_agent, created_at, last_used_at, expires_at, revoked_at FROM user_sessions WHERE user_id = $1 ORDER BY created_at`],
  ["sanad_reports", `SELECT reply_text, created_at, reviewed_at FROM sanad_safety_reports WHERE user_id = $1 ORDER BY created_at`], // KANAF-ORD-0042 §2
  ["contact_messages", `SELECT m.name, m.email, m.message, m.created_at,
                               COALESCE((SELECT json_agg(json_build_object('body', r.body, 'sent_at', r.sent_at) ORDER BY r.created_at)
                                         FROM contact_message_replies r WHERE r.message_id = m.id AND r.delivery = 'sent'), '[]') AS replies
                        FROM contact_messages m JOIN users u ON LOWER(TRIM(m.email)) = LOWER(u.email)
                        WHERE u.id = $1 ORDER BY m.created_at`], // KANAF-ORD-0053
  ["assistant_daily_usage", `SELECT day, kind, calls FROM assistant_daily_usage WHERE user_id = $1 ORDER BY day, kind`], // KANAF-ORD-0050 §3
];

export async function buildUserExport(userId) {
  const out = { format: "kanaf-user-export", version: 1, generatedAt: new Date().toISOString(), sections: {} };
  for (const [name, sql] of EXPORT_SECTIONS) out.sections[name] = (await query(sql, [userId])).rows;
  const { rows: av } = await query(`SELECT mime, encode(bytes, 'base64') AS b64, updated_at FROM user_avatars WHERE user_id = $1`, [userId]);
  out.sections.avatar = av[0] ? { mime: av[0].mime, dataBase64: av[0].b64, updatedAt: av[0].updated_at } : null;
  return out;
}

userAccountRouter.post("/export", requireVerifiedUser, async (req, res) => {
  try {
    if (!takeAttempt(`exp:${req.userId}`, 5, 60 * 60 * 1000)) throw httpError(429, "too_many_attempts");
    await verifyPasswordOf(req.userId, req.body?.password);
    const data = await buildUserExport(req.userId);
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Disposition", `attachment; filename="kanaf-my-data-${new Date().toISOString().slice(0, 10)}.json"`);
    res.json(data);
  } catch (err) { fail(res, err, "export"); }
});

import express from "express";
import { query, withTransaction } from "../db/pool.js";
import { requireAdminAuth, requirePermission, requireUuidParam, logAdminAction, fail } from "./middleware.js";
import { expectedUnavailable } from "../ops/http-errors.js";
import { sendEmail } from "../mail/send.js";
import { serviceEmailExtra } from "../notifications/email-template.js";
import { readPaging, likeTerm } from "./filters.js";
import { EMAIL_RE } from "../mail/address.js";
import { entitledSql } from "../billing/subscription.js";

/* ============================================================
   رسائل التواصل والردّ عليها — KANAF-ORD-0053

   القائمة بالبحث والحالة والترقيم من الخادم، والعدّاد يعدّ الكل لا المعروض.
   الردّ يخرج بالبريد إلى العنوان الذي كتبه المرسل، ويُحفظ مع الرسالة، ولا تصير الرسالة
   «أُجيبت» إلا بعد أن يقبل خادم البريد الإرسال. فإن فشل بقي النصّ محفوظاً بحالة «لم يُرسل».
   سجل الإجراءات: الفاعل والحالة فقط — لا نصّ الرسالة ولا الردّ ولا اسم المرسل ولا بريده.
   ============================================================ */
export const messagesRouter = express.Router();
const STATUSES = ["unread", "read", "replied"];
export const REPLY_MAX = 5000;

/* باقة صاحب البريد إن كان مشتركاً الآن — الباقة السنوية تَعِد بـ«أولوية بدعم العملاء»، فتظهر رسائلها بشارة
   وتتقدّم ما لم يُقرأ. لمن يملك users:view وحده. */
const planOfSender = `(SELECT json_build_object('name', sp.name, 'priority', sp.duration_days >= 300)
   FROM users u JOIN subscriptions s ON s.user_id = u.id JOIN subscription_plans sp ON sp.plan_key = s.plan_id
  WHERE LOWER(u.email) = LOWER(TRIM(m.email)) AND u.deleted_at IS NULL AND u.email_verified_at IS NOT NULL AND ${entitledSql("s")}
  ORDER BY sp.duration_days DESC LIMIT 1)`;

// GET /admin/messages/summary — العدد وحده لشارة القائمة الجانبية
messagesRouter.get("/messages/summary", requireAdminAuth, requirePermission("messages:view"), async (req, res) => {
  try {
    const { rows: [{ unread }] } = await query(`SELECT count(*)::int AS unread FROM contact_messages WHERE status = 'unread'`);
    res.json({ unread });
  } catch (err) { return fail(res, err, "admin/messages:summary", req); }
});

// GET /admin/messages?status=&q=&page=&pageSize=
messagesRouter.get("/messages", requireAdminAuth, requirePermission("messages:view"), async (req, res) => {
  try {
    const { page, pageSize, offset } = readPaging(req, { defaultSize: 30, maxSize: 100 });
    const status = STATUSES.includes(String(req.query.status)) ? String(req.query.status) : null;
    const q = String(req.query.q || "").trim().slice(0, 100);
    const where = `($1::text IS NULL OR status = $1) AND ($2::text IS NULL OR name ILIKE $2 OR email ILIKE $2 OR message ILIKE $2)`;
    const params = [status, q ? likeTerm(q) : null];
    const seesUsers = req.admin.can("users:view");
    const [{ rows: [{ total }] }, { rows }, { rows: [counts] }] = await Promise.all([
      query(`SELECT count(*)::int AS total FROM contact_messages WHERE ${where}`, params),
      query(`SELECT * FROM (SELECT m.id, m.name, m.email, m.message, m.status, m.created_at, ${seesUsers ? planOfSender : "NULL::json"} AS plan
                              FROM contact_messages m WHERE ${where}) t
              ORDER BY (status = 'unread' AND COALESCE((plan->>'priority')::boolean, false)) DESC, created_at DESC, id LIMIT $3 OFFSET $4`, [...params, pageSize, offset]),
      query(`SELECT count(*)::int AS all, count(*) FILTER (WHERE status = 'unread')::int AS unread,
                    count(*) FILTER (WHERE status = 'read')::int AS read, count(*) FILTER (WHERE status = 'replied')::int AS replied
               FROM contact_messages`),
    ]);
    res.json({ messages: rows, counts, page, pageSize, total, totalPages: Math.max(1, Math.ceil(total / pageSize)), filters: { status, q: q || null } });
  } catch (err) { fail(res, err, "admin/messages:list", req); }
});

/* GET /admin/messages/:id — الرسالة وردودها. member: العضو صاحب البريد نفسه إن وُجد، لمن يملك users:view
   وحده. البريد كتبه المرسل بيده ولم يُثبت ملكيته، فالتسمية في اللوحة «بريد عضو مسجّل» لا أكثر. */
messagesRouter.get("/messages/:id", requireAdminAuth, requirePermission("messages:view"), requireUuidParam("id"), async (req, res) => {
  try {
    const { rows: [message] } = await query(`SELECT id, name, email, message, status, created_at FROM contact_messages WHERE id = $1`, [req.params.id]);
    if (!message) return res.status(404).json({ error: "not_found" });
    const { rows: replies } = await query(
      `SELECT r.id, r.body, r.delivery, r.created_at, r.sent_at, a.name AS admin_name
         FROM contact_message_replies r LEFT JOIN admin_users a ON a.id = r.admin_user_id
        WHERE r.message_id = $1 ORDER BY r.created_at`, [message.id]);
    let member = null;
    if (req.admin.can("users:view")) {
      const { rows } = await query(`SELECT id, name FROM users WHERE LOWER(email) = LOWER($1) AND deleted_at IS NULL LIMIT 1`, [message.email.trim()]);
      member = rows[0] || null;
    }
    res.json({ message, replies, member });
  } catch (err) { return fail(res, err, "admin/messages:get", req); }
});

messagesRouter.post("/messages/:id/status", requireAdminAuth, requirePermission("messages:update_status"), requireUuidParam("id"), async (req, res) => {
  try {
    const { status } = req.body || {};
    if (!STATUSES.includes(status)) return res.status(400).json({ error: "invalid_status" });
    /* سجل الإجراءات (KANAF-ORD-0002 B-10): الفاعل والحالة قبل/بعد فقط. الحالة القديمة تُقرأ تحت قفل الصف. */
    const out = await withTransaction(async (client) => {
      const { rows: b } = await client.query(`SELECT status FROM contact_messages WHERE id = $1 FOR UPDATE`, [req.params.id]);
      if (!b[0]) return null;
      const { rows } = await client.query(`UPDATE contact_messages SET status = $1 WHERE id = $2 RETURNING id, status`, [status, req.params.id]);
      return { before: b[0].status, row: rows[0] };
    });
    if (!out) return res.status(404).json({ error: "not_found" });
    if (out.before !== status) {
      await logAdminAction({
        adminUserId: req.admin.id, action: "message_status_changed", entity: "contact_message", entityId: req.params.id,
        oldValue: { status: out.before }, newValue: { status }, reason: "تغيير حالة رسالة تواصل", ipAddress: req.ip,
      });
    }
    res.json(out.row);
  } catch (err) { fail(res, err, "admin/messages:status", req); }
});

// POST /admin/messages/:id/reply { body }
messagesRouter.post("/messages/:id/reply", requireAdminAuth, requirePermission("messages:reply"), requireUuidParam("id"), async (req, res) => {
  try {
    const body = typeof req.body?.body === "string" ? req.body.body.trim() : "";
    if (!body) return res.status(400).json({ error: "reply_required" });
    if (body.length > REPLY_MAX) return res.status(400).json({ error: "reply_too_long" });

    const step = await withTransaction(async (client) => {
      const { rows: [m] } = await client.query(`SELECT id, name, email, message, status FROM contact_messages WHERE id = $1 FOR UPDATE`, [req.params.id]);
      if (!m) return { missing: true };
      if (!EMAIL_RE.test(m.email.trim())) return { badEmail: true };
      /* ضغطتان أو إعادة محاولة بعد انقطاع: الردّ نفسه خلال دقيقتين لا يخرج مرّتين. */
      const { rows: dup } = await client.query(
        `SELECT 1 FROM contact_message_replies WHERE message_id = $1 AND body = $2 AND delivery <> 'failed' AND created_at > now() - interval '2 minutes'`, [m.id, body]);
      if (dup[0]) return { duplicate: true };
      const { rows: [r] } = await client.query(
        `INSERT INTO contact_message_replies (message_id, admin_user_id, body) VALUES ($1, $2, $3) RETURNING id`, [m.id, req.admin.id, body]);
      return { m, replyId: r.id };
    });
    if (step.missing) return res.status(404).json({ error: "not_found" });
    if (step.badEmail) return res.status(409).json({ error: "sender_email_invalid" });
    if (step.duplicate) return res.status(409).json({ error: "reply_already_sent" });

    const { m, replyId } = step;
    const subject = "رد على رسالتك إلى تنفس بحرية";
    const name = m.name.replace(/\s+/g, " ").trim().slice(0, 60);
    const text = `${name ? `مرحبًا ${name}،\n\n` : ""}${body}\n\nرسالتك التي نرد عليها:\n${m.message}`;
    try {
      /* الردّ على بريدنا يذهب إلى بريد الدعم المضبوط في الإعدادات، لا إلى عنوان الإرسال الآلي. */
      const { rows: [sup] } = await query(`SELECT value FROM app_settings WHERE key = 'support_email'`);
      const replyTo = typeof sup?.value === "string" && EMAIL_RE.test(sup.value.trim()) ? sup.value.trim() : null;
      await sendEmail(m.email.trim(), subject, text, { ...(await serviceEmailExtra(subject, text)), ...(replyTo ? { replyTo } : {}) });
    } catch (mailErr) {
      console.error("[admin/messages:reply] لم يخرج البريد:", mailErr?.code || "send_error");
      await query(`UPDATE contact_message_replies SET delivery = 'failed' WHERE id = $1`, [replyId]);
      return expectedUnavailable(res, 502, { error: "reply_not_sent" });
    }
    await query(`UPDATE contact_message_replies SET delivery = 'sent', sent_at = now() WHERE id = $1`, [replyId]);
    await query(`UPDATE contact_messages SET status = 'replied' WHERE id = $1`, [m.id]);
    await logAdminAction({
      adminUserId: req.admin.id, action: "message_replied", entity: "contact_message", entityId: m.id,
      oldValue: { status: m.status }, newValue: { status: "replied" }, reason: "ردّ على رسالة تواصل من اللوحة", ipAddress: req.ip,
    });
    res.json({ ok: true, id: replyId });
  } catch (err) { return fail(res, err, "admin/messages:reply", req); }
});

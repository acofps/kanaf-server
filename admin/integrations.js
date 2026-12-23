import express from "express";
import { query } from "../db/pool.js";
import { requireAdminAuth, requirePermission, logAdminAction, fail } from "./middleware.js";
import { INTEGRATIONS, isKnownField } from "../integrations/catalog.js";
import { encryptionConfigured, encryptSecret, decryptSecret, last4 } from "../integrations/crypto.js";
import { expectedUnavailable } from "../ops/http-errors.js";
import { getBillingSettings, formatDocumentNumber } from "../billing/config.js";
import { publishableKeyProblem } from "../payments/publishable-key.js";
import { testQoyod, qoyodKey, qoyodOptions, activateQoyod, deactivateQoyod, sweepQoyod, QoyodError } from "../integrations/qoyod.js";

/* ============================================================
   التكاملات — صفحة اعتمادات لا تكامل (KANAF-ORD-0008 §7)

   🔴 القواعد:
   • للمالك وحده (integrations:manage — في مصفوفة المالك فقط).
   • لا مسار يعيد سرّاً، كاملاً أو جزئياً، غير آخر أربعة محارف.
   • القيمة مشفَّرة عند التخزين؛ بلا INTEGRATIONS_ENC_KEY يُرفض الحفظ (503).
   • كل كتابة وكل فحص اتصال بسبب مكتوب في سجل الإجراءات — بلا القيمة.
   • لا يُطبع مفتاح في سجل الخادم ولو عند الخطأ: الأخطاء رموز وحالات HTTP.
   • فحص الاتصال قراءة واحدة بمسار موثَّق؛ ولا نداء تشغيلي من الدفع أو الفوترة.
   ============================================================ */

export const integrationsRouter = express.Router();
const PERM = "integrations:manage";
const reasonOf = (req) => String(req.body?.reason || "").trim();
const ENUMS = { "mailgun.region": ["us", "eu"], "tamara.environment": ["sandbox", "production"] };

// GET /admin/integrations — الحالة المقنَّعة فقط
integrationsRouter.get("/integrations", requireAdminAuth, requirePermission(PERM), async (req, res) => {
  try {
    const { rows } = await query(
      `SELECT ic.service, ic.key_name, ic.last4, ic.updated_at, a.name AS updated_by_name
       FROM integration_credentials ic LEFT JOIN admin_users a ON a.id = ic.updated_by`);
    const stored = new Map(rows.map((r) => [`${r.service}.${r.key_name}`, r]));
    res.json({
      encryptionConfigured: encryptionConfigured(),
      services: Object.entries(INTEGRATIONS).map(([service, d]) => ({
        service, label: d.label, use: d.use, used: d.used, testAvailable: Boolean(d.test),
        fields: Object.entries(d.fields).map(([key, label]) => {
          const s = stored.get(`${service}.${key}`);
          return { key, label, configured: Boolean(s), masked: s ? `••••${s.last4}` : null,
                   updatedAt: s?.updated_at || null, updatedBy: s?.updated_by_name || null };
        }),
      })),
    });
  } catch (err) { return fail(res, err, "admin/integrations:list", req); }
});

// PUT /admin/integrations/:service/:key  { value, reason }
integrationsRouter.put("/integrations/:service/:key", requireAdminAuth, requirePermission(PERM), async (req, res) => {
  try {
    const { service, key } = req.params;
    if (!isKnownField(service, key)) return res.status(404).json({ error: "unknown_field" });
    const reason = reasonOf(req);
    if (!reason) return res.status(400).json({ error: "reason_required" });
    const value = typeof req.body?.value === "string" ? req.body.value.trim() : "";
    if (!value || value.length > 1000) return res.status(400).json({ error: "invalid_value" });
    const allowed = ENUMS[`${service}.${key}`];
    if (allowed && !allowed.includes(value)) return res.status(400).json({ error: "invalid_value", allowed });
    if (service === "moyasar" && key === "publishable_key") { // KANAF-ORD-0060: يُقرأ في الدفع، فلا يُحفظ ما لا يصلح
      const problem = publishableKeyProblem(value);
      if (problem) return res.status(400).json({ error: problem });
    }
    if (!encryptionConfigured()) return expectedUnavailable(res, 503, { error: "encryption_not_configured", message: "ضع INTEGRATIONS_ENC_KEY في بيئة الخادم أولاً." });
    const { ciphertext, iv, authTag } = encryptSecret(value);
    const { rows: [old] } = await query(`SELECT 1 FROM integration_credentials WHERE service = $1 AND key_name = $2`, [service, key]);
    await query(
      `INSERT INTO integration_credentials (service, key_name, ciphertext, iv, auth_tag, last4, updated_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (service, key_name) DO UPDATE
         SET ciphertext = EXCLUDED.ciphertext, iv = EXCLUDED.iv, auth_tag = EXCLUDED.auth_tag,
             last4 = EXCLUDED.last4, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [service, key, ciphertext, iv, authTag, last4(value), req.admin.id]);
    // لا القيمة ولا آخر أربعة في السجل — يكفي «ضُبط/استُبدل».
    await logAdminAction({ adminUserId: req.admin.id, action: old ? "integration_credential_replace" : "integration_credential_set",
      entity: "integration_credential", entityId: `${service}.${key}`, reason, ipAddress: req.ip });
    res.json({ ok: true, masked: `••••${last4(value)}` });
  } catch (err) { return fail(res, err, "admin/integrations:set", req); }
});

// DELETE /admin/integrations/:service/:key  { reason }
integrationsRouter.delete("/integrations/:service/:key", requireAdminAuth, requirePermission(PERM), async (req, res) => {
  try {
    const { service, key } = req.params;
    if (!isKnownField(service, key)) return res.status(404).json({ error: "unknown_field" });
    const reason = reasonOf(req);
    if (!reason) return res.status(400).json({ error: "reason_required" });
    const { rowCount } = await query(`DELETE FROM integration_credentials WHERE service = $1 AND key_name = $2`, [service, key]);
    if (!rowCount) return res.status(404).json({ error: "not_configured" });
    if (service === "qoyod") await deactivateQoyod(req.admin.id); // بلا مفتاح لا ربط
    await logAdminAction({ adminUserId: req.admin.id, action: "integration_credential_delete",
      entity: "integration_credential", entityId: `${service}.${key}`, reason, ipAddress: req.ip });
    res.json({ ok: true });
  } catch (err) { return fail(res, err, "admin/integrations:delete", req); }
});

/* ---- فحص الاتصال: قراءة واحدة، مهلة 10 ثوانٍ، ولا يعود إلا الحالة ---- */
async function loadValues(service) {
  const { rows } = await query(`SELECT key_name, ciphertext, iv, auth_tag FROM integration_credentials WHERE service = $1`, [service]);
  return Object.fromEntries(rows.map((r) => [r.key_name, decryptSecret(r)]));
}
const basic = (user, pass) => `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`;
const TESTS = {
  async mailgun_domain(v) {
    if (!v.api_key || !v.domain) return { ok: false, error: "missing_fields", need: ["api_key", "domain"] };
    const host = v.region === "eu" ? "https://api.eu.mailgun.net" : "https://api.mailgun.net";
    return http(`${host}/v3/domains/${encodeURIComponent(v.domain)}`, { Authorization: basic("api", v.api_key) });
  },
  async whatsapp_phone_number(v) {
    if (!v.access_token || !v.phone_number_id) return { ok: false, error: "missing_fields", need: ["access_token", "phone_number_id"] };
    return http(`https://graph.facebook.com/v19.0/${encodeURIComponent(v.phone_number_id)}?fields=id`, { Authorization: `Bearer ${v.access_token}` });
  },
  qoyod_accounts: (v) => testQoyod(v.api_key),
  async moyasar_payments(v) {
    const sk = v.secret_key || process.env.PAYMENT_SECRET_KEY; // المفتاح العامل من بيئة الخادم
    if (!sk) return { ok: false, error: "missing_fields", need: ["secret_key"] };
    return http("https://api.moyasar.com/v1/payments?page=1", { Authorization: basic(sk, "") });
  },
};
async function http(url, headers) {
  try {
    const r = await fetch(url, { headers, signal: AbortSignal.timeout(10000) });
    await r.body?.cancel?.(); // لا يُقرأ الجسم ولا يُعاد — قد يحمل بيانات
    return { ok: r.ok, httpStatus: r.status };
  } catch (e) {
    return { ok: false, error: e?.name === "TimeoutError" ? "timeout" : "network_error" };
  }
}

// POST /admin/integrations/:service/test  { reason }
integrationsRouter.post("/integrations/:service/test", requireAdminAuth, requirePermission(PERM), async (req, res) => {
  try {
    const def = INTEGRATIONS[req.params.service];
    if (!def) return res.status(404).json({ error: "unknown_service" });
    const reason = reasonOf(req);
    if (!reason) return res.status(400).json({ error: "reason_required" });
    if (!def.test) return expectedUnavailable(res, 501, { error: "test_not_available", message: "لا فحص اتصال لهذه الخدمة قبل اعتماد توثيق مزوّدها." });
    if (!encryptionConfigured()) return expectedUnavailable(res, 503, { error: "encryption_not_configured" });
    const result = await TESTS[def.test](await loadValues(req.params.service));
    await logAdminAction({ adminUserId: req.admin.id, action: "integration_connection_test",
      entity: "integration_credential", entityId: req.params.service, newValue: result, reason, ipAddress: req.ip });
    res.json(result);
  } catch (err) { return fail(res, err, "admin/integrations:test", req); }
});

/* ============================================================
   قيود — KANAF-ORD-0056: الحالة، والتفعيل، والإيقاف، وإعادة المحاولة. للمالك وحده.
   أخطاء قيود المتوقعة 422 برمزها: العطب عند المزوّد أو في الاختيار، لا في الخادم.
   ============================================================ */
const qoyodFail = (res, err, at, req) => (err instanceof QoyodError
  ? res.status(422).json({ error: err.code, detail: err.message }) : fail(res, err, at, req));

integrationsRouter.get("/integrations/qoyod/status", requireAdminAuth, requirePermission(PERM), async (req, res) => {
  try {
    const [b, { rows: [s] }, { rows: [c] }, { rows: open }] = await Promise.all([
      getBillingSettings(),
      query(`SELECT enabled, account_name, inventory_id, account_id, mada_account_id, mada_account_name, activated_at FROM qoyod_settings`),
      query(`SELECT count(*) FILTER (WHERE status = 'synced')::int AS synced, count(*) FILTER (WHERE status IN ('pending','processing'))::int AS pending,
                    count(*) FILTER (WHERE status = 'failed')::int AS failed, count(*) FILTER (WHERE status = 'manual')::int AS manual FROM qoyod_documents`),
      query(`SELECT document_id, kind, reference, status, last_error, attempts, updated_at FROM qoyod_documents WHERE status <> 'synced' ORDER BY created_at DESC LIMIT 50`),
    ]);
    res.json({ settings: s || { enabled: false }, counts: c, open, firstNumber: formatDocumentNumber(b.invoiceNumberPrefix, b.documentNumberToken, 1), keyConfigured: Boolean(await qoyodKey()) });
  } catch (err) { return fail(res, err, "admin/integrations:qoyod-status", req); }
});

integrationsRouter.get("/integrations/qoyod/options", requireAdminAuth, requirePermission(PERM), async (req, res) => {
  try {
    const key = await qoyodKey();
    if (!key) throw new QoyodError("qoyod_key_missing");
    res.json(await qoyodOptions(key));
  } catch (err) { return qoyodFail(res, err, "admin/integrations:qoyod-options", req); }
});

integrationsRouter.post("/integrations/qoyod/activate", requireAdminAuth, requirePermission(PERM), async (req, res) => {
  try {
    const reason = reasonOf(req);
    if (!reason) return res.status(400).json({ error: "reason_required" });
    const out = await activateQoyod({ inventoryId: req.body?.inventoryId, accountId: req.body?.accountId, madaAccountId: req.body?.madaAccountId, adminId: req.admin.id });
    await logAdminAction({ adminUserId: req.admin.id, action: "qoyod_activated", entity: "integration_credential", entityId: "qoyod", newValue: out, reason, ipAddress: req.ip });
    res.json({ ok: true });
  } catch (err) { return qoyodFail(res, err, "admin/integrations:qoyod-activate", req); }
});

integrationsRouter.post("/integrations/qoyod/deactivate", requireAdminAuth, requirePermission(PERM), async (req, res) => {
  try {
    const reason = reasonOf(req);
    if (!reason) return res.status(400).json({ error: "reason_required" });
    await deactivateQoyod(req.admin.id);
    await logAdminAction({ adminUserId: req.admin.id, action: "qoyod_deactivated", entity: "integration_credential", entityId: "qoyod", reason, ipAddress: req.ip });
    res.json({ ok: true });
  } catch (err) { return fail(res, err, "admin/integrations:qoyod-deactivate", req); }
});

integrationsRouter.post("/integrations/qoyod/retry", requireAdminAuth, requirePermission(PERM), async (req, res) => {
  try {
    const reason = reasonOf(req);
    if (!reason) return res.status(400).json({ error: "reason_required" });
    await query(`UPDATE qoyod_documents SET status = 'pending', attempts = 0, next_attempt_at = now() - interval '1 second', updated_at = now() WHERE kind = 'invoice' AND status IN ('failed', 'pending')`);
    const done = await sweepQoyod(10);
    await logAdminAction({ adminUserId: req.admin.id, action: "qoyod_retry", entity: "integration_credential", entityId: "qoyod", newValue: { done }, reason, ipAddress: req.ip });
    res.json({ ok: true, done });
  } catch (err) { return fail(res, err, "admin/integrations:qoyod-retry", req); }
});

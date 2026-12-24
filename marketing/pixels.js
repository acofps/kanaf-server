import express from "express";
import rateLimit from "express-rate-limit";
import { query } from "../db/pool.js";
import { requireAdminAuth, requirePermission, requireReasonAndLog, logAdminAction, fail } from "../admin/middleware.js";
import { serverError } from "../ops/http-errors.js";
import { LEGAL_ORIGINS } from "../admin/site-front.js";

/* ============================================================
   بكسلات منصات الإعلان — KANAF-ORD-0062

   المالك يلصق المعرّف، أو كود البكسل كاملاً كما تعطيه المنصة، فيُستخرج منه المعرّف وحده؛ لا يُحفظ كود ولا يُشغَّل كود
   ملصوق أبداً. والموقع يقرأ المعرّفات من GET /api/public/pixels ويشغّلها بعد موافقة الزائر (tanfs-app: public/ads.js).
   ============================================================ */
const label = "[A-Za-z0-9_-]{6,60}";
export const PLATFORMS = {
  google:   { id: /\bAW-\d{6,14}\b/, event: new RegExp(`\\bAW-\\d{6,14}/(${label})`), eventBare: new RegExp(`^${label}$`), needsEvents: true },
  x:        { id: /twq\(\s*['"]config['"]\s*,\s*['"]([a-z0-9]{4,12})['"]/, idBare: /^[a-z0-9]{4,12}$/, event: /\b(tw-[a-z0-9]{4,12}-[a-z0-9]{3,12})\b/, needsEvents: true },
  snapchat: { id: /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i },
  meta:     { id: /fbq\(\s*['"]init['"]\s*,\s*['"](\d{10,20})['"]/, idBare: /^\d{10,20}$/ },
  tiktok:   { id: /ttq\.load\(\s*['"]([A-Z0-9]{15,30})['"]/, idBare: /^[A-Z0-9]{15,30}$/ },
};
const pick = (re, s) => { const m = re?.exec(s); return m ? m[1] || m[0] : null; };

/** يستخرج من نص ملصوق. يعيد { value } أو { error: مفتاح الحقل }. */
export function parsePixel(platform, input) {
  const p = PLATFORMS[platform];
  const clean = (v) => String(v ?? "").trim();
  const [rawId, rawS, rawP] = [clean(input?.pixelId), clean(input?.signupEvent), clean(input?.purchaseEvent)];
  const id = (p.idBare?.test(rawId) ? rawId : null) || pick(p.id, rawId);
  if (!id) return { error: "pixel_id_invalid" };
  const event = (raw) => {
    if (!p.needsEvents || !raw) return null;
    const v = pick(p.event, raw) || (p.eventBare?.test(raw) ? raw : null);
    // حدث من حساب آخر لا يُحتسب في هذا البكسل أبداً، فيُرفض الآن بدل حملة بلا نتائج.
    const other = platform === "google" ? pick(/\b(AW-\d{6,14})\//, raw) : v && `${v.split("-")[1]}`;
    if (!v || (other && other !== id)) throw new Error("bad_event");
    return v;
  };
  try { return { value: { pixel_id: platform === "snapchat" ? id.toLowerCase() : id, signup_event: event(rawS), purchase_event: event(rawP) } }; }
  catch { return { error: "pixel_event_invalid" }; }
}

async function readAll() {
  const [{ rows }, { rows: [s] }] = await Promise.all([
    query(`SELECT p.platform, p.pixel_id, p.signup_event, p.purchase_event, p.enabled, p.updated_at, a.name AS updated_by FROM ad_pixels p LEFT JOIN admin_users a ON a.id = p.updated_by`),
    query(`SELECT purchase_enabled FROM ad_pixel_settings WHERE id = 1`)]);
  return { pixels: Object.fromEntries(rows.map((r) => [r.platform, r])), purchaseEnabled: s?.purchase_enabled === true };
}

/* ---------- العام ---------- */
export const publicPixelsRouter = express.Router();
publicPixelsRouter.get("/pixels", rateLimit({ windowMs: 60_000, max: 300, standardHeaders: true, legacyHeaders: false, message: { error: "rate_limited" } }), async (req, res) => {
  const o = req.headers.origin;
  res.setHeader("Vary", "Origin");
  if (LEGAL_ORIGINS.includes(o) || (process.env.NODE_ENV !== "production" && /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(o || ""))) res.setHeader("Access-Control-Allow-Origin", o);
  try {
    const { pixels, purchaseEnabled } = await readAll();
    res.setHeader("Cache-Control", "public, max-age=300");
    res.json({ purchase: purchaseEnabled, pixels: Object.fromEntries(Object.values(pixels).filter((p) => p.enabled).map((p) => [p.platform, { id: p.pixel_id, signup: p.signup_event, purchase: purchaseEnabled ? p.purchase_event : null }])) });
  } catch (err) { res.setHeader("Cache-Control", "no-store"); serverError(res, err, "public/pixels", req, { status: 503, body: { error: "temporarily_unavailable" } }); }
});

/* ---------- اللوحة ---------- */
export const pixelsAdminRouter = express.Router();
const known = (req, res, next) => (Object.hasOwn(PLATFORMS, req.params.platform) ? next() : res.status(404).json({ error: "not_found" }));
const edit = [requireAdminAuth, requirePermission("app_settings:edit")];
const audit = (req, entityId, oldValue, newValue) => logAdminAction({ adminUserId: req.admin.id, action: "ad_pixel_updated", entity: "ad_pixel", entityId, oldValue, newValue, reason: String(req.body?.reason || req.query?.reason || "").trim(), ipAddress: req.ip });
const slim = (r) => (r ? { pixel_id: r.pixel_id, signup_event: r.signup_event, purchase_event: r.purchase_event, enabled: r.enabled } : null);

pixelsAdminRouter.get("/pixels", requireAdminAuth, requirePermission("app_settings:view"), async (req, res) => {
  try { res.setHeader("Cache-Control", "no-store"); res.json({ ...(await readAll()), canEdit: req.admin.can("app_settings:edit") }); } catch (err) { fail(res, err, "admin/pixels", req); }
});
pixelsAdminRouter.put("/pixels/settings", ...edit, requireReasonAndLog("update_ad_pixels", { resolveTargetUserId: () => null }), async (req, res) => {
  try {
    if (typeof req.body?.purchaseEnabled !== "boolean") return res.status(400).json({ error: "invalid_value" });
    const before = (await readAll()).purchaseEnabled;
    await query(`UPDATE ad_pixel_settings SET purchase_enabled = $1, updated_at = now() WHERE id = 1`, [req.body.purchaseEnabled]);
    await audit(req, "purchase_event", { enabled: before }, { enabled: req.body.purchaseEnabled });
    res.json(await readAll());
  } catch (err) { fail(res, err, "admin/pixels:settings", req); }
});
pixelsAdminRouter.put("/pixels/:platform", ...edit, known, requireReasonAndLog("update_ad_pixels", { resolveTargetUserId: () => null }), async (req, res) => {
  try {
    const { platform } = req.params; const { value, error } = parsePixel(platform, req.body);
    if (error) return res.status(400).json({ error });
    const old = (await readAll()).pixels[platform];
    await query(`INSERT INTO ad_pixels (platform, pixel_id, signup_event, purchase_event, enabled, updated_by) VALUES ($1,$2,$3,$4,$5,$6)
      ON CONFLICT (platform) DO UPDATE SET pixel_id=$2, signup_event=$3, purchase_event=$4, enabled=$5, updated_by=$6, updated_at=now()`,
      [platform, value.pixel_id, value.signup_event, value.purchase_event, req.body?.enabled !== false, req.admin.id]);
    const all = await readAll(); await audit(req, platform, slim(old), slim(all.pixels[platform]));
    res.json(all);
  } catch (err) { fail(res, err, "admin/pixels:update", req); }
});
pixelsAdminRouter.delete("/pixels/:platform", ...edit, known, requireReasonAndLog("update_ad_pixels", { resolveTargetUserId: () => null }), async (req, res) => {
  try {
    const old = (await readAll()).pixels[req.params.platform];
    if (old) { await query(`DELETE FROM ad_pixels WHERE platform = $1`, [req.params.platform]); await audit(req, req.params.platform, slim(old), null); }
    res.json(await readAll());
  } catch (err) { fail(res, err, "admin/pixels:delete", req); }
});

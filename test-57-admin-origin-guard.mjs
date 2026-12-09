import { requireDedicatedDatabase } from "./test-support/guard.mjs"; // يجب أن يبقى أول استيراد
/**
 * KANAF-ORD-0026 أ-1 — حارس أصل الإدارة (admin/origin-guard.js) وإخراج /admin من CORS بـcredentials.
 *
 * الخادم الكامل بـADMIN_ALLOWED_ORIGINS مضبوط على أصل اللوحة. الطلبات بـnode:http لأن ترويسة Origin
 * تُضبط فيه كما يرسلها المتصفح.
 *
 *  G1 🔴 أصل أجنبي (نطاق فرعي آخر تحت tanfs.net، الموقع نفسه بعد النقل) → 403 على POST وPUT وDELETE
 *  G2 أصل اللوحة المضبوط في المتغيّر يمرّ
 *  G3 أصل الطلب نفسه يمرّ (اللوحة على admin.* وapi.* معاً: كلاهما «أصل نفسه» لطلباته)
 *  G4 بلا Origin يمرّ
 *  G5 Origin: null (إطار معزول) → 403
 *  G6 GET بأصل أجنبي لا يُرفض بالحارس، لكن ردّه بلا Access-Control-Allow-Origin ولا Allow-Credentials
 *  G7 /api/ ما زال يعكس ALLOWED_ORIGINS كما كان (التطبيق لم يُمسّ)
 *  F1 المتغيّر غير مضبوط → لا يمنع شيئاً، ويطبع تحذيراً صريحاً باسمه
 *  F2 الإقلاع الفعلي بلا المتغيّر يطبع التحذير نفسه (عملية فرعية)
 */
requireDedicatedDatabase(import.meta.url);
import http from "node:http";
import { spawn } from "node:child_process";
import bcrypt from "bcrypt";

const PORT = 4657;
const PANEL = "https://admin.tanfs.net";
process.env.PORT = String(PORT);
process.env.SKIP_PDF_BOOT_CHECK = "1";
process.env.ALLOWED_ORIGINS = "https://tanfs.net,https://app.tanfs.net";
process.env.ADMIN_ALLOWED_ORIGINS = PANEL;
const logs = []; const rl = console.log, re = console.error, rw = console.warn;
console.log = (...a) => logs.push(a.join(" ")); console.error = console.log; console.warn = console.log;
await import("./index.js");
const { query, pool } = await import("./db/pool.js");
const { createAdminOriginGuard } = await import("./admin/origin-guard.js");
await new Promise((r) => setTimeout(r, 300));
const SELF = `http://127.0.0.1:${PORT}`;
const R = []; const ok = (l, c, x = "") => R.push([l, !!c, x]);

function call(method, path, { origin, cookie, body, host } = {}) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const headers = { Accept: "application/json" };
    if (data) { headers["Content-Type"] = "application/json"; headers["Content-Length"] = Buffer.byteLength(data); }
    if (origin !== undefined) headers.Origin = origin;
    if (cookie) headers.Cookie = cookie;
    if (host) headers.Host = host;
    const rq = http.request({ host: "127.0.0.1", port: PORT, method, path, headers }, (res) => {
      let raw = ""; res.setEncoding("utf8"); res.on("data", (c) => (raw += c));
      res.on("end", () => { let j = {}; try { j = JSON.parse(raw); } catch {} resolve({ status: res.statusCode, headers: res.headers, body: j, raw }); });
    });
    rq.on("error", reject); if (data) rq.write(data); rq.end();
  });
}
const cookieOf = (r) => (r.headers["set-cookie"] || []).map((c) => c.split(";")[0]).filter((c) => c.startsWith("kanaf_admin_access=")).join("; ");

try {
  const PW = "Origin-Guard-Pass-2026";
  await query(`INSERT INTO admin_users (name,email,password_hash,role) VALUES ('مالك','og-owner@kanaf.test',$1,'owner')`, [await bcrypt.hash(PW, 10)]);
  const login = (origin) => call("POST", "/admin/auth/login", { origin, body: { email: "og-owner@kanaf.test", password: PW } });

  /* ---------- G1 أصل أجنبي ---------- */
  let r = await login("https://evil.tanfs.net");
  ok("G1a 🔴 دخول من أصل أجنبي → 403 forbidden_origin (ولا كوكي)", r.status === 403 && r.body.error === "forbidden_origin" && !cookieOf(r), `${r.status} ${r.raw.slice(0, 80)}`);
  r = await login(SELF);
  const cookie = cookieOf(r);
  ok("G3a دخول من أصل الطلب نفسه يمرّ ويضع كوكي الجلسة", r.status === 200 && !!cookie, `${r.status} ${r.raw.slice(0, 80)}`);
  r = await call("PUT", "/admin/app-settings/support_email", { origin: "https://app.tanfs.net", cookie, body: { value: "evil@tanfs.net" } });
  ok("G1b 🔴 PUT إعداد بكوكي مدير صالح من app.tanfs.net (مسموح في ALLOWED_ORIGINS) → 403", r.status === 403 && r.body.error === "forbidden_origin", `${r.status}`);
  r = await call("DELETE", "/admin/discounts/1", { origin: "https://tanfs.net", cookie });
  ok("G1c 🔴 DELETE من tanfs.net → 403 قبل أي معالج", r.status === 403, `${r.status}`);
  const { rows: [{ v: afterForeign }] } = await query(`SELECT value #>> '{}' v FROM app_settings WHERE key = 'support_email'`);
  ok("G1d 🔴 القيمة لم تتغيّر في القاعدة بعد الطلب الأجنبي", afterForeign !== "evil@tanfs.net", String(afterForeign));

  /* ---------- G2 أصل اللوحة ---------- */
  r = await call("PUT", "/admin/app-settings/support_email", { origin: PANEL, cookie, body: { value: "panel@tanfs.net" } });
  ok("G2 PUT من أصل اللوحة المضبوط (https://admin.tanfs.net) يمرّ ويُحفظ", r.status === 200, `${r.status} ${r.raw.slice(0, 120)}`);

  /* ---------- G3 أصل الطلب نفسه ---------- */
  r = await call("PUT", "/admin/app-settings/support_email", { origin: SELF, cookie, body: { value: "self@tanfs.net" } });
  ok("G3b PUT من أصل الطلب نفسه يمرّ ويُحفظ", r.status === 200, `${r.status}`);
  r = await call("PUT", "/admin/app-settings/support_email", { origin: "http://api.tanfs.test", host: "api.tanfs.test", cookie, body: { value: "self2@tanfs.net" } });
  ok("G3c أصل الطلب نفسه يُحسب من Host: اللوحة على نطاق آخر للخدمة نفسها تمرّ بلا ضبط إضافي", r.status === 200, `${r.status}`);

  /* ---------- G4 بلا Origin ---------- */
  r = await call("PUT", "/admin/app-settings/support_email", { cookie, body: { value: "noorigin@tanfs.net" } });
  ok("G4 PUT بلا ترويسة Origin يمرّ ويُحفظ", r.status === 200, `${r.status}`);
  const { rows: [{ v: finalV }] } = await query(`SELECT value #>> '{}' v FROM app_settings WHERE key = 'support_email'`);
  ok("G4b القيمة المحفوظة آخراً هي قيمة الطلب بلا Origin", finalV === "noorigin@tanfs.net", String(finalV));

  /* ---------- G5 Origin: null ---------- */
  r = await call("POST", "/admin/auth/login", { origin: "null", body: { email: "og-owner@kanaf.test", password: PW } });
  ok("G5 Origin: null (إطار معزول أو تحويل) → 403", r.status === 403, `${r.status}`);

  /* ---------- G6 القراءة ---------- */
  r = await call("GET", "/admin/app-settings", { origin: "https://app.tanfs.net", cookie });
  ok("G6 🔴 GET /admin من app.tanfs.net: الحارس لا يمسّه، لكن الرد بلا Access-Control-Allow-Origin ولا Allow-Credentials (فلا يقرؤه نصّ أجنبي)",
    r.status === 200 && !("access-control-allow-origin" in r.headers) && !("access-control-allow-credentials" in r.headers), JSON.stringify({ s: r.status, acao: r.headers["access-control-allow-origin"], acac: r.headers["access-control-allow-credentials"] }));
  r = await call("OPTIONS", "/admin/app-settings/support_email", { origin: "https://app.tanfs.net" });
  ok("G6b الفحص المسبق (preflight) لـ/admin من أصل أجنبي بلا ترويسات سماح", !("access-control-allow-origin" in r.headers), JSON.stringify(r.headers["access-control-allow-origin"]));

  /* ---------- G7 /api/ كما كان ---------- */
  r = await call("GET", "/api/content/catalog", { origin: "https://app.tanfs.net" });
  ok("G7 /api/ ما زال يعكس app.tanfs.net مع credentials (التطبيق لم يُمسّ)", r.headers["access-control-allow-origin"] === "https://app.tanfs.net" && r.headers["access-control-allow-credentials"] === "true", JSON.stringify([r.status, r.headers["access-control-allow-origin"]]));

  /* ---------- F1 fail open ---------- */
  const warned = [];
  const off = createAdminOriginGuard({ env: {}, warn: (m) => warned.push(m) });
  let passed = 0;
  const fakeRes = { status() { return { json() {} }; } };
  for (const origin of ["https://evil.example", "null", undefined]) {
    off({ method: "POST", headers: origin === undefined ? {} : { origin }, protocol: "https", get: () => "api.tanfs.net" }, fakeRes, () => passed++);
  }
  ok("F1 🔴 المتغيّر غير مضبوط: لا يمنع شيئاً (3/3 تمرّ)، ويحذّر باسم المتغيّر", off.enabled === false && passed === 3 && warned.length === 1 && /ADMIN_ALLOWED_ORIGINS/.test(warned[0]) && /غير مفعَّل/.test(warned[0]), JSON.stringify({ passed, warned }));
  ok("F1b والحارس المضبوط على الخادم الحي مفعّل بالقائمة المتوقعة", logs.every((l) => !/حارس أصل الإدارة غير مفعَّل/.test(l)), "");
} catch (e) { R.push(["!! stopped: " + String(e.stack || e).slice(0, 300), false]); }

/* ---------- F2 الإقلاع الفعلي بلا المتغيّر ---------- */
try {
  const env = { ...process.env, PORT: "4658", ADMIN_ALLOWED_ORIGINS: "" };
  const child = spawn(process.execPath, ["-e", `import("./index.js")`], { cwd: process.cwd(), env, stdio: ["ignore", "pipe", "pipe"] });
  let out = ""; child.stdout.on("data", (d) => (out += d)); child.stderr.on("data", (d) => (out += d));
  await new Promise((r) => setTimeout(r, 2500));
  child.kill("SIGTERM");
  ok("F2 🔴 إقلاع حقيقي بلا ADMIN_ALLOWED_ORIGINS يطبع: «حارس أصل الإدارة غير مفعَّل — ADMIN_ALLOWED_ORIGINS غير مضبوط»", /حارس أصل الإدارة غير مفعَّل — ADMIN_ALLOWED_ORIGINS غير مضبوط/.test(out), out.slice(0, 200));
} catch (e) { R.push(["!! F2 stopped: " + String(e.stack || e).slice(0, 300), false]); }

console.log = rl; console.error = re; console.warn = rw;
let p = 0, f = 0;
for (const [l, c, x] of R) { if (c) { p++; console.log(`  PASS  ${l}`); } else { f++; console.log(`  FAIL  ${l}${x ? `  (${x})` : ""}`); } }
console.log(`\n  ${p} passed, ${f} failed`);
if (f) console.log(logs.slice(-12).join("\n"));
await pool.end().catch(() => {});
process.exit(f ? 1 : 0);

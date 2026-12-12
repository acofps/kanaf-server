import { requireDedicatedDatabase } from "./test-support/guard.mjs"; // يجب أن يبقى أول استيراد
/**
 * KANAF-ORD-0030 §2 — الطلب التمهيدي من أصل غير مسموح: ردّ موحّد يُنهى في موضع واحد، وتسجيل مرة لكل أصل.
 *
 * الخادم الكامل. الطرق تُعدّ وقت التشغيل من مكدّس Router نفسه (لا قائمة مكتوبة باليد تنسى طريقاً):
 * كل طريق مسجَّل على app وفي كل Router مركّب، ومعها مسارات خارج /admin و/api (ثابتة، SPA، مجهولة).
 *
 *  U1 🔴 OPTIONS من أصل غير مسموح على كل طريق مُعدَّد → 403 { error: "forbidden_origin" } بلا أي ترويسة Access-Control-*
 *  U2 أشكال الأصل الممنوع: null، ونطاق يحمل المسموح بادئةً، واختلاف حالة الأحرف، ومسموح لـ/api لكنه على /admin
 *  A1 أصل مسموح يمرّ: 204 بـAllow-Origin وAllow-Credentials، على طريق داخل Router وطريق مسجّل على app
 *  A2 أصل الطلب نفسه يمرّ؛ وطلب بلا Origin لا يمسّه الوسيط
 *  E1 🔴 القرار نفسه قرار CORS حرفاً: لكل (أصل × مسار) الرفض التمهيدي ⇔ غياب Allow-Origin عن GET نفسه
 *  P1 /api/public/* لم يُمسّ: OPTIONS منه 405 كما كان (CORS خاص بها، ممنوع تغييره)
 *  L1 🔴 التسجيل مرة واحدة لكل أصل: طلبات كثيرة من أصلين → سطران في السجل النصّي وصفّان في system_errors بعدّاد 1
 *  L2 السقف: بعد N أصل لا يُحفظ جديد، ويُسجَّل «بلغ السقف» مرة واحدة، والرفض باقٍ لكل أصل
 *  N1 الطلبات غير OPTIONS لا يمسّها الوسيط
 */
requireDedicatedDatabase(import.meta.url);
import http from "node:http";

const PORT = 4659;
process.env.PORT = String(PORT);
process.env.SKIP_PDF_BOOT_CHECK = "1";
process.env.ALLOWED_ORIGINS = "https://tanfs.net,https://app.tanfs.net";
process.env.ADMIN_ALLOWED_ORIGINS = "https://admin.tanfs.net";
const logs = []; const rl = console.log;
console.log = (...a) => logs.push(a.join(" ")); console.error = console.log; console.warn = console.log;
await import("./index.js");
const { query, pool } = await import("./db/pool.js");
const { createPreflightRejector, PREFLIGHT_LOG_MAX_ORIGINS } = await import("./ops/preflight-reject.js");
await new Promise((r) => setTimeout(r, 300));
const SELF = `http://127.0.0.1:${PORT}`;
const R = []; const ok = (l, c, x = "") => R.push([l, !!c, x]);

function call(method, path, { origin, acrm } = {}) {
  return new Promise((resolve, reject) => {
    const headers = { Accept: "application/json" };
    if (origin !== undefined) headers.Origin = origin;
    if (acrm) { headers["Access-Control-Request-Method"] = acrm; headers["Access-Control-Request-Headers"] = "content-type"; }
    const rq = http.request({ host: "127.0.0.1", port: PORT, method, path, headers }, (res) => {
      let raw = ""; res.setEncoding("utf8"); res.on("data", (c) => (raw += c));
      res.on("end", () => { let j = {}; try { j = JSON.parse(raw); } catch {} resolve({ status: res.statusCode, headers: res.headers, body: j, raw }); });
    });
    rq.on("error", reject); rq.end();
  });
}
const preflight = (path, origin) => call("OPTIONS", path, { origin, acrm: "POST" });
const acHeaders = (r) => Object.keys(r.headers).filter((h) => h.startsWith("access-control-"));

/* ---------- تعداد الطرق من مكدّس التطبيق نفسه ---------- */
// التطبيق هو مستمع 'request' على الخادم المستمع على PORT — بلا تعديل تصديرات index.js.
const server = process._getActiveHandles().find((h) => h?.listening && h.address?.()?.port === PORT);
const app = server.listeners("request")[0];
function prefixesOf(layer) {
  if (layer.regexp?.fast_slash) return [""];
  const src = layer.regexp.source;
  // app.use("/x/y", …) → ^\/x\/y\/?(?=\/|$)    و app.use(["/a","/b"], …) → ^\/a\/?(?=\/|$)|^\/b\/?(?=\/|$)
  const parts = src.split("|^").map((p) => p.replace(/^\^/, ""));
  const out = [];
  for (const p of parts) {
    const m = p.match(/^((?:\\\/[\w-]+)+)\\\/\?\(\?=\\\/\|\$\)$/);
    if (m) out.push(m[1].replace(/\\\//g, "/"));
  }
  return out.length ? out : null;
}
const routes = new Map(); // path → methods
const unparsed = [];
function walk(stack, prefix) {
  for (const layer of stack) {
    if (layer.route) {
      const ps = Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path];
      for (const p of ps) {
        if (p instanceof RegExp) { routes.set(`${prefix}/users/1 (SPA ${p})`, ["get"]); continue; }
        const concrete = (prefix + p).replace(/:(\w+)\??/g, (_, n) => (/id$/i.test(n) ? "00000000-0000-0000-0000-000000000000" : "x"));
        routes.set(concrete, [...new Set([...(routes.get(concrete) || []), ...Object.keys(layer.route.methods)])]);
      }
    } else if (layer.handle?.stack) {
      const ps = prefixesOf(layer);
      if (!ps) { unparsed.push(String(layer.regexp)); continue; }
      for (const p of ps) walk(layer.handle.stack, prefix + p);
    }
  }
}
walk(app._router.stack, "");
const extra = ["/", "/admin", "/api", "/api/nope", "/admin/nope", "/nope", "/users/1", "/index.html", "/assets/x.js", "/robots.txt", "/favicon.ico"];
const paths = [...new Set([...[...routes.keys()].map((k) => k.split(" ")[0]), ...extra])].filter((p) => !p.startsWith("/api/public/"));
ok("U0 تعداد الطرق من مكدّس التطبيق: أكثر من 150 طريقاً، ولا Router مركّب تعذّر فهم بادئته",
  routes.size > 150 && unparsed.length === 0, `routes=${routes.size} paths=${paths.length} unparsed=${JSON.stringify(unparsed)}`);

try {
  /* ---------- U1 كل الطرق ---------- */
  const EVIL = "https://evil.example";
  const bad = [];
  const statusHist = {};
  for (const p of paths) {
    const r = await preflight(p, EVIL);
    statusHist[r.status] = (statusHist[r.status] || 0) + 1;
    if (r.status !== 403 || r.body.error !== "forbidden_origin" || acHeaders(r).length || !/origin/i.test(r.headers.vary || "")) bad.push(`${p}→${r.status} ${acHeaders(r).join(",")}`);
  }
  ok(`U1 🔴 OPTIONS من أصل غير مسموح على كل المسارات (${paths.length}) → 403 forbidden_origin بلا Access-Control-* ومع Vary: Origin`,
    bad.length === 0, `hist=${JSON.stringify(statusHist)} bad=${bad.slice(0, 8).join(" | ")}`);

  /* ---------- U2 أشكال الأصل ---------- */
  const shapes = [
    ["null", "/api/me"], ["https://app.tanfs.net.evil.com", "/api/me"], ["https://APP.tanfs.net", "/api/chat"],
    ["http://app.tanfs.net", "/api/chat"], ["https://app.tanfs.net", "/admin/auth/login"], ["https://admin.tanfs.net", "/admin/users"],
    ["https://tanfs.net", "/admin"],
  ];
  const u2 = [];
  for (const [o, p] of shapes) { const r = await preflight(p, o); u2.push(`${o} ${p}→${r.status}${acHeaders(r).length ? "+AC" : ""}`); }
  ok("U2 null، وبادئة مسموح، وحالة أحرف، وhttp، وأصل مسموح لـ/api على /admin، وأصل اللوحة من غير أصل الطلب → كلها 403 بلا AC",
    u2.every((s) => s.endsWith("→403")), u2.join(" | "));

  /* ---------- A1/A2 المسموح ---------- */
  let r = await preflight("/api/me", "https://app.tanfs.net");
  ok("A1a أصل مسموح على طريق داخل Router (/api/me) → 204 بـAllow-Origin وAllow-Credentials",
    r.status === 204 && r.headers["access-control-allow-origin"] === "https://app.tanfs.net" && r.headers["access-control-allow-credentials"] === "true", `${r.status} ${acHeaders(r)}`);
  r = await preflight("/api/chat", "https://tanfs.net");
  ok("A1b أصل مسموح على طريق مسجّل على app (/api/chat) → 204 بـAllow-Origin", r.status === 204 && r.headers["access-control-allow-origin"] === "https://tanfs.net", `${r.status}`);
  r = await preflight("/api/chat", SELF);
  ok("A2a أصل الطلب نفسه يمرّ (204)", r.status === 204, `${r.status}`);
  r = await call("OPTIONS", "/api/chat", {});
  ok("A2b OPTIONS بلا Origin لا يمسّه الوسيط (ليس 403)", r.status !== 403, `${r.status}`);

  /* ---------- E1 تطابق القرار مع CORS ---------- */
  const origins = [SELF, "https://app.tanfs.net", "https://tanfs.net", "https://www.tanfs.net", "https://admin.tanfs.net", EVIL, "null", "https://app.tanfs.net.evil.com"];
  const ePaths = ["/api/support-info", "/api/health", "/api/content/catalog", "/admin/auth/me", "/admin/users"];
  /* أصل الطلب نفسه خارج التكافؤ عمداً: على /admin لا يعطيه CORS ترويسة (origin:false لكل /admin، أ-1)
     لأن الطلب من الأصل نفسه لا يحتاجها ولا يُسبق بطلب تمهيدي في المتصفح أصلاً — فهو مسموح لا ممنوع،
     وحارس الإدارة يقبله كذلك. فيُفحص وحده (E1b): لا يُرفض على أي مسار. */
  const mism = []; let cells = 0; const selfRejected = [];
  for (const o of origins) for (const p of ePaths) {
    const pf = await preflight(p, o);
    if (o === SELF) { if (pf.status === 403) selfRejected.push(p); continue; }
    const g = await call("GET", p, { origin: o }); cells++;
    const rejected = pf.status === 403; const getAllowed = g.headers["access-control-allow-origin"] === o;
    if (rejected === getAllowed) mism.push(`${o} ${p}: pre=${pf.status} getACAO=${g.headers["access-control-allow-origin"] || "-"}`);
  }
  ok(`E1 🔴 لكل (أصل أجنبي × مسار) من ${cells}: رفض تمهيدي ⇔ GET نفسه بلا Allow-Origin (القرار قرار CORS حرفاً)`, mism.length === 0, mism.slice(0, 6).join(" | "));
  ok(`E1b أصل الطلب نفسه لا يُرفض على أي من ${ePaths.length} مسارات (ومنها /admin)`, selfRejected.length === 0, selfRejected.join(" "));

  /* ---------- P1 /api/public ---------- */
  const p1 = [];
  for (const p of ["/api/public/landing", "/api/public/legal"]) for (const o of [EVIL, "https://tanfs.net"]) {
    const x = await preflight(p, o); p1.push(`${o} ${p}→${x.status} ACAO=${x.headers["access-control-allow-origin"] || "-"}`);
  }
  ok("P1 /api/public/* لم يُمسّ: OPTIONS → 405 من أي أصل، وAllow-Origin لأصل الموقع وحده كما كان",
    p1[0].includes("→405 ACAO=-") && p1[1].includes("→405 ACAO=https://tanfs.net") && p1[2].includes("→405 ACAO=-") && p1[3].includes("→405 ACAO=https://tanfs.net"), p1.join(" | "));

  /* ---------- L1 مرة واحدة لكل أصل ---------- */
  await query(`DELETE FROM system_errors`);
  const A = "https://once-a.example", B = "https://once-b.example";
  const before = logs.length;
  for (let i = 0; i < 6; i++) await preflight(["/api/me", "/api/chat", "/admin/users"][i % 3], A);
  for (let i = 0; i < 4; i++) await preflight("/api/plan", B);
  await new Promise((r) => setTimeout(r, 400));
  const lines = logs.slice(before).filter((l) => l.includes("preflight from disallowed origin"));
  const { rows } = await query(`SELECT kind, message, location, http_status, count FROM system_errors WHERE kind = 'CorsOriginRejected' ORDER BY message`);
  ok("L1a 🔴 عشرة طلبات من أصلين → سطران في السجل النصّي (مرة لكل أصل)",
    lines.length === 2 && lines.some((l) => l.includes(A)) && lines.some((l) => l.includes(B)), JSON.stringify(lines));
  ok("L1b 🔴 وصفّان في «أخطاء النظام» بعدّاد 1، والأصل ظاهر في الرسالة بعد التنقية، وstatus 403",
    rows.length === 2 && rows.every((x) => x.count === 1 && x.http_status === 403 && x.location === "cors:preflight") &&
    rows.some((x) => x.message.includes(A)) && rows.some((x) => x.message.includes(B)), JSON.stringify(rows));

  /* ---------- L2 السقف (وحدة) ---------- */
  const recs = []; const warns = [];
  const mw = createPreflightRejector({ allowedOrigins: [], record: (e) => recs.push(e.name), warn: (m) => warns.push(m), maxOrigins: 3 });
  // allowedOrigins فارغة = كل أصل مسموح لغير /admin؛ فالتجربة على /admin حيث كل أصل أجنبي ممنوع.
  const statuses = [];
  for (let i = 0; i < 10; i++) for (let k = 0; k < 2; k++) {
    const req = { method: "OPTIONS", path: "/admin/users", protocol: "http", headers: { origin: `https://o${i}.example` }, get: () => "127.0.0.1:1" };
    const res = { h: {}, setHeader(k2, v) { this.h[k2] = v; }, status(s) { this.s = s; return this; }, json() { statuses.push(this.s); return this; } };
    mw(req, res, () => statuses.push("next"));
  }
  ok("L2 🔴 سقف 3: عشرون طلباً من عشرة أصول → 3 تسجيلات + سطر «بلغ السقف» واحد، والذاكرة 3، والرفض 403 للعشرين",
    recs.length === 4 && recs.filter((n) => n === "CorsOriginLogCap").length === 1 && mw._seen.size === 3 && statuses.length === 20 && statuses.every((s) => s === 403),
    `recs=${JSON.stringify(recs)} seen=${mw._seen.size} statuses=${[...new Set(statuses)]}`);
  ok("L2b السقف الافتراضي في الإنتاج 100", PREFLIGHT_LOG_MAX_ORIGINS === 100, String(PREFLIGHT_LOG_MAX_ORIGINS));

  /* ---------- N1 غير OPTIONS ---------- */
  r = await call("GET", "/api/support-info", { origin: EVIL });
  const r2 = await call("POST", "/api/contact", { origin: EVIL });
  ok("N1 GET وPOST من أصل غير مسموح لا يمسّهما الوسيط (ليسا 403 forbidden_origin)", r.body.error !== "forbidden_origin" && r2.body.error !== "forbidden_origin", `${r.status} ${r2.status}`);

  // للتقرير: توزيع الطرق المُعدَّدة
  logs.push(`[route-count] ${routes.size}`);
} finally {
  console.log = rl;
  for (const [l, p, x] of R) console.log(`${p ? "PASS" : "FAIL"}  ${l}${x ? `\n      ${x}` : ""}`);
  const f = R.filter((x) => !x[1]).length;
  console.log(`\n${R.length - f}/${R.length} passed`);
  await pool.end().catch(() => {});
  process.exit(f ? 1 : 0);
}

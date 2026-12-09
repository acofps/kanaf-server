import { requireDedicatedDatabase } from "./test-support/guard.mjs"; // يجب أن يبقى أول استيراد
/**
 * KANAF-ORD-0030 §5 — robots.txt على مضيف الخادم واللوحة.
 *
 * قبله: /robots.txt فيه نقطة فلا يصل صائد SPA، ولا ملف، فيردّ 404 HTML.
 * بعده: يُبنى من admin-src/public إلى admin-ui ويخدمه express.static كسائر ملفات اللوحة.
 *  R1 GET /robots.txt → 200 text/plain فيه User-agent: * وDisallow: /
 *  R2 HEAD يعمل، ومن أي مضيف (api.* وadmin.* خدمة واحدة)
 *  R3 المصدر والناتج متطابقان بايتاً بايتاً (لا تعديل يدوي على admin-ui)
 *  R4 صائد SPA لم يُمسّ: مسار بلا نقطة ما زال يعيد index.html، و/api و/admin المجهولان JSON 404
 */
requireDedicatedDatabase(import.meta.url);
import http from "node:http";
import fs from "node:fs";

const PORT = 4660;
process.env.PORT = String(PORT);
process.env.SKIP_PDF_BOOT_CHECK = "1";
const logs = []; const rl = console.log;
console.log = (...a) => logs.push(a.join(" ")); console.error = console.log; console.warn = console.log;
await import("./index.js");
const { pool } = await import("./db/pool.js");
await new Promise((r) => setTimeout(r, 300));
const R = []; const ok = (l, c, x = "") => R.push([l, !!c, x]);
const call = (method, path, host) => new Promise((resolve, reject) => {
  const rq = http.request({ host: "127.0.0.1", port: PORT, method, path, headers: host ? { Host: host } : {} }, (res) => {
    let raw = ""; res.setEncoding("utf8"); res.on("data", (c) => (raw += c)); res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, raw }));
  });
  rq.on("error", reject); rq.end();
});
try {
  let r = await call("GET", "/robots.txt");
  ok("R1 GET /robots.txt → 200 text/plain، User-agent: * وDisallow: /",
    r.status === 200 && /^text\/plain/.test(r.headers["content-type"] || "") && /^User-agent: \*$/m.test(r.raw) && /^Disallow: \/$/m.test(r.raw), `${r.status} ${r.headers["content-type"]} ${JSON.stringify(r.raw.slice(-40))}`);
  const h = await call("HEAD", "/robots.txt");
  const a = await call("GET", "/robots.txt", "api.tanfs.net"), b = await call("GET", "/robots.txt", "admin.tanfs.net");
  ok("R2 HEAD يعمل، والملف نفسه على api.* وadmin.*", h.status === 200 && a.status === 200 && b.status === 200 && a.raw === b.raw && a.raw === r.raw, `${h.status} ${a.status} ${b.status}`);
  ok("R3 admin-ui/robots.txt = admin-src/public/robots.txt بايتاً بايتاً",
    fs.readFileSync("admin-ui/robots.txt").equals(fs.readFileSync("admin-src/public/robots.txt")));
  const spa = await call("GET", "/users/1"), api404 = await call("GET", "/api/nope"), adm404 = await call("GET", "/admin/nope");
  ok("R4 صائد SPA كما كان: /users/1 → index.html، و/api و/admin المجهولان → JSON 404",
    spa.status === 200 && /text\/html/.test(spa.headers["content-type"]) && spa.raw === fs.readFileSync("admin-ui/index.html", "utf8") &&
    api404.status === 404 && /json/.test(api404.headers["content-type"]) && adm404.status === 404 && /json/.test(adm404.headers["content-type"]),
    `${spa.status} ${api404.status} ${adm404.status}`);
} finally {
  console.log = rl;
  let p = 0, f = 0;
  for (const [l, c, x] of R) { if (c) { p++; console.log(`  PASS  ${l}`); } else { f++; console.log(`  FAIL  ${l}${x ? `  (${x})` : ""}`); } }
  console.log(`\n  ${p} passed, ${f} failed`);
  await pool.end().catch(() => {});
  process.exit(f ? 1 : 0);
}

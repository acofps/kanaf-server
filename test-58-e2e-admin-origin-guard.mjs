import { requireDedicatedDatabase } from "./test-support/guard.mjs"; // يجب أن يبقى أول استيراد
/**
 * KANAF-ORD-0026 أ-1 — شرط القبول: الحارس لا يكسر اللوحة.
 * Chromium حقيقي على الخادم الكامل (index.js) واللوحة المبنية (admin-ui)، والحارس **مفعَّل**
 * (ADMIN_ALLOWED_ORIGINS مضبوط على أصل غير أصل الخادم، فلا يمرّ شيء إلا بقاعدة «أصل الطلب نفسه»).
 *  P1 الدخول من شاشة الدخول.
 *  P2 قراءة صفحة «الإعدادات» (القسم الضريبي معروض بقيمه).
 *  P3 تغيير إعداد (الاسم النظامي) بزرّ «حفظ» → محفوظ في القاعدة.
 *  P4 كل طلب /admin مغيّر للحالة أرسله المتصفح حمل Origin (فالحارس فحصه فعلاً)، ولا ردّ 403.
 * لا يعمل إن غاب Playwright: يُسجَّل SKIP بلا فشل.
 */
requireDedicatedDatabase(import.meta.url);
let chromium;
const { createRequire } = await import("node:module");
const { existsSync } = await import("node:fs");
if (!process.env.PLAYWRIGHT_BROWSERS_PATH && existsSync("/opt/pw-browsers")) process.env.PLAYWRIGHT_BROWSERS_PATH = "/opt/pw-browsers";
for (const base of [import.meta.url, "file:///opt/node-tools/", "file:///usr/local/lib/node_modules_global/"]) {
  try { ({ chromium } = createRequire(base)("playwright")); break; } catch { /* التالي */ }
}
if (!chromium) { console.log("  SKIP  Playwright غير متاح في هذه البيئة"); process.exit(0); }
process.env.PORT = "4659";
process.env.SKIP_PDF_BOOT_CHECK = "1";
process.env.ADMIN_ALLOWED_ORIGINS = "https://admin.tanfs.net";
const bcrypt = (await import("bcrypt")).default;
const logs = []; const rl = console.log, re = console.error, rw = console.warn;
console.log = (...a) => logs.push(a.join(" ")); console.error = console.log; console.warn = console.log;
await import("./index.js");
const { query, pool } = await import("./db/pool.js");
await new Promise((r) => setTimeout(r, 300));
const B = "http://127.0.0.1:4659";
const R = []; const ok = (l, c, x = "") => R.push([l, !!c, x]);
const PW = "Owner-Guard-E2E-Pass-2026";
let browser;

try {
  await query(`INSERT INTO admin_users (name,email,password_hash,role) VALUES ('المالك','guard-owner@kanaf.test',$1,'owner')`, [await bcrypt.hash(PW, 10)]);
  await query(`INSERT INTO tax_settings (singleton, legal_name, vat_number, address) VALUES (true, 'اسم قبل الحارس', '300000000000003', 'الرياض')
    ON CONFLICT (singleton) DO UPDATE SET legal_name = EXCLUDED.legal_name, vat_number = EXCLUDED.vat_number, address = EXCLUDED.address`);

  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, locale: "ar-SA" });
  const writes = [];
  page.on("request", (rq) => {
    const u = new URL(rq.url());
    if (u.pathname.startsWith("/admin") && !["GET", "HEAD", "OPTIONS"].includes(rq.method())) writes.push({ m: rq.method(), p: u.pathname, origin: null, rq });
  });
  const statuses = [];
  page.on("response", (rs) => { const u = new URL(rs.url()); if (u.pathname.startsWith("/admin")) statuses.push({ p: u.pathname, m: rs.request().method(), s: rs.status() }); });

  /* P1 */
  await page.goto(`${B}/`);
  await page.fill('input[type="email"]', "guard-owner@kanaf.test");
  await page.fill('input[type="password"]', PW);
  await page.click('button[type="submit"]');
  await page.waitForSelector("nav a[href]", { timeout: 15000 });
  ok("P1 الدخول من شاشة الدخول ينجح والحارس مفعَّل", (await page.locator("nav a[href]").count()) > 0, "");

  /* P2 */
  await page.goto(`${B}/settings`);
  await page.waitForSelector("text=البيانات الضريبية للبائع", { timeout: 15000 });
  const legal = page.locator('div:has(> h3:text("البيانات الضريبية للبائع")) input').first();
  const before = await legal.inputValue();
  ok("P2 صفحة «الإعدادات» تُقرأ وتعرض القيمة المخزّنة", before === "اسم قبل الحارس", JSON.stringify(before));

  /* P3 */
  await legal.fill("اسم بعد الحارس");
  await page.locator('div:has(> h3:text("البيانات الضريبية للبائع")) button:has-text("حفظ")').click();
  await page.waitForSelector("text=حُفظت البيانات الضريبية.", { timeout: 15000 });
  const { rows: [t] } = await query(`SELECT legal_name FROM tax_settings WHERE singleton`);
  ok("P3 تغيير إعداد من اللوحة يُحفظ في القاعدة", t.legal_name === "اسم بعد الحارس", JSON.stringify(t));

  /* P4 */
  for (const w of writes) w.origin = (await w.rq.allHeaders())["origin"] ?? null; // headers() لا يحوي ما تضيفه طبقة الشبكة
  const withOrigin = writes.filter((w) => w.origin === B);
  ok("P4 كل طلب /admin مغيّر للحالة من اللوحة حمل Origin = أصل الخادم (فمرّ بفحص الحارس فعلاً)", writes.length >= 2 && withOrigin.length === writes.length, JSON.stringify(writes.map(({ m, p, origin }) => ({ m, p, origin }))));
  ok("P4b ولا ردّ 403 على أي طلب /admin في التمرين", statuses.length > 0 && statuses.every((s) => s.s !== 403), JSON.stringify(statuses.filter((s) => s.s >= 400)));
  ok("P4c (للسجلّ) عدد طلبات /admin في التمرين", true, `${statuses.length} طلباً، منها ${writes.length} مغيّرة للحالة: ${writes.map((w) => `${w.m} ${w.p}`).join("، ")}`);
} catch (e) { R.push(["!! stopped: " + String(e.stack || e).slice(0, 300), false]); }
finally { if (browser) await browser.close().catch(() => {}); }

console.log = rl; console.error = re; console.warn = rw;
let p = 0, f = 0;
for (const [l, c, x] of R) { if (c) { p++; console.log(`  PASS  ${l}${x ? `  — ${x}` : ""}`); } else { f++; console.log(`  FAIL  ${l}${x ? `  (${x})` : ""}`); } }
console.log(`\n  ${p} passed, ${f} failed`);
if (f) console.log(logs.slice(-12).join("\n"));
await pool.end().catch(() => {});
process.exit(f ? 1 : 0);

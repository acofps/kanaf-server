import { requireDedicatedDatabase } from "./test-support/guard.mjs"; // يجب أن يبقى أول استيراد
/**
 * KANAF-ORD-0035/5 — الاسترداد من صفحة الفواتير، على الخادم الكامل واللوحة المبنية ومزوّد وهمي داخل العملية.
 *  R) حلّ الفاتورة إلى دفعتها: صفر دفعات، دفعة واحدة، فاشلة ثم ناجحة، مستردّة كلها، دفعتان قابلتان.
 *  P) معرّف الدفعة لا يصل إلا لمن يملك payments:refund؛ والمحاسب لا يرى زراً.
 *  U) الزر على الفواتير القابلة وحدها؛ «عدة دفعات» رابط لا اختيار؛ النافذة نفسها؛ نداء واحد إلى
 *     POST /admin/billing/payments/:id/refund؛ الإشعار الدائن يصدر ورقمه في الرسالة.
 *  S) لا نسخة ثانية: RefundModal معرّفة مرة واحدة في admin-src، ومسار استرداد الدفعة واحد في الخادم.
 * لقطات الأدلة في test-support/.local/e2e-ord35-refund/. بلا Playwright: فحوص الخادم وحدها، وSKIP للواجهة.
 */
requireDedicatedDatabase(import.meta.url);
import fs from "node:fs";
import crypto from "node:crypto";
let chromium = null;
{
  const { createRequire } = await import("node:module");
  if (!process.env.PLAYWRIGHT_BROWSERS_PATH && fs.existsSync("/opt/pw-browsers")) process.env.PLAYWRIGHT_BROWSERS_PATH = "/opt/pw-browsers";
  for (const base of [import.meta.url, "file:///opt/node22/lib/node_modules/", "file:///opt/node-tools/", "file:///usr/local/lib/node_modules_global/"]) {
    try { ({ chromium } = createRequire(base)("playwright")); break; } catch { /* التالي */ }
  }
}
process.env.PORT = "4663";
process.env.SKIP_PDF_BOOT_CHECK = "1";
process.env.ALLOWED_ORIGINS = "http://127.0.0.1:4663";

/* مزوّد وهمي — نفس نمط test-12 */
const prov = { payments: new Map(), calls: [] };
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opts = {}) => {
  const href = String(url);
  if (!href.startsWith("https://api.moyasar.com")) return realFetch(url, opts);
  const path = href.replace("https://api.moyasar.com/v1", "");
  const body = opts.body ? JSON.parse(opts.body) : {};
  const json = (s, p) => new Response(JSON.stringify(p), { status: s, headers: { "Content-Type": "application/json" } });
  const m = /^\/payments\/([^/]+)(\/refund)?$/.exec(path);
  if (m) {
    const p = prov.payments.get(m[1]);
    if (!p) return json(404, { message: "nf" });
    if (!m[2]) return json(200, { ...p, refunded_amount: p.refunded });
    prov.calls.push({ id: m[1], amount: body.amount });
    const amt = body.amount ?? p.amount - p.refunded;
    p.refunded += amt; p.status = p.refunded >= p.amount ? "refunded" : "paid";
    return json(200, { id: `rf_${crypto.randomBytes(3).toString("hex")}`, ...p, refunded_amount: p.refunded });
  }
  return json(404, { message: "unmocked" });
};
const logs = []; const rl = console.log; console.log = (...a) => logs.push(a.join(" ")); console.error = console.log; console.warn = console.log;
await import("./index.js");
const { query, pool } = await import("./db/pool.js");
const bcrypt = (await import("bcrypt")).default;
const jwt = (await import("jsonwebtoken")).default;
await new Promise((r) => setTimeout(r, 300));
const B = "http://127.0.0.1:4663";
const SHOTS = "test-support/.local/e2e-ord35-refund"; fs.mkdirSync(SHOTS, { recursive: true });
const R = []; const ok = (l, c, x = "") => R.push([l, !!c, x]);
const PW = "Owner-ORD35-Refund-2026";
let browser;

const cookieOf = (id, role) => `kanaf_admin_access=${jwt.sign({ sub: id, role, type: "access" }, process.env.ADMIN_JWT_SECRET, { expiresIn: "15m" })}`;
async function call(method, path, cookie, body) {
  const r = await realFetch(B + path, { method, headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
  let j = {}; try { j = await r.json(); } catch { /* */ }
  return { status: r.status, body: j };
}
async function member(tag) {
  return (await query(`INSERT INTO users (name,email,password_hash,email_verified_at) VALUES ($1,$2,'x',now()) RETURNING id, email`, [`عضو ${tag}`, `${tag}.o35r@example.com`])).rows[0];
}
/* دفعة ناجحة عبر المسار الحقيقي: فاتورة معلّقة ← حدث payment_paid ← دفعة + رقم فاتورة */
async function paidInvoice(tag) {
  const u = await member(tag);
  const { rows: [inv] } = await query(`INSERT INTO invoices (user_id, plan_id, amount_sar, status, provider_invoice_id) VALUES ($1,'monthly',29,'pending',$2) RETURNING id, provider_invoice_id`, [u.id, `mo_inv_${tag}`]);
  const pid = `mo_pay_${tag}_${crypto.randomBytes(2).toString("hex")}`;
  prov.payments.set(pid, { id: pid, status: "paid", amount: 2900, refunded: 0, currency: "SAR" });
  const evt = { id: `evt_${pid}`, type: "payment_paid", secret_token: process.env.PAYMENT_WEBHOOK_SECRET,
    data: { id: pid, status: "paid", amount: 2900, currency: "SAR", invoice_id: inv.provider_invoice_id, source: { type: "creditcard", company: "mada", number: "XXXX4444" }, metadata: { kanaf_invoice_id: inv.id } } };
  const w = await call("POST", "/api/payments/webhook", null, evt);
  const { rows: [p] } = await query(`SELECT id FROM payments WHERE provider_payment_id = $1`, [pid]);
  return { user: u, invoiceId: inv.id, payId: p?.id, pid, webhook: w.status };
}

try {
  await query(`INSERT INTO tax_settings (singleton, legal_name, vat_number, address) VALUES (true,'مؤسسة اختبار','399999999900003','جدة') ON CONFLICT (singleton) DO NOTHING`);
  await query(`INSERT INTO subscription_plans (plan_key,name,price_sar,duration_days,display_order) VALUES ('monthly','الباقة الشهرية',29.00,30,1) ON CONFLICT (plan_key) DO NOTHING`);
  const mk = async (name, email, role) => (await query(`INSERT INTO admin_users (name,email,password_hash,role,active) VALUES ($1,$2,$3,$4,true) RETURNING id`, [name, email, await bcrypt.hash(PW, 4), role])).rows[0].id;
  const owner = await mk("المالكة", "owner.o35r@kanaf.test", "owner");
  /* المحاسب: admin_users.role = support (أضعف ما يقبله القيد) والدور الفعلي من admin_role_assignments (الترحيل 008). */
  const acct = await mk("المحاسب", "acct.o35r@kanaf.test", "support");
  await query(`INSERT INTO admin_role_assignments (admin_user_id, role) VALUES ($1, 'accountant')`, [acct]);
  const ownerC = cookieOf(owner, "owner"), acctC = cookieOf(acct, "accountant");

  /* ---------- الحالات الخمس ---------- */
  const A = await paidInvoice("a");                       // دفعة واحدة ناجحة
  const Bf = await paidInvoice("b");                      // فاشلة ثم ناجحة
  await query(`INSERT INTO payments (user_id, invoice_id, amount, status, failure_reason, created_at) VALUES ($1,$2,29,'failed','declined', now() - interval '1 hour')`, [Bf.user.id, Bf.invoiceId]);
  const uC = await member("c");                           // معلّقة بلا دفعة
  const { rows: [C] } = await query(`INSERT INTO invoices (user_id, plan_id, amount_sar, status, provider_invoice_id) VALUES ($1,'monthly',29,'pending','mo_inv_c') RETURNING id`, [uC.id]);
  const D = await paidInvoice("d");                       // مستردّة كلها
  const rd = await call("POST", `/admin/billing/payments/${D.payId}/refund`, ownerC, { reason: "إعداد حالة مستردّة" });
  const E = await paidInvoice("e");                       // دفعتان قابلتان على الفاتورة نفسها
  await query(`INSERT INTO payments (user_id, invoice_id, provider_payment_id, amount, status, captured_at) VALUES ($1,$2,'mo_pay_e_dup',29,'paid',now())`, [E.user.id, E.invoiceId]);
  ok("SETUP الحالات الخمس جاهزة (webhook 200، استرداد D 200)", [A, Bf, D, E].every((x) => x.webhook === 200 && x.payId) && rd.status === 200, JSON.stringify([A.webhook, Bf.webhook, D.webhook, E.webhook, rd.status, rd.body]));

  const list = async (c) => (await call("GET", "/admin/billing/invoices?pageSize=100", c)).body.invoices || [];
  const byId = (rows, id) => rows.find((r) => r.id === id) || {};
  const o = await list(ownerC);
  const [a, b, c, d, e] = [A.invoiceId, Bf.invoiceId, C.id, D.invoiceId, E.invoiceId].map((id) => byId(o, id));
  ok("R1 دفعة واحدة ناجحة → 1 دفعة، 1 قابلة، والدفعة هي نفسها", a.payment_count === 1 && a.refundable_count === 1 && a.refundable_payment?.id === A.payId, JSON.stringify(a.refundable_payment));
  ok("R2 فاشلة ثم ناجحة → 2 دفعتان، 1 قابلة، والقابلة هي الناجحة", b.payment_count === 2 && b.refundable_count === 1 && b.refundable_payment?.id === Bf.payId);
  ok("R3 معلّقة بلا دفعة → 0 و0، ولا دفعة", c.payment_count === 0 && c.refundable_count === 0 && c.refundable_payment == null);
  ok("R4 مستردّة كلها → 1 دفعة، 0 قابلة", d.payment_count === 1 && d.refundable_count === 0 && d.refundable_payment == null, JSON.stringify(d));
  ok("R5 دفعتان قابلتان → 2 و2 (الواجهة لا تختار نيابةً عن المسؤول)", e.payment_count === 2 && e.refundable_count === 2);
  const ac = await list(acctC);
  ok("P1 المحاسب: يرى العدّين ولا يرى معرّف الدفعة", ac.length === o.length && ac.every((r) => !("refundable_payment" in r)) && byId(ac, a.id).refundable_count === 1);
  const accRefund = await call("POST", `/admin/billing/payments/${A.payId}/refund`, acctC, { reason: "محاولة بلا صلاحية" });
  ok("P2 المحاسب: الخادم يرفض الاسترداد (403) بمعزل عن الواجهة", accRefund.status === 403, String(accRefund.status));

  /* ---------- S: مصدر واحد ---------- */
  const srcFiles = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((f) => (f.isDirectory() ? srcFiles(`${dir}/${f.name}`) : /\.(jsx?|mjs)$/.test(f.name) ? [`${dir}/${f.name}`] : []));
  const defs = srcFiles("admin-src/src").filter((f) => /function RefundModal\b/.test(fs.readFileSync(f, "utf8")));
  ok("S1 RefundModal معرّفة مرة واحدة (admin-src/src/refund.jsx)", defs.length === 1 && defs[0].endsWith("refund.jsx"), defs.join(","));
  const users = srcFiles("admin-src/src/pages").filter((f) => /import \{[^}]*RefundModal[^}]*\} from "\.\.\/refund\.jsx"/.test(fs.readFileSync(f, "utf8"))).map((f) => f.split("/").pop()).sort();
  ok("S2 المالية والفواتير تستوردانها", JSON.stringify(users) === JSON.stringify(["Billing.jsx", "Invoices.jsx"]), users.join(","));
  const serverRefundRoutes = ["admin/billing.js", "admin/routes.js", "index.js", "payments/routes.js"].flatMap((f) => (fs.readFileSync(f, "utf8").match(/\.post\(\s*["'`][^"'`]*refund[^"'`]*["'`]/g) || []).map((m) => `${f}: ${m.replace(/\s+/g, " ")}`));
  ok("S3 مسارات الاسترداد في الخادم كما كانت: دفعة (اللوحة) واشتراك (يدوي) — لا مسار ثالث", serverRefundRoutes.length === 2, serverRefundRoutes.join(" | "));

  /* ---------- الواجهة ---------- */
  if (!chromium) {
    R.push(["SKIP الواجهة: Playwright غير متاح", true, "skip"]);
  } else {
    browser = await chromium.launch();
    const open = async (email, vp = { width: 1360, height: 900 }) => {
      const ctx = await browser.newContext({ viewport: vp, locale: "ar" });
      const page = await ctx.newPage();
      const posts = [];
      page.on("request", (q) => { if (q.method() === "POST") posts.push(new URL(q.url()).pathname); });
      await page.goto(`${B}/`); await page.fill('input[type="email"]', email); await page.fill('input[type="password"]', PW); await page.click('button[type="submit"]');
      await page.waitForTimeout(800);
      await page.goto(`${B}/invoices`); await page.waitForSelector("table"); await page.waitForTimeout(600);
      return { ctx, page, posts };
    };
    const { ctx, page, posts } = await open("owner.o35r@kanaf.test");
    const has = async (sel) => page.locator(sel).count();
    ok("U1 الزر على A وB فقط، ورابط «عدة دفعات» على E، ولا شيء على C وD",
      (await has(`[data-invoice-refund="${a.id}"]`)) === 1 && (await has(`[data-invoice-refund="${b.id}"]`)) === 1
      && (await has(`[data-invoice-refund="${c.id}"]`)) === 0 && (await has(`[data-invoice-refund="${d.id}"]`)) === 0 && (await has(`[data-invoice-refund="${e.id}"]`)) === 0
      && (await has(`[data-invoice-refund-many="${e.id}"]`)) === 1 && (await has("[data-invoice-refund]")) === 2);
    const manyHref = await page.locator(`[data-invoice-refund-many="${e.id}"]`).getAttribute("href");
    ok("U2 رابط «عدة دفعات» يفتح المدفوعات مفلترة ببريد العميل", manyHref === `/billing/payments?q=${encodeURIComponent(E.user.email)}`, manyHref);
    await page.screenshot({ path: `${SHOTS}/invoices-owner.png`, fullPage: true });

    await page.locator(`[data-invoice-refund="${a.id}"] button`).click(); await page.waitForTimeout(400);
    const dialog = await page.locator("body").innerText();
    ok("U3 النافذة نفسها: «استرداد مبلغ»، والمتبقّي 29.00، وتحذير الإشعار الدائن، وتأكيد",
      /استرداد مبلغ/.test(dialog) && /المتبقّي القابل للاسترداد\s*29\.00 ر\.س/.test(dialog) && /يصدر إشعاراً دائناً بترقيم رسمي/.test(dialog) && (await page.locator('input[type="checkbox"]').count()) >= 1);
    await page.screenshot({ path: `${SHOTS}/refund-dialog-from-invoice.png` });
    const cnBefore = (await query(`SELECT count(*)::int n FROM credit_notes WHERE original_invoice_id = $1`, [a.id])).rows[0].n;
    posts.length = 0;
    await page.locator('input[type="checkbox"]').last().check();
    await page.getByRole("button", { name: "تنفيذ الاسترداد" }).click();
    await page.waitForTimeout(2000);
    const toastTxt = await page.locator("body").innerText();
    const cn = (await query(`SELECT zatca_credit_note_number AS n FROM credit_notes WHERE original_invoice_id = $1`, [a.id])).rows;
    ok("U4 نداء واحد فقط: POST /admin/billing/payments/<دفعة A>/refund", posts.filter((p) => /refund/.test(p)).length === 1 && posts.includes(`/admin/billing/payments/${A.payId}/refund`), JSON.stringify(posts));
    ok("U5 الإشعار الدائن صدر على فاتورة A، ورقمه في الرسالة", cnBefore === 0 && cn.length === 1 && toastTxt.includes(`إشعار دائن ${cn[0].n}`), `${cn[0]?.n} | ${toastTxt.slice(0, 120)}`);
    await page.waitForTimeout(600);
    ok("U6 بعد الاسترداد الكامل يختفي الزر من A ويبقى على B", (await has(`[data-invoice-refund="${a.id}"]`)) === 0 && (await has(`[data-invoice-refund="${b.id}"]`)) === 1);
    await page.screenshot({ path: `${SHOTS}/invoices-owner-after-refund.png`, fullPage: true });
    await ctx.close();

    const ac2 = await open("acct.o35r@kanaf.test");
    ok("U7 المحاسب: لا زر ولا رابط استرداد في الفواتير", (await ac2.page.locator("[data-invoice-refund], [data-invoice-refund-many]").count()) === 0);
    await ac2.page.screenshot({ path: `${SHOTS}/invoices-accountant.png`, fullPage: true });
    await ac2.ctx.close();

    // المالية ← المدفوعات: النافذة المنقولة ما زالت تعمل هناك كما كانت
    const o3 = await open("owner.o35r@kanaf.test");
    await o3.page.goto(`${B}/billing/payments?q=${encodeURIComponent(Bf.user.email)}`); await o3.page.waitForSelector("table"); await o3.page.waitForTimeout(500);
    await o3.page.getByRole("button", { name: "استرداد" }).first().click(); await o3.page.waitForTimeout(300);
    ok("U8 المالية ← المدفوعات: النافذة نفسها تفتح من هناك", /استرداد مبلغ/.test(await o3.page.locator("body").innerText()));
    await o3.ctx.close();
  }
} catch (err) {
  ok("!! توقّف: " + String(err && err.stack || err).split("\n").slice(0, 3).join(" / "), false);
} finally {
  if (browser) await browser.close();
  console.log = rl;
  for (const [l, c, x] of R) console.log(`${x === "skip" ? "SKIP" : c ? "PASS" : "FAIL"}  ${l}${!c && x ? "  (" + x + ")" : ""}`);
  const f = R.filter((r) => !r[1]).length;
  console.log(`\n${R.length - f}/${R.length} passed`);
  await pool.end().catch(() => {});
  process.exit(f ? 1 : 0);
}

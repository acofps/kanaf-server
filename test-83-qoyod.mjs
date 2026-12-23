import { requireDedicatedDatabase } from "./test-support/guard.mjs"; // يجب أن يبقى أول استيراد
/**
 * KANAF-ORD-0056 — ربط الفواتير بقيود، عبر المسار الحقيقي: webhook ← فاتورة ← قيود (خادم محلي بشكل توثيقه) ← بريد.
 */
requireDedicatedDatabase(import.meta.url);
process.env.QOYOD_QR_DELAY_MS = "5";
process.env.INTEGRATIONS_ENC_KEY = Buffer.alloc(32, 7).toString("base64");
import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import { execFileSync } from "node:child_process";
import express from "express";
import cookieParser from "cookie-parser";
import jwt from "jsonwebtoken";
import { query, pool } from "./db/pool.js";
import { startSmtpSink } from "./test-support/smtp-sink.mjs";

const R = []; const ok = (l, c, x = "") => R.push([l, !!c, x]);
const KEY = `qy-${crypto.randomBytes(9).toString("hex")}`; // يُولَّد وقت التشغيل: لا شكل مفتاح في المستودع
const printed = []; const realLog = console.log;
for (const k of ["log", "error", "warn"]) console[k] = (...a) => printed.push(a.map(String).join(" "));

/* ---------- قيود وهمي ---------- */
const PDF = Buffer.from("%PDF-1.4\nQOYOD-INVOICE\n%%EOF");
const qy = { invoices: [], payments: [], products: [], customers: [], categories: [], posts: [], down: false, dropAfterCreate: false, pdfBad: false, priceOff: 0, qrAfter: 2, qrOff: 0, qrBad: null };
/* رمز المرحلة الثانية بشكله: خمسة حقول ثم البصمة والتوقيع والمفتاح. stamped=false = الخمسة وحدها. */
const tlv = (o) => Buffer.concat(Object.entries(o).map(([t, v]) => Buffer.concat([Buffer.from([Number(t), Buffer.from(v).length]), Buffer.from(v)]))).toString("base64");
const qrOf = (x, stamped) => tlv({ 1: "منشأة قيود", 2: "311111111100003", 3: "2026-12-23T16:29:00", 4: (Number(x.total) + qy.qrOff).toFixed(2), 5: "3.78", ...(stamped ? { 6: "h".repeat(44), 7: "s".repeat(96), 8: "k".repeat(88) } : {}) });
const fake = http.createServer(async (rq, rs) => {
  let raw = ""; for await (const c of rq) raw += c;
  const u = new URL(rq.url, "http://x"); const p = u.pathname.replace("/2.0", ""); const body = raw ? JSON.parse(raw) : null;
  const send = (s, j) => { rs.writeHead(s, { "Content-Type": "application/json" }); rs.end(JSON.stringify(j)); };
  if (p === "/file.pdf") { rs.writeHead(200); return rs.end(qy.pdfBad ? "<html>" : PDF); }
  if (rq.headers["api-key"] !== KEY) return send(401, { error: "unauthorized" });
  if (qy.down) return send(503, { error: "down" });
  if (rq.method === "POST") qy.posts.push({ p, raw });
  const G = rq.method === "GET";
  if (G && p === "/accounts" && qy.unmarked) return send(200, { accounts: [{ id: 1, code: "120101", name_ar: "الأراضي" }, { id: 7, code: "110101", name_ar: "النقدية في الخزينة" }, { id: 8, code: "110201", name_ar: "البنك" }, { id: 6, code: "1103", name_ar: "المدينون" }, { id: 9, code: "110202", name_ar: "بنك مؤرشف", status: "Inactive" }] });
  if (G && p === "/accounts") return send(200, { accounts: [
    { id: 7, code: "110201", name_ar: "البنك", type: "Bank", receive_payments: true, status: "Active" }, { id: 12, code: "110103", name_ar: "مدى - ميسر", receive_payments: true, status: "Active" },
    { id: 17, code: "4101", name_ar: "المبيعات", name_en: "Sales", type: "Revenue", receive_payments: false, status: "Active" }] });
  if (G && p === "/inventories") return send(200, { inventories: [{ id: 1, ar_name: "الفرع الرئيسي", name: "Main" }] });
  if (G && p === "/product_unit_types") return send(200, { product_unit_types: [{ id: 6, unit_name: "قطعة" }, { id: 7, unit_name: " وحدة" }] });
  if (G && p === "/categories") return send(200, { categories: qy.categories });
  if (p === "/categories") { const c = { id: 9, ...body.category }; qy.categories.push(c); return send(201, { category: c }); }
  if (G && p === "/products") return send(200, { products: qy.products.filter((x) => x.sku === u.searchParams.get("q[sku_eq]")) });
  if (p === "/products") { const x = { id: 44, ...body.product }; qy.products.push(x); return send(201, { product: x }); }
  if (G && p === "/customers") return send(200, { customers: qy.customers.filter((x) => x.name === u.searchParams.get("q[name_eq]")) });
  if (p === "/customers") { const x = { id: 55, ...body.contact }; qy.customers.push(x); return send(201, { contact: x }); }
  if (G && p === "/invoices") return send(200, { invoices: qy.invoices.filter((x) => x.reference === u.searchParams.get("q[reference_eq]")).map((x) => {
    x.reads = (x.reads || 0) + 1; const done = x.reads > qy.qrAfter; // الختم يتأخر عن الإنشاء
    return { ...x, qrcode_string: qy.qrBad ?? qrOf(x, false), zatca_details: done && !qy.qrBad ? { zatca_status: "REPORTED", qr_code: qrOf(x, true) } : {} };
  }) });
  if (p === "/invoices") {
    const v = body.invoice; if (qy.invoices.some((x) => x.reference === v.reference)) return send(422, { errors: "reference taken" });
    const li = v.line_items[0]; const total = (li.is_inclusive ? li.unit_price : li.unit_price * (1 + li.tax_percent / 100)) + qy.priceOff;
    const x = { id: 100 + qy.invoices.length, reference: v.reference, status: v.status, total: total.toFixed(2), due_amount: total.toFixed(2), paid_amount: "0.0", body: v };
    qy.invoices.push(x);
    if (qy.dropAfterCreate) { qy.dropAfterCreate = false; return rq.socket.destroy(); }
    return send(201, { invoice: x });
  }
  if (p === "/invoice_payments") { const v = body.invoice_payment; qy.payments.push(v); const i = qy.invoices.find((x) => String(x.id) === v.invoice_id); i.due_amount = "0.0"; i.paid_amount = v.amount; i.status = "Paid"; return send(200, { receipt: { id: 1 } }); }
  let m;
  if ((m = /^\/invoices\/(\d+)\/pdf$/.exec(p))) return send(200, { pdf_file: `http://127.0.0.1:${fake.address().port}/file.pdf`, expire_at: "x" });
  if ((m = /^\/invoices\/(\d+)$/.exec(p))) return send(200, { invoice: qy.invoices.find((x) => x.id === Number(m[1])) });
  send(404, {});
});
await new Promise((r) => fake.listen(0, "127.0.0.1", r));
process.env.QOYOD_API_BASE = `http://127.0.0.1:${fake.address().port}/2.0`;

const sink = await startSmtpSink();
delete process.env.KANAF_PAYMENT_PROVIDER_VERIFY;
let N = 0; const realFetch = globalThis.fetch;
globalThis.fetch = async (url, o = {}) => {
  if (!String(url).startsWith("https://api.moyasar.com")) return realFetch(url, o);
  const b = JSON.parse(o.body); const id = `mo_inv_${++N}`;
  return new Response(JSON.stringify({ id, amount: b.amount, currency: b.currency, url: `https://checkout.test/${id}` }), { status: 201, headers: { "Content-Type": "application/json" } });
};
const { paymentsRouter } = await import("./payments/routes.js");
const { integrationsRouter } = await import("./admin/integrations.js");
const { autoReasonMiddleware } = await import("./admin/auto-reason.js");
const { issueAccessToken } = await import("./auth/tokens.js");
const conf = await import("./notifications/subscription-confirmation.js");
const { sweepQoyod, kickQoyod, enqueueQoyod } = await import("./integrations/qoyod.js");
const app = express(); app.set("trust proxy", 1); app.use(express.json()); app.use(cookieParser());
app.use("/api/payments", paymentsRouter); app.use("/admin", autoReasonMiddleware); app.use("/admin", integrationsRouter);
const server = app.listen(0); const B = `http://127.0.0.1:${server.address().port}`;
const rq = async (m, p, b, h = {}) => { const r = await realFetch(B + p, { method: m, headers: { "Content-Type": "application/json", ...h }, body: b ? JSON.stringify(b) : undefined }); const buf = Buffer.from(await r.arrayBuffer()); let j = {}; try { j = JSON.parse(buf); } catch { /* pdf */ } return { status: r.status, body: j, buf }; };
const admin = async (role) => { const { rows: [a] } = await query(`INSERT INTO admin_users (name,email,password_hash,role) VALUES ('q',$1,'x',$2) RETURNING id`, [`q-${role}@kanaf.test`, role]); return { Cookie: `kanaf_admin_access=${jwt.sign({ sub: a.id, role, type: "access" }, process.env.ADMIN_JWT_SECRET, { expiresIn: "15m" })}` }; };
let U = 0, P = 0;
async function buy(company = "mada") {
  const email = `buyer-${++U}@kanaf.test`;
  const { rows: [u] } = await query(`INSERT INTO users (name,email,password_hash,confirmed_adult,email_verified_at) VALUES ('سارة المشترية',$1,'x',true,now()) RETURNING id`, [email]);
  const h = { Authorization: `Bearer ${issueAccessToken({ id: u.id })}` };
  const c = await rq("POST", "/api/payments/create-invoice", { planId: "monthly" }, h);
  const { rows: [i] } = await query(`SELECT provider_invoice_id p FROM invoices WHERE id=$1`, [c.body.invoiceId]);
  const w = await rq("POST", "/api/payments/webhook", { id: `evt_${crypto.randomUUID()}`, type: "payment_paid", secret_token: process.env.PAYMENT_WEBHOOK_SECRET,
    data: { id: `mo_pay_${++P}`, status: "paid", amount: 2900, currency: "SAR", invoice_id: i.p, source: { type: "creditcard", company, number: "XXXX4444" }, metadata: { kanaf_invoice_id: c.body.invoiceId } } });
  await conf.confirmationsSettled(); await new Promise((r) => setTimeout(r, 60));
  const { rows: [row] } = await query(`SELECT i.id, i.status, i.zatca_invoice_number n, i.pdf_data FROM invoices i WHERE id=$1`, [c.body.invoiceId]);
  const { rows: [doc] } = await query(`SELECT * FROM qoyod_documents WHERE document_id=$1`, [row.id]);
  return { ...row, doc, h, email, hook: w.status, mail: sink.inbox.filter((m) => m.to.some((t) => t.includes(email))) };
}
const refDoc = async (id) => (await query(`SELECT * FROM qoyod_documents WHERE document_id=$1`, [id])).rows[0];
const textOf = (buf) => { const f = `${os.tmpdir()}/q83-${crypto.randomUUID()}.pdf`; fs.writeFileSync(f, buf); try { return execFileSync("pdftotext", ["-enc", "UTF-8", f, "-"], { encoding: "utf8" }).replace(/[\s\u200e\u200f\u202a-\u202e\u2066-\u2069]+/g, ""); } finally { fs.unlinkSync(f); } };
const isTicket = (buf, n) => { const t = textOf(buf); return !buf.equals(PDF) && t.includes(n) && t.includes("سارة") && t.includes("311111111100003") && t.includes("قيود"); };
const again = (id) => query(`UPDATE qoyod_documents SET next_attempt_at = now() - interval '1 minute' WHERE document_id=$1`, [id]);

try {
  await query(`INSERT INTO subscription_plans (plan_key,name,price_sar,duration_days,display_order) VALUES ('monthly','الباقة الشهرية',29.00,30,1) ON CONFLICT (plan_key) DO NOTHING`);
  await query(`INSERT INTO billing_settings (singleton) VALUES (true) ON CONFLICT DO NOTHING`);
  await query(`INSERT INTO tax_settings (singleton,legal_name,vat_number) VALUES (true,'مؤسسة تنفس بحرية','300000000000003') ON CONFLICT (singleton) DO NOTHING`);
  const owner = await admin("owner"), support = await admin("support");

  const a = await buy();
  ok("Q1 قبل التفعيل: لا صف ولا نداء إلى قيود، والفاتورة ملفنا نحن", !a.doc && qy.posts.length === 0 && a.pdf_data && !a.pdf_data.equals(PDF));

  let r = await rq("GET", "/admin/integrations/qoyod/options", null, owner);
  ok("Q2 بلا مفتاح: 422 برمز واضح", r.status === 422 && r.body.error === "qoyod_key_missing", JSON.stringify(r.body));
  await rq("PUT", "/admin/integrations/qoyod/api_key", { value: "wrong-key-000000" }, owner);
  r = await rq("GET", "/admin/integrations/qoyod/options", null, owner);
  ok("Q3 مفتاح خاطئ: qoyod_key_rejected", r.status === 422 && r.body.error === "qoyod_key_rejected");
  await rq("PUT", "/admin/integrations/qoyod/api_key", { value: KEY }, owner);
  r = await rq("POST", "/admin/integrations/qoyod/test", {}, owner);
  ok("Q4 فحص الاتصال ينجح بالمفتاح الصحيح", r.status === 200 && r.body.ok === true, JSON.stringify(r.body));
  r = await rq("GET", "/admin/integrations/qoyod/options", null, owner);
  ok("Q5 الخيارات: المستودع باسمه العربي، والحسابات التي تستقبل مدفوعات فقط", r.body.inventories?.[0]?.name === "الفرع الرئيسي" && r.body.accounts?.length === 2 && r.body.accounts[0].id === 7, JSON.stringify(r.body));
  qy.unmarked = true; r = await rq("GET", "/admin/integrations/qoyod/options", null, owner); qy.unmarked = false;
  ok("Q5b حساب بلا علامة تحصيل: تظهر حسابات النقد والبنوك النشطة", r.body.accounts?.map((x) => x.id).join() === "7,8", JSON.stringify(r.body));
  const denied = await Promise.all([rq("GET", "/admin/integrations/qoyod/status", null, support), rq("POST", "/admin/integrations/qoyod/activate", { inventoryId: 1, accountId: 7 }, support), rq("POST", "/admin/integrations/qoyod/retry", {}, support), rq("GET", "/admin/integrations/qoyod/status")]);
  ok("Q6 لغير المالك 403، وبلا جلسة 401", denied.map((x) => x.status).join() === "403,403,403,401", denied.map((x) => x.status).join());
  r = await rq("POST", "/admin/integrations/qoyod/activate", { inventoryId: 1, accountId: 17 }, owner);
  ok("Q7 حساب لا يستقبل مدفوعات مرفوض", r.status === 422 && r.body.error === "qoyod_choice_invalid");
  r = await rq("POST", "/admin/integrations/qoyod/activate", { inventoryId: 1, accountId: 7 }, owner);
  const pr = qy.products[0];
  ok("Q8 التفعيل ينشئ خدمة بضريبة 15% وعميلاً عاماً", r.status === 200 && pr?.type === "Service" && pr.tax_id === "1" && pr.sales_account_id === "17" && pr.product_unit_type_id === "7" && pr.category_id === "9" && qy.customers.length === 1, JSON.stringify(r.body));
  await rq("POST", "/admin/integrations/qoyod/activate", { inventoryId: 1, accountId: 7 }, owner);
  ok("Q9 تفعيل ثانٍ لا يكرر المنتج ولا العميل", qy.products.length === 1 && qy.customers.length === 1);

  const b = await buy(); const v = qy.invoices[0]?.body; const li = v?.line_items?.[0];
  ok("Q10 شراء ← فاتورة معتمدة في قيود برقم فاتورتنا، 29 شاملة الضريبة", b.hook === 200 && v?.reference === b.n && v.status === "Approved" && li.unit_price === 29 && li.tax_percent === 15 && li.is_inclusive === true && v.payment_method === 48 && v.contact_id === 55 && v.inventory_id === 1, JSON.stringify(v));
  ok("Q11 السداد مسجَّل مرة واحدة على الحساب المختار", qy.payments.length === 1 && qy.payments[0].account_id === "7" && qy.payments[0].amount === "29.00");
  ok("Q12 ملف العميل تذكرتنا: رقمه واسمه، واسم المنشأة ورقمها كما في رمز قيود المختوم", b.doc?.status === "synced" && isTicket(b.pdf_data, b.n), JSON.stringify(b.doc));
  ok("Q13 بريد التأكيد يرفق التذكرة نفسها", b.mail.length === 1 && b.mail[0].data.replace(/\s/g, "").includes(b.pdf_data.toString("base64").slice(-400, -4)));
  const got = await rq("GET", `/api/payments/invoices/${b.id}/pdf`, null, b.h);
  ok("Q14 تنزيل العميل = التذكرة نفسها", got.status === 200 && got.buf.equals(b.pdf_data));
  ok("Q15 🔴 لا اسم مشترك ولا بريده في أي طلب إلى قيود", !qy.posts.some((x) => x.raw.includes("سارة") || x.raw.includes("@kanaf.test")));

  qy.down = true; const c = await buy();
  ok("Q16 قيود متوقف ← الدفع والاشتراك والرقم سليمة، والوثيقة تنتظر", c.hook === 200 && c.status === "paid" && c.n && c.doc.status === "pending" && /^qoyod_rejected/.test(c.doc.last_error), JSON.stringify(c.doc));
  const l1 = await rq("GET", "/api/payments/invoices", null, c.h); const p1 = await rq("GET", `/api/payments/invoices/${c.id}/pdf`, null, c.h);
  ok("Q17 حتى تصل نسخة قيود لا يُعرض ملف غيرها للعميل، ولا في البريد", l1.body.invoices[0].has_pdf === false && p1.status === 404 && c.mail.length === 1 && !/application\/pdf/i.test(c.mail[0].data));
  qy.down = false; await again(c.id); await sweepQoyod();
  ok("Q18 المسح يكملها", (await refDoc(c.id)).status === "synced" && isTicket((await rq("GET", `/api/payments/invoices/${c.id}/pdf`, null, c.h)).buf, c.n));

  qy.dropAfterCreate = true; const d = await buy();
  await again(d.id); await sweepQoyod();
  ok("Q19 انقطاع بعد الإنشاء ثم إعادة المحاولة ← فاتورة واحدة وسداد واحد", d.doc.status === "pending" && (await refDoc(d.id)).status === "synced" && qy.invoices.filter((x) => x.reference === d.n).length === 1 && qy.payments.filter((x) => x.reference === `PAY-${d.n}`).length === 1);

  qy.qrBad = "not-a-qr"; const e = await buy(); qy.qrBad = null; await again(e.id);
  await Promise.all([kickQoyod(e.id), sweepQoyod(), kickQoyod(e.id)]);
  ok("Q20 رمز قيود غير صالح ← تنتظر، ثم تكتمل بلا سداد ثانٍ", /^qoyod_qr_pending/.test(e.doc.last_error) && e.doc.status === "pending" && (await refDoc(e.id)).status === "synced" && qy.payments.filter((x) => x.reference === `PAY-${e.n}`).length === 1);

  qy.priceOff = 1; const f = await buy(); qy.priceOff = 0;
  ok("Q21 إجمالي مخالف ← يتوقف للمراجعة بلا سداد", f.doc.status === "failed" && /^qoyod_total_mismatch/.test(f.doc.last_error) && !qy.payments.some((x) => x.reference === `PAY-${f.n}`));
  r = await rq("GET", "/admin/integrations/qoyod/status", null, owner);
  ok("Q22 شاشة الحالة: الأعداد والوثيقة المتوقفة، بلا المفتاح", r.body.counts.synced === 4 && r.body.counts.failed === 1 && r.body.open[0].reference === f.n && !r.buf.includes(KEY), JSON.stringify(r.body.counts));
  qy.invoices.find((x) => x.reference === f.n).total = "29.00"; qy.invoices.find((x) => x.reference === f.n).due_amount = "29.00";
  r = await rq("POST", "/admin/integrations/qoyod/retry", {}, owner);
  ok("Q23 «أعد المحاولة» يكملها بعد التصحيح", r.body.done === 1 && (await refDoc(f.id)).status === "synced", JSON.stringify(r.body));

  qy.qrOff = 1; const x1 = await buy(); qy.qrOff = 0;
  ok("Q30 رمز بإجمالي مخالف ← يتوقف ولا تُطبع تذكرة", x1.doc.status === "failed" && /^qoyod_total_mismatch: QR/.test(x1.doc.last_error), x1.doc.last_error);
  qy.qrAfter = 1e9; const y = await buy(); await query(`UPDATE qoyod_documents SET attempts = 3 WHERE document_id=$1`, [y.id]);
  qy.pdfBad = true; await again(y.id); await sweepQoyod(); const y1 = await refDoc(y.id);
  qy.pdfBad = false; await again(y.id); await sweepQoyod(); qy.qrAfter = 2;
  ok("Q31 لم يُختم الرمز حتى المحاولة الرابعة ← ملف قيود نفسه (والملف التالف لا يُحفظ)", y.doc.status === "pending" && y1.last_error === "qoyod_pdf_invalid" && (await refDoc(y.id)).status === "synced"
    && (await query(`SELECT pdf_data FROM invoices WHERE id=$1`, [y.id])).rows[0].pdf_data.equals(PDF));
  const posts = qy.posts.length; await query(fs.readFileSync("db/migrations/046_ticket_invoices.sql", "utf8")); await sweepQoyod();
  ok("Q32 الترحيل 046 يعيد رسم المكتملة تذاكر، بلا أي إنشاء ولا سداد جديد", qy.posts.length === posts && isTicket((await query(`SELECT pdf_data FROM invoices WHERE id=$1`, [y.id])).rows[0].pdf_data, y.n) && (await refDoc(b.id)).status === "synced");

  const sql = fs.readFileSync("db/migrations/DB008_tnfs_series.sql", "utf8");
  await query(`UPDATE billing_settings SET invoice_number_prefix='INV', credit_note_number_prefix='CN', document_number_token='KANAF'`);
  const h0 = await buy(); await query(sql); const h1 = await buy(); await query(sql); const h2 = await buy();
  ok("Q27 التسلسل المستقل: TNFS-INV-000001 ثم 2، والترحيل مرتين لا يعيد العدّ", /^INV-KANAF-/.test(h0.n) && h1.n === "TNFS-INV-000001" && h2.n === "TNFS-INV-000002" && h2.doc.reference === "TNFS-INV-000002", [h0.n, h1.n, h2.n].join());
  await rq("PUT", "/admin/integrations/qoyod/api_key", { value: KEY }, owner);
  r = await rq("POST", "/admin/integrations/qoyod/activate", { inventoryId: 1, accountId: 7, madaAccountId: 999 }, owner);
  ok("Q28 حساب مدى غير موجود مرفوض", r.status === 422 && r.body.error === "qoyod_choice_invalid");
  await rq("POST", "/admin/integrations/qoyod/activate", { inventoryId: 1, accountId: 7, madaAccountId: 12 }, owner);
  const m = await buy("mada"), vv = await buy("visa"); const accOf = (x) => qy.payments.find((y) => y.reference === `PAY-${x.n}`)?.account_id;
  ok("Q29 مدى إلى حسابها، وفيزا إلى حسابها", accOf(m) === "12" && accOf(vv) === "7", [accOf(m), accOf(vv)].join());
  const cn = crypto.randomUUID(); await enqueueQoyod({ query }, { kind: "credit_note", documentId: cn, reference: "CN-X" });
  ok("Q24 الإشعار الدائن يُسجَّل يدوياً ولا يُرسل", (await refDoc(cn)).status === "manual");
  await rq("DELETE", "/admin/integrations/qoyod/api_key", {}, owner);
  const before = qy.posts.length; const g = await buy();
  ok("Q25 حذف المفتاح يوقف الربط، والفاتورة تعود لملفنا", !g.doc && qy.posts.length === before && g.pdf_data?.subarray(0, 5).toString() === "%PDF-" && !g.pdf_data.equals(PDF));
  ok("Q26 🔴 المفتاح لم يُطبع في أي سطر، ولا في سجل الإجراءات", !printed.some((s) => s.includes(KEY)) && !JSON.stringify((await query(`SELECT * FROM admin_action_log`)).rows).includes(KEY));
} catch (e) { ok("استثناء غير متوقع", false, e.stack); }
console.log = realLog;
for (const [l, c, x] of R) console.log(`${c ? "PASS" : "FAIL"} ${l}${c ? "" : ` — ${String(x).slice(0, 700)}`}`);
server.close(); fake.close(); await sink.close?.(); await pool.end();
try { await (await import("./invoicing/pdf.js")).closeBrowser?.(); } catch { /* */ }
process.exit(R.every((x) => x[1]) ? 0 : 1);

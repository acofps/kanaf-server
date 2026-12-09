/**
 * KANAF-ORD-0033 §1 — العناوين المرسَلة إلى المزوّد عند إنشاء فاتورة.
 *
 * الحادثة: العائد من الدفع كان يُوجَّه إلى /subscription/success و/subscription/canceled، والتطبيق لا يخدم
 * أي مسار غير الجذر ولا يوجّه بالمسارات؛ يقرأ window.location.search في الجذر (invoice أو status=paid أو id).
 * وكان callback_url يشير إلى مسار الإشعار نفسه، وميسر يرسل إليه POST بكائن الفاتورة بلا secret_token،
 * فيرفضه المعالج بوصفه «توقيعاً غير صالح» ويملأ السجل برفض كاذب.
 *
 * يثبت هنا بالقيمتين المستعملتين في الإنتاج (APP_BASE_URL = https://tanfs.net، SERVER_BASE_URL = https://api.tanfs.net):
 *   U1 success_url = https://tanfs.net/?invoice=<معرّف فاتورتنا>  — الجذر، والمعامل الذي يقرؤه التطبيق
 *   U2 back_url    = https://tanfs.net/                             — الجذر بلا معاملات (لا تعامل خاص بالإلغاء في التطبيق)
 *   U3 لا callback_url في الطلب، ولا أي إشارة إلى مسار الإشعار أو إلى SERVER_BASE_URL
 *   U4 قراءة success_url كما يقرؤه التطبيق: المسار "/" وinvoice = معرّف الفاتورة
 *   U5 شرطة مائلة زائدة في APP_BASE_URL لا تنتج "//"
 *   U6 الإشعار لم يُمسّ: كائن فاتورة بلا secret_token (ما كان ميسر يرسله إلى callback_url) ما زال يُرفض 401 بلا أثر
 *   U7 التفعيل لم يُمسّ: الفاتورة بعد الإنشاء pending ولها provider_invoice_id ورابط دفع، بلا اشتراك ولا دفعة
 *
 * المزوّد مزيّف بالكامل (لا طلب واحد إلى api.moyasar.com).
 */
import { requireDedicatedDatabase } from "./test-support/guard.mjs"; // يجب أن يبقى أول استيراد
import express from "express";
import cookieParser from "cookie-parser";
import crypto from "crypto";
import { query, pool } from "./db/pool.js";
requireDedicatedDatabase(import.meta.url);

/* قيم الإنتاج — قبل استيراد routes.js لأن APP_BASE_URL يُقرأ عند التحميل. */
process.env.APP_BASE_URL = "https://tanfs.net";
process.env.SERVER_BASE_URL = "https://api.tanfs.net";

const R = []; const ok = (l, c, x = "") => R.push([l, !!c, x]);

/* ---------- مزوّد مزيّف يلتقط جسم إنشاء الفاتورة ---------- */
const sent = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opts = {}) => {
  const href = String(url);
  if (!href.startsWith("https://api.moyasar.com")) return realFetch(url, opts);
  const u = new URL(href);
  if (u.pathname === "/v1/invoices" && opts.method === "POST") {
    const body = JSON.parse(opts.body);
    sent.push(body);
    const id = `mo_inv_${sent.length}`;
    return new Response(JSON.stringify({ id, amount: body.amount, currency: body.currency, url: `https://checkout.test/${id}` }), { status: 201, headers: { "Content-Type": "application/json" } });
  }
  throw new Error(`unexpected provider call ${opts.method || "GET"} ${href}`);
};

const { paymentsRouter } = await import("./payments/routes.js");
const { issueAccessToken } = await import("./auth/tokens.js");
const app = express();
app.set("trust proxy", 1); app.use(express.json()); app.use(cookieParser());
app.use("/api/payments", paymentsRouter);
const server = app.listen(0); const B = `http://127.0.0.1:${server.address().port}`;

const realLog = console.log, realErr = console.error, realWarn = console.warn; const noise = [];
console.log = (...a) => noise.push(a.join(" ")); console.error = (...a) => noise.push(a.join(" ")); console.warn = (...a) => noise.push(a.join(" "));

async function req(m, p, b, t) {
  const h = { "Content-Type": "application/json" };
  if (t) h.Authorization = `Bearer ${t}`;
  const r = await realFetch(B + p, { method: m, headers: h, body: b ? JSON.stringify(b) : undefined });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}
let U = 0;
async function mkUser() {
  const { rows } = await query(`INSERT INTO users (name, email, password_hash, confirmed_adult, email_verified_at)
                                VALUES ($1, $2, 'x', true, now()) RETURNING id`, [`عودة ${++U}`, `ret-${U}-${crypto.randomBytes(3).toString("hex")}@kanaf.test`]);
  return { id: rows[0].id, token: issueAccessToken({ id: rows[0].id }) };
}

try {
  const u = await mkUser();
  const r = await req("POST", "/api/payments/create-invoice", { planId: "monthly" }, u.token);
  if (r.status !== 201) throw new Error(`create-invoice ${r.status} ${JSON.stringify(r.body)}`);
  const invoiceId = r.body.invoiceId;
  const body = sent.at(-1) || {};
  const urls = { callback_url: body.callback_url, success_url: body.success_url, back_url: body.back_url };
  console.log = realLog; console.log(`  sent to provider: ${JSON.stringify(urls)}  (invoice ${invoiceId})`); console.log = (...a) => noise.push(a.join(" "));

  ok("U1 success_url = https://tanfs.net/?invoice=<our invoice id> (the app root, with the parameter the app reads)",
    body.success_url === `https://tanfs.net/?invoice=${invoiceId}`, String(body.success_url));
  ok("U2 back_url = https://tanfs.net/ (the app root, no parameters)", body.back_url === "https://tanfs.net/", String(body.back_url));
  const raw = JSON.stringify(body);
  ok("U3 no callback_url sent; nothing in the request points at the webhook path or at SERVER_BASE_URL",
    !("callback_url" in body) && !/webhook/i.test(raw) && !raw.includes("api.tanfs.net"), raw);
  const s = new URL(body.success_url || "http://x/");
  const q = new URLSearchParams(s.search);
  /* نفس شرط التطبيق: q.get("status") === "paid" || q.get("invoice") || q.get("id") (tanfs-app src/wellness-companion.jsx) */
  const appSees = q.get("status") === "paid" || q.get("invoice") || q.get("id");
  ok("U4 read as the app reads it: origin https://tanfs.net, path \"/\", invoice = our id, the app's return condition is true",
    s.origin === "https://tanfs.net" && s.pathname === "/" && q.get("invoice") === invoiceId && Boolean(appSees), `${s.origin} ${s.pathname} ${s.search}`);

  /* U5: نسخة ثانية من الوحدة بقيمة فيها شرطة مائلة زائدة. */
  process.env.APP_BASE_URL = "https://tanfs.net/";
  const { paymentsRouter: pr2 } = await import("./payments/routes.js?trailing-slash");
  const app2 = express(); app2.use(express.json()); app2.use("/api/payments", pr2);
  const srv2 = app2.listen(0);
  const u2 = await mkUser();
  const r2 = await realFetch(`http://127.0.0.1:${srv2.address().port}/api/payments/create-invoice`, {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${u2.token}` }, body: JSON.stringify({ planId: "monthly" }) });
  const j2 = await r2.json().catch(() => ({}));
  srv2.close();
  const b2 = sent.at(-1) || {};
  ok("U5 APP_BASE_URL with a trailing slash still gives https://tanfs.net/?invoice=… and https://tanfs.net/ (no \"//\")",
    r2.status === 201 && b2.success_url === `https://tanfs.net/?invoice=${j2.invoiceId}` && b2.back_url === "https://tanfs.net/", `${r2.status} ${b2.success_url} ${b2.back_url}`);

  /* U6: ما كان ميسر يرسله إلى callback_url — كائن الفاتورة، بلا secret_token. المعالج لم يتغيّر فيرفضه كما كان. */
  const { handleMoyasarWebhook } = await import("./payments/webhook.js");
  const app3 = express(); app3.use(express.json()); app3.post("/api/payments/webhook", handleMoyasarWebhook);
  const srv3 = app3.listen(0);
  const { rows: [before] } = await query(`SELECT count(*)::int n FROM webhook_events`);
  const r3 = await realFetch(`http://127.0.0.1:${srv3.address().port}/api/payments/webhook`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id: "mo_inv_1", status: "paid", amount: 2900, currency: "SAR", url: "https://checkout.test/mo_inv_1", metadata: { kanaf_invoice_id: invoiceId } }) });
  const { rows: [after] } = await query(`SELECT count(*)::int n FROM webhook_events`);
  srv3.close();
  const warned = noise.filter((l) => l.includes("[webhook] رُفض حدث بتوقيع غير صالح أو مفقود")).length;
  ok("U6 webhook unchanged: an invoice object without secret_token (what callback_url received) is still refused 401, nothing written, the rejection line is logged",
    r3.status === 401 && after.n === before.n && warned === 1, `${r3.status} events ${before.n}→${after.n} warned=${warned}`);

  /* U7: الإنشاء لم يفعّل شيئاً. */
  const { rows: [inv] } = await query(`SELECT status, provider_invoice_id, checkout_url FROM invoices WHERE id = $1`, [invoiceId]);
  const { rows: [subs] } = await query(`SELECT count(*)::int n FROM subscriptions WHERE user_id = $1`, [u.id]);
  const { rows: [pays] } = await query(`SELECT count(*)::int n FROM payments WHERE invoice_id = $1`, [invoiceId]);
  ok("U7 activation untouched: after create-invoice the invoice is pending with provider id and checkout link; no subscription, no payment",
    inv.status === "pending" && inv.provider_invoice_id === "mo_inv_1" && inv.checkout_url === "https://checkout.test/mo_inv_1" && subs.n === 0 && pays.n === 0, JSON.stringify({ inv, subs, pays }));
} catch (e) { R.push(["!! stopped: " + String(e?.stack || e).slice(0, 300), false]); }

console.log = realLog; console.error = realErr; console.warn = realWarn;
let pass = 0, fail = 0;
for (const [l, c, x] of R) { if (c) { pass++; console.log(`  ✔  ${l}`); } else { fail++; console.log(`  ✘  ${l}${x ? `  (${x})` : ""}`); } }
console.log(`\n  ${pass} ناجح، ${fail} فاشل`);
if (fail) console.log(noise.slice(-15).join("\n"));
server.close(); await pool.end();
process.exit(fail ? 1 : 0);

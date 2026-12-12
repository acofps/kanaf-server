/**
 * KANAF-ORD-0048 §3 M1 — الاسترداد الكامل يلغي الوصول الذي موّلته تلك الدفعة وحدها.
 *
 * قبل: recordRefund كان يلغي **كل** اشتراكات المستخدم السارية عند أي استرداد كامل،
 * فاسترداد دفعة قديمة (استُهلكت مدتها) يسحب مدة دفعها المستخدم بدفعة أحدث سارية.
 * بعد: يُلغى الاشتراك المربوط بالدفعة (payments.subscription_id) إلا إذا موّلته دفعة
 * أحدث ما زالت مدفوعة وغير مستردة كاملاً. الجزئي لا يلغي شيئاً (كما كان).
 *
 * F1 دفعة واحدة ← استرداد كامل يلغي.
 * F2 دفعتان، استرداد الأقدم ← يبقى الاشتراك الذي موّلته الأحدث.
 * F3 استرداد الأحدث ← يُلغى الوصول.
 * F4 جزئي ← لا إلغاء ولا تغيير حالة فاتورة.
 * F5 استرداد الكل ← لا وصول.
 * F6 إشعار دائن في كل حالة استرداد.
 * (W) المسار نفسه عبر حدث المزوّد (webhook) لا عبر اللوحة — F2 مكرراً.
 * (L) دفعة قديمة بلا subscription_id ← يُرجع إلى اشتراك المستخدم بالفحص نفسه.
 * المزوّد مزيّف بالكامل؛ لا طلب إلى api.moyasar.com. بريد الاختبار @kanaf.test وهمي.
 */
import { requireDedicatedDatabase } from "./test-support/guard.mjs"; // KANAF-ORD-0001 U09-2: يجب أن يبقى أول استيراد
import express from "express";
import cookieParser from "cookie-parser";
import crypto from "crypto";
import jwt from "jsonwebtoken";
import { query, pool } from "./db/pool.js";

const R = []; const ok = (l, c, x = "") => R.push([l, !!c, x]);

const prov = { payments: new Map(), n: 0 };
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opts = {}) => {
  const href = String(url);
  if (!href.startsWith("https://api.moyasar.com")) return realFetch(url, opts);
  const path = href.replace("https://api.moyasar.com/v1", "");
  const body = opts.body ? JSON.parse(opts.body) : {};
  const json = (s, p) => new Response(JSON.stringify(p), { status: s, headers: { "Content-Type": "application/json" } });
  if (path === "/invoices") return json(201, { id: `mo_inv_${++prov.n}`, amount: body.amount, url: "https://checkout.test/x" });
  const m = /^\/payments\/([^/]+)(\/refund)?$/.exec(path);
  if (m) {
    const p = prov.payments.get(m[1]);
    if (!p) return json(404, { message: "nf" });
    if (!m[2]) return json(200, { ...p });
    const amt = body.amount ?? p.amount - p.refunded;
    p.refunded += amt;
    p.status = p.refunded >= p.amount ? "refunded" : "paid";
    return json(200, { id: `rf_${crypto.randomBytes(3).toString("hex")}`, ...p });
  }
  return json(404, { message: "unmocked" });
};

const { paymentsRouter } = await import("./payments/routes.js");
const { adminRouter } = await import("./admin/routes.js");
const { getUserSubscription } = await import("./billing/subscription.js");
const { issueAccessToken } = await import("./auth/tokens.js");
const app = express();
app.set("trust proxy", 1); app.use(express.json()); app.use(cookieParser());
app.use("/api/payments", paymentsRouter); app.use("/admin", adminRouter);
const server = app.listen(0); const B = `http://127.0.0.1:${server.address().port}`;
const realLog = console.log, realErr = console.error, realWarn = console.warn; const noise = [];
console.log = (...a) => noise.push(a.join(" ")); console.error = (...a) => noise.push(a.join(" ")); console.warn = (...a) => noise.push(a.join(" "));

const ADMIN_ID = crypto.randomUUID();
const cookie = () => `kanaf_admin_access=${jwt.sign({ sub: ADMIN_ID, role: "owner", type: "access" }, process.env.ADMIN_JWT_SECRET, { expiresIn: "15m" })}`;
async function req(m, p, b, h = {}) {
  const r = await realFetch(B + p, { method: m, headers: { "Content-Type": "application/json", ...(p.startsWith("/admin") ? { Cookie: cookie() } : {}), ...h }, body: b ? JSON.stringify(b) : undefined });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}
const hook = (type, data) => req("POST", "/api/payments/webhook", { id: `evt_${crypto.randomUUID()}`, type, secret_token: process.env.PAYMENT_WEBHOOK_SECRET, data });

let N = 0;
async function newUser() {
  const { rows: [u] } = await query(`INSERT INTO users (name,email,password_hash,confirmed_adult,email_verified_at) VALUES ($1,$2,'x',true,now()) RETURNING id`, [`f${++N}`, `f${N}-${crypto.randomBytes(2).toString("hex")}@kanaf.test`]);
  return u.id;
}
/* دفعة مقبولة 29.00 عبر المسار الحقيقي: create-invoice ثم حدث «مدفوع» مطابق */
async function pay(userId) {
  const t = issueAccessToken({ id: userId });
  const r = await realFetch(B + "/api/payments/create-invoice", { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${t}` }, body: JSON.stringify({ planId: "monthly" }) }).then((x) => x.json());
  const { rows: [inv] } = await query(`SELECT id, provider_invoice_id FROM invoices WHERE id = $1`, [r.invoiceId]);
  const pid = `mo_pay_f${N}_${crypto.randomBytes(3).toString("hex")}`;
  const data = { id: pid, status: "paid", amount: 2900, currency: "SAR", refunded: 0, invoice_id: inv.provider_invoice_id, source: { type: "creditcard", company: "mada", number: "XXXX4444" }, metadata: { kanaf_invoice_id: inv.id } };
  prov.payments.set(pid, { ...data });
  const w = await hook("payment_paid", data);
  const { rows: [p] } = await query(`SELECT id, subscription_id, invoice_id FROM payments WHERE provider_payment_id = $1`, [pid]);
  await new Promise((r) => setTimeout(r, 15)); // captured_at للدفعة التالية أحدث يقيناً
  return { pid, payId: p?.id, subId: p?.subscription_id, invoiceId: inv.id, data, hook: w };
}
const adminRefund = (p, amountSar) => req("POST", `/admin/billing/payments/${p.payId}/refund`, { ...(amountSar ? { amountSar } : {}), reason: "اختبار نطاق الاسترداد" });
const access = async (uid) => { const s = await getUserSubscription(uid); return { entitled: !!s?.entitled, status: s?.stored_status || null, id: s?.id || null }; };
const subRow = async (id) => (await query(`SELECT status, canceled_at FROM subscriptions WHERE id = $1`, [id])).rows[0];
const invStatus = async (id) => (await query(`SELECT status FROM invoices WHERE id = $1`, [id])).rows[0]?.status;
const payStatus = async (p) => (await query(`SELECT status, refunded_amount::float AS r FROM payments WHERE id = $1`, [p.payId])).rows[0];
const creditNotes = async (p) => (await query(`SELECT r.kind, r.credit_note_id FROM refunds r WHERE r.payment_id = $1 AND r.status = 'succeeded' ORDER BY r.created_at`, [p.payId])).rows;
const J = (x) => JSON.stringify(x);

try {
  requireDedicatedDatabase(import.meta.url);
  await query(`INSERT INTO subscription_plans (plan_key,name,price_sar,duration_days,display_order) VALUES ('monthly','الباقة الشهرية',29.00,30,1) ON CONFLICT (plan_key) DO NOTHING`);
  await query(`INSERT INTO billing_settings (singleton) VALUES (true) ON CONFLICT (singleton) DO NOTHING`);
  await query(`INSERT INTO tax_settings (singleton,legal_name,vat_number) VALUES (true,'مؤسسة تنفس بحرية','300000000000003') ON CONFLICT (singleton) DO UPDATE SET legal_name=EXCLUDED.legal_name`);
  await query(`INSERT INTO admin_users (id,name,email,password_hash,role) VALUES ($1,'م','o75@k.test','x','owner')`, [ADMIN_ID]);
  const allRefunded = [];

  /* ===== F1 ===== */
  let u = await newUser();
  const a1 = await pay(u);
  ok("F0 setup: a paid payment linked to a subscription; user entitled", a1.subId && (await access(u)).entitled, J({ hook: a1.hook.body, subId: a1.subId }));
  let r = await adminRefund(a1);
  let acc = await access(u);
  ok("F1 single payment → full refund cancels: subscription canceled, no access, invoice refunded",
    r.status === 200 && !acc.entitled && (await subRow(a1.subId)).status === "canceled" && (await invStatus(a1.invoiceId)) === "refunded",
    J({ status: r.status, kind: r.body.kind, acc, inv: await invStatus(a1.invoiceId) }));
  allRefunded.push(a1);

  /* ===== F2 / F3 ===== */
  u = await newUser();
  const b1 = await pay(u); const b2 = await pay(u);
  const { rows: [st] } = await query(`SELECT last_payment_id FROM subscription_state WHERE subscription_id = $1`, [b2.subId]);
  ok("F0 setup: two payments (renewal) fund the SAME subscription row; the newer is last_payment_id",
    b1.subId && b1.subId === b2.subId && st?.last_payment_id === b2.payId, J({ b1: b1.subId, b2: b2.subId, last: st?.last_payment_id }));
  const endBefore = (await query(`SELECT current_period_end FROM subscriptions WHERE id = $1`, [b1.subId])).rows[0].current_period_end;
  r = await adminRefund(b1);
  acc = await access(u);
  ok("F2 two payments, refund the OLDER in full → the subscription funded by the newer stays (entitled, active, period unchanged)",
    r.status === 200 && r.body.kind === "full" && acc.entitled && acc.status === "active" && acc.id === b2.subId &&
      +(await query(`SELECT current_period_end FROM subscriptions WHERE id = $1`, [b1.subId])).rows[0].current_period_end === +endBefore,
    J({ status: r.status, kind: r.body.kind, acc }));
  ok("F2b the older payment and ITS invoice are refunded; the newer invoice is untouched",
    (await payStatus(b1)).status === "refunded" && (await invStatus(b1.invoiceId)) === "refunded" && (await invStatus(b2.invoiceId)) === "paid" && (await payStatus(b2)).status === "paid",
    J({ p1: await payStatus(b1), i1: await invStatus(b1.invoiceId), p2: await payStatus(b2), i2: await invStatus(b2.invoiceId) }));
  r = await adminRefund(b2);
  acc = await access(u);
  ok("F3 refund the NEWER (funds the current period) in full → access canceled immediately",
    r.status === 200 && r.body.kind === "full" && !acc.entitled && (await subRow(b2.subId)).status === "canceled" && (await subRow(b2.subId)).canceled_at,
    J({ status: r.status, kind: r.body.kind, acc }));
  allRefunded.push(b1, b2);

  /* ===== F4 ===== */
  u = await newUser();
  const c1 = await pay(u);
  r = await adminRefund(c1, 10);
  acc = await access(u);
  ok("F4 partial refund (10.00 of 29.00) → no cancel, invoice status unchanged (paid), payment partially_refunded",
    r.status === 200 && r.body.kind === "partial" && acc.entitled && acc.status === "active" && (await invStatus(c1.invoiceId)) === "paid" && (await payStatus(c1)).status === "partially_refunded",
    J({ status: r.status, kind: r.body.kind, acc, inv: await invStatus(c1.invoiceId), pay: await payStatus(c1) }));
  allRefunded.push(c1);

  /* ===== F4b: جزئي على الأحدث لا يجعل استرداد الأقدم الكامل يلغي ===== */
  u = await newUser();
  const e1 = await pay(u); const e2 = await pay(u);
  await adminRefund(e2, 5);
  r = await adminRefund(e1);
  acc = await access(u);
  ok("F4b newer partially refunded (still funds) + older fully refunded → access stays",
    r.body.kind === "full" && acc.entitled && (await payStatus(e2)).status === "partially_refunded", J({ kind: r.body.kind, acc }));
  allRefunded.push(e1, e2);

  /* ===== F5 ===== */
  u = await newUser();
  const d1 = await pay(u); const d2 = await pay(u);
  await adminRefund(d2); await adminRefund(d1);
  acc = await access(u);
  const u2 = await newUser();
  const g1 = await pay(u2); const g2 = await pay(u2);
  await adminRefund(g1); await adminRefund(g2);
  const acc2 = await access(u2);
  ok("F5 refund all (newer→older and older→newer) → no access either way",
    !acc.entitled && acc.status === "canceled" && !acc2.entitled && acc2.status === "canceled",
    J({ newerFirst: acc, olderFirst: acc2 }));
  allRefunded.push(d1, d2, g1, g2);

  /* ===== W: مسار حدث المزوّد ===== */
  u = await newUser();
  const w1 = await pay(u); const w2 = await pay(u);
  let wr = await hook("payment_refunded", { ...w1.data, status: "refunded", refunded: 2900 });
  acc = await access(u);
  ok("W1 webhook path: refund event for the OLDER → subscription funded by the newer stays",
    /refunded_full/.test(wr.body.outcome) && acc.entitled, J({ hook: wr.body, acc }));
  wr = await hook("payment_refunded", { ...w2.data, status: "refunded", refunded: 2900 });
  acc = await access(u);
  ok("W2 webhook path: refund event for the NEWER → canceled", /refunded_full/.test(wr.body.outcome) && !acc.entitled, J({ hook: wr.body, acc }));
  allRefunded.push(w1, w2);

  /* ===== L: دفعة قديمة بلا ربط ===== */
  u = await newUser();
  const l1 = await pay(u); const l2 = await pay(u);
  await query(`UPDATE payments SET subscription_id = NULL WHERE id = ANY($1)`, [[l1.payId, l2.payId]]);
  await adminRefund(l1);
  const accL1 = await access(u);
  await adminRefund(l2);
  const accL2 = await access(u);
  ok("L legacy (subscription_id NULL): refund older → stays; refund newer → canceled", accL1.entitled && !accL2.entitled, J({ accL1, accL2 }));
  allRefunded.push(l1, l2);

  /* ===== عزل: مستخدم آخر لا يتأثر ===== */
  const bystander = await newUser(); await pay(bystander);
  ok("I another user's subscription is never touched by these refunds", (await access(bystander)).entitled);

  /* ===== F6 ===== */
  const missing = [];
  for (const p of allRefunded) {
    const cn = await creditNotes(p);
    if (!cn.length || cn.some((x) => !x.credit_note_id)) missing.push({ pay: p.pid, cn });
  }
  ok(`F6 a credit note is issued for every refund (full and partial; ${allRefunded.length} payments)`, missing.length === 0, J(missing));
} catch (e) {
  ok("unexpected exception", false, e.stack);
} finally {
  console.log = realLog; console.error = realErr; console.warn = realWarn;
  server.close(); await pool.end();
  let f = 0;
  for (const [l, c, x] of R) { console.log(`${c ? "PASS" : "FAIL"}  ${l}${c ? "" : "  — " + x}`); if (!c) f++; }
  console.log(`\n${R.length - f} passed, ${f} failed`);
  if (f) { console.log(noise.slice(-15).join("\n")); process.exitCode = 1; }
}

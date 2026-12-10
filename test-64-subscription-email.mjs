import { requireDedicatedDatabase } from "./test-support/guard.mjs"; // يجب أن يبقى أول استيراد
/**
 * KANAF-ORD-0035/6 — بريد تأكيد الاشتراك مع الفاتورة، عبر المسار الحقيقي:
 * webhook ← settlePaymentEvent ← تثبيت المال ← إصدار الفاتورة ← sendSystemEmail ← nodemailer ← SMTP محلي.
 *
 *   T1 القالب في السجلّ بنمطه: الجمهور، والقنوات المسموحة والإلزامية، والمواضع، والعيّنة، والتحقق
 *   E1 اشتراك جديد ← رسالة واحدة إلى صاحب الحساب، فيها الباقة والمبلغ والبداية والنهاية ورقم الفاتورة
 *   E2 الفاتورة مرفقة PDF، باسم رقمها، وبايتاتها هي pdf_data نفسها (والحجم مُقاس)
 *   E3 رسالة خدمة: لا رابط إلغاء اشتراك في النص ولا في HTML
 *   E4 الحدث نفسه يصل مرة ثانية ← payment_already_recorded ولا رسالة ثانية
 *   E5 نداءان متزامنان للدفعة نفسها ← رسالة واحدة وصفّ حجز واحد (مرساة الدفعة)
 *   E6 تجديد (renewal_activated) ← لا رسالة تأكيد
 *   E7 فشل البريد (550) ← التفعيل والفاتورة والردّ 200 سليمة، والسجلّ failed، ولا استثناء
 *   E8 جدول الحجز غير موجود (الترحيل لم يُطبَّق) ← لا إرسال، والتفعيل سليم
 *   E9 فاتورة بلا ملف ← لا مرفق، والنص يحيل إلى التطبيق (لا يعد بمرفق غائب)
 *   E10 سجلّ رسائل النظام: subscription_confirmed · email · sent، بلا نص
 *   E11 مستخدم محذوف لا يُراسَل
 *   E12 مسار التجديد التلقائي ورسالته renewal_succeeded لم يُمسّا (الاستيراد والسجل)
 *
 * المزوّد مزيّف بالكامل (لا طلب إلى api.moyasar.com). الرسالة الخام وHTML ونصّها تُحفظ دليلاً في
 * test-support/.local/e2e-ord35-subemail/ (مستثنى من git).
 */
requireDedicatedDatabase(import.meta.url);
import express from "express";
import cookieParser from "cookie-parser";
import crypto from "crypto";
import fs from "node:fs";
import path from "node:path";
import { query, pool } from "./db/pool.js";
import { startSmtpSink, mimeParts } from "./test-support/smtp-sink.mjs";

const R = []; const ok = (l, c, x = "") => R.push([l, !!c, x]);
const sink = await startSmtpSink();
delete process.env.KANAF_PAYMENT_PROVIDER_VERIFY;

/* ---------- مزوّد مزيّف ---------- */
let N = 0;
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opts = {}) => {
  const href = String(url);
  if (!href.startsWith("https://api.moyasar.com")) return realFetch(url, opts);
  const u = new URL(href);
  if (u.pathname === "/v1/invoices" && opts.method === "POST") {
    const body = JSON.parse(opts.body); const id = `mo_inv_${++N}`;
    return new Response(JSON.stringify({ id, amount: body.amount, currency: body.currency, url: `https://checkout.test/${id}` }), { status: 201, headers: { "Content-Type": "application/json" } });
  }
  throw new Error(`unexpected provider call ${opts.method || "GET"} ${href}`);
};

const { paymentsRouter } = await import("./payments/routes.js");
const { issueAccessToken } = await import("./auth/tokens.js");
const { MESSAGES, validateMessageText } = await import("./notifications/messages.js");
const conf = await import("./notifications/subscription-confirmation.js");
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
  const email = `sub-${++U}-${crypto.randomBytes(3).toString("hex")}@kanaf.test`;
  const { rows } = await query(`INSERT INTO users (name, email, password_hash, confirmed_adult, email_verified_at)
                                VALUES ($1, $2, 'x', true, now()) RETURNING id`, [`سارة ${U}`, email]);
  return { id: rows[0].id, email, token: issueAccessToken({ id: rows[0].id }) };
}
async function newInvoice(user, plan = "monthly") {
  const u = user || await mkUser();
  const r = await req("POST", "/api/payments/create-invoice", { planId: plan }, u.token);
  if (r.status !== 201) throw new Error(`create-invoice ${r.status} ${JSON.stringify(r.body)}`);
  const { rows } = await query(`SELECT provider_invoice_id FROM invoices WHERE id = $1`, [r.body.invoiceId]);
  return { id: r.body.invoiceId, prov: rows[0].provider_invoice_id, user: u };
}
let P = 0;
const pay = (inv, amount = 2900) => ({ id: `mo_pay_${++P}`, status: "paid", amount, currency: "SAR", invoice_id: inv.prov,
  source: { type: "creditcard", company: "mada", number: "XXXX4444" }, metadata: { kanaf_invoice_id: inv.id } });
const hook = (type, data) => req("POST", "/api/payments/webhook", { id: `evt_${crypto.randomUUID()}`, type, secret_token: process.env.PAYMENT_WEBHOOK_SECRET, data });
const mailsTo = (email) => sink.inbox.filter((m) => m.to.some((t) => t.toLowerCase().includes(email.toLowerCase())));
const settle = async () => { await conf.confirmationsSettled(); await new Promise((r) => setTimeout(r, 50)); };
const riyadh = (d) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Riyadh", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(d));
function pdfPart(raw) {
  const m = /Content-Type: application\/pdf[^]*?\r\n\r\n([A-Za-z0-9+/=\r\n]+?)\r\n--/i.exec(raw);
  const head = /(Content-Type: application\/pdf[^]*?)\r\n\r\n/i.exec(raw)?.[1] || "";
  return m ? { head, bytes: Buffer.from(m[1].replace(/\s+/g, ""), "base64") } : null;
}
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");

try {
  await query(`INSERT INTO subscription_plans (plan_key,name,price_sar,duration_days,display_order)
               VALUES ('monthly','الباقة الشهرية',29.00,30,1), ('yearly','الباقة السنوية',290.00,365,2) ON CONFLICT (plan_key) DO NOTHING`);
  await query(`INSERT INTO billing_settings (singleton) VALUES (true) ON CONFLICT (singleton) DO NOTHING`);
  await query(`INSERT INTO tax_settings (singleton,legal_name,vat_number) VALUES (true,'مؤسسة تنفس بحرية','300000000000003')
               ON CONFLICT (singleton) DO UPDATE SET legal_name=EXCLUDED.legal_name`);

  /* T1 — القالب */
  const d = MESSAGES.subscription_confirmed;
  ok("T1 template registered in the existing pattern (member · email required · vars · sample · valid)",
    d && d.audience === "member" && d.required.includes("email") && d.allowed.includes("email") && d.defaults.join() === "email"
      && ["name", "plan", "amount", "start_date", "end_date", "invoice_number"].every((v) => d.vars.includes(v) && d.body.includes(`{{${v}}}`))
      && d.must.includes("invoice_number") && Object.keys(d.sample).length === d.vars.length
      && validateMessageText("subscription_confirmed", d.subject, d.body) === null,
    JSON.stringify({ allowed: d?.allowed, required: d?.required, defaults: d?.defaults, vars: d?.vars }));

  /* E1–E3 — اشتراك جديد */
  const a = await newInvoice();
  const pa = pay(a);
  const w1 = await hook("payment_paid", pa);
  await settle();
  const { rows: [ia] } = await query(`SELECT i.zatca_invoice_number, i.pdf_data, s.current_period_end, ss.current_period_start
      FROM invoices i JOIN subscriptions s ON s.user_id = i.user_id LEFT JOIN subscription_state ss ON ss.subscription_id = s.id WHERE i.id = $1`, [a.id]);
  const ma = mailsTo(a.user.email);
  const partsA = ma[0] ? mimeParts(ma[0].data) : [];
  const textA = partsA.find((p) => p.type === "text/plain")?.text || "";
  const htmlA = partsA.find((p) => p.type === "text/html")?.text || "";
  const subjA = /^Subject: (.*)$/mi.exec(ma[0]?.data || "")?.[1] || "";
  const want = { plan: "الباقة الشهرية", amount: "29.00 ر.س", start: riyadh(ia.current_period_start), end: riyadh(ia.current_period_end), inv: ia.zatca_invoice_number };
  ok("E1 new subscription → exactly one e-mail to the account holder with plan, amount, start, end and invoice number",
    w1.status === 200 && ma.length === 1 && Boolean(want.inv)
      && [want.plan, want.amount, `يبدأ في: ${want.start}`, `وينتهي في: ${want.end}`, `رقم الفاتورة: ${want.inv}`].every((s) => textA.includes(s))
      && htmlA.includes(want.inv),
    `mails=${ma.length} want=${JSON.stringify(want)} subject=${subjA.slice(0, 60)}`);
  const pdfA = ma[0] ? pdfPart(ma[0].data) : null;
  ok("E2 tax invoice attached as PDF named after its number; bytes identical to invoices.pdf_data",
    pdfA && pdfA.head.includes(`${want.inv}.pdf`) && pdfA.bytes.subarray(0, 5).toString() === "%PDF-" && sha(pdfA.bytes) === sha(ia.pdf_data)
      && textA.includes("مرفقة بهذه الرسالة"),
    `attachment=${pdfA ? pdfA.bytes.length : 0} B (stored ${ia.pdf_data?.length} B), raw message ${ma[0]?.data.length} B`);
  realLog(`  attachment size: ${pdfA ? pdfA.bytes.length : 0} bytes (PDF) · whole message as sent: ${ma[0]?.data.length} bytes`);
  ok("E3 service message: no unsubscribe link in text or HTML",
    ma.length === 1 && !/إلغاء الاشتراك من هذه الرسائل|unsubscribe/i.test(textA + htmlA), "");
  if (ma[0]) {
    const ED = path.join(path.dirname(new URL(import.meta.url).pathname), "test-support/.local/e2e-ord35-subemail");
    fs.mkdirSync(ED, { recursive: true });
    fs.writeFileSync(path.join(ED, "subscription-confirmed.eml"), ma[0].data);
    fs.writeFileSync(path.join(ED, "subscription-confirmed.html"), htmlA.replace(/cid:tanaffus-logo/g, "logo.png"));
    fs.writeFileSync(path.join(ED, "subscription-confirmed.txt"), `${textA}`);
    if (pdfA) fs.writeFileSync(path.join(ED, `${want.inv}.pdf`), pdfA.bytes);
  }

  /* E4 — الحدث نفسه مرة ثانية */
  const w2 = await hook("payment_paid", pa);
  await settle();
  const { rows: [ev2] } = await query(`SELECT outcome FROM webhook_events WHERE object_id = $1 ORDER BY received_at DESC LIMIT 1`, [pa.id]);
  ok("E4 same payment event delivered again → payment_already_recorded, still one e-mail",
    w2.status === 200 && /payment_already_recorded/.test(JSON.stringify(ev2?.outcome)) && mailsTo(a.user.email).length === 1,
    `http ${w2.status} outcome=${JSON.stringify(ev2?.outcome)} mails=${mailsTo(a.user.email).length}`);

  /* E5 — نداءان متزامنان للدفعة نفسها، بعد مسح حجزها (أسوأ حالة) */
  const { rows: [payA] } = await query(`SELECT id FROM payments WHERE provider_payment_id = $1`, [pa.id]);
  const { rows: [subA] } = await query(`SELECT id FROM subscriptions WHERE user_id = $1`, [a.user.id]);
  await query(`DELETE FROM subscription_confirmation_sends WHERE payment_id = $1`, [payA.id]);
  const before5 = mailsTo(a.user.email).length;
  const fake = { outcome: "subscription_activated", paymentId: payA.id, subscriptionId: subA.id };
  const [r1, r2, r3] = await Promise.all([conf.sendSubscriptionConfirmation(fake), conf.sendSubscriptionConfirmation(fake), conf.sendSubscriptionConfirmation(fake)]);
  await settle();
  const { rows: claims } = await query(`SELECT status FROM subscription_confirmation_sends WHERE payment_id = $1`, [payA.id]);
  const reasons = [r1, r2, r3].map((r) => r.reason || (r.sent ? "sent" : "?"));
  ok("E5 three concurrent sends for one payment → one e-mail, one claim row (anchor = payment)",
    mailsTo(a.user.email).length - before5 === 1 && claims.length === 1 && reasons.filter((x) => x === "already_sent").length === 2,
    `new mails=${mailsTo(a.user.email).length - before5} claims=${claims.length} results=${reasons.join(",")}`);

  /* E6 — تجديد لاشتراك ساري */
  const a2 = await newInvoice(a.user);
  const w6 = await hook("payment_paid", pay(a2));
  await settle();
  const { rows: [ev6] } = await query(`SELECT outcome FROM webhook_events ORDER BY received_at DESC LIMIT 1`);
  ok("E6 renewal (renewal_activated) → no confirmation e-mail",
    w6.status === 200 && /renewal_activated/.test(JSON.stringify(ev6?.outcome)) && mailsTo(a.user.email).length === before5 + 1,
    `outcome=${JSON.stringify(ev6?.outcome)} mails=${mailsTo(a.user.email).length}`);

  /* E7 — فشل البريد */
  const b = await newInvoice();
  sink.ctl.reject = (line) => line.toLowerCase().includes(b.user.email.toLowerCase());
  const pb = pay(b);
  const w7 = await hook("payment_paid", pb);
  await settle();
  sink.ctl.reject = null;
  const { rows: [sb] } = await query(`SELECT i.status inv, i.zatca_invoice_number no, s.status sub FROM invoices i JOIN subscriptions s ON s.user_id = i.user_id WHERE i.id = $1`, [b.id]);
  const { rows: [evb] } = await query(`SELECT status, outcome FROM webhook_events WHERE object_id = $1`, [pb.id]);
  const { rows: [logb] } = await query(`SELECT status, error_code FROM system_message_log WHERE user_id = $1 AND kind = 'subscription_confirmed' ORDER BY created_at DESC LIMIT 1`, [b.user.id]);
  ok("E7 SMTP refuses the mail → webhook 200, invoice paid + numbered, subscription active, event processed; log says failed",
    w7.status === 200 && sb?.inv === "paid" && Boolean(sb?.no) && sb?.sub === "active" && evb?.status === "processed"
      && /subscription_activated/.test(JSON.stringify(evb?.outcome)) && logb?.status === "failed" && mailsTo(b.user.email).length === 0,
    `http ${w7.status} ${JSON.stringify(sb)} ev=${evb?.status} log=${JSON.stringify(logb)}`);

  /* E8 — الترحيل غير مطبَّق */
  await query(`ALTER TABLE subscription_confirmation_sends RENAME TO subscription_confirmation_sends_off`);
  let w8, c8, threw = null;
  try {
    c8 = await newInvoice();
    w8 = await hook("payment_paid", pay(c8));
    await settle();
  } catch (e) { threw = e; } finally {
    await query(`ALTER TABLE subscription_confirmation_sends_off RENAME TO subscription_confirmation_sends`);
  }
  const { rows: [s8] } = await query(`SELECT s.status FROM subscriptions s WHERE s.user_id = $1`, [c8.user.id]);
  ok("E8 claim table missing → no e-mail (silence over duplicates), activation untouched",
    !threw && w8.status === 200 && s8?.status === "active" && mailsTo(c8.user.email).length === 0,
    `http ${w8?.status} sub=${s8?.status} mails=${mailsTo(c8.user.email).length} ${threw ? threw.message : ""}`);

  /* E9 — فاتورة بلا ملف (إصدار المستند تعذّر) */
  const { rows: [pc8] } = await query(`SELECT p.id, p.invoice_id FROM payments p WHERE p.user_id = $1`, [c8.user.id]);
  const { rows: [sc8] } = await query(`SELECT id FROM subscriptions WHERE user_id = $1`, [c8.user.id]);
  await query(`UPDATE invoices SET pdf_data = NULL WHERE id = $1`, [pc8.invoice_id]);
  const r9 = await conf.sendSubscriptionConfirmation({ outcome: "subscription_activated", paymentId: pc8.id, subscriptionId: sc8.id });
  const m9 = mailsTo(c8.user.email);
  const t9 = m9[0] ? mimeParts(m9[0].data).find((p) => p.type === "text/plain")?.text || "" : "";
  ok("E9 invoice without a stored PDF → sent without attachment; text points to the app, not to a missing attachment",
    m9.length === 1 && !pdfPart(m9[0].data) && t9.includes("«حسابي» ← «الفواتير»") && !t9.includes("مرفقة") && r9.attached === false,
    `mails=${m9.length} attached=${r9.attached}`);

  /* E10 — سجلّ رسائل النظام */
  const { rows: logs } = await query(`SELECT kind, channel, status FROM system_message_log WHERE user_id = $1 AND kind = 'subscription_confirmed'`, [a.user.id]);
  const { rows: cols } = await query(`SELECT column_name FROM information_schema.columns WHERE table_name IN ('system_message_log','subscription_confirmation_sends')`);
  ok("E10 system log row subscription_confirmed · email · sent; neither table has a text/subject/email column",
    logs.some((l) => l.channel === "email" && l.status === "sent") && !cols.some((c) => /^(subject|body|text|email|to_address)$/.test(c.column_name)),
    JSON.stringify(logs));

  /* E11 — مستخدم محذوف */
  await query(`UPDATE users SET deleted_at = now() WHERE id = $1`, [a.user.id]);
  await query(`DELETE FROM subscription_confirmation_sends WHERE payment_id = $1`, [payA.id]);
  const before11 = mailsTo(a.user.email).length;
  const r11 = await conf.sendSubscriptionConfirmation(fake);
  ok("E11 deleted account is not e-mailed", r11.reason === "no_recipient" && mailsTo(a.user.email).length === before11, JSON.stringify(r11));

  /* E12 — renewal_succeeded لم يتغيّر، والنتيجة غير المؤهَّلة لا ترسل */
  const r12 = await conf.sendSubscriptionConfirmation({ outcome: "renewal_activated", paymentId: payA.id });
  ok("E12 renewal_succeeded template untouched; a renewal outcome is refused by the sender itself",
    MESSAGES.renewal_succeeded.must.join() === "invoice_number" && r12.reason === "not_a_new_subscription", JSON.stringify(r12));
} catch (e) {
  ok("UNEXPECTED", false, e.stack);
} finally {
  console.log = realLog; console.error = realErr; console.warn = realWarn;
  server.close(); sink.close(); await pool.end();
}

let fail = 0;
for (const [l, c, x] of R) { console.log(`${c ? "PASS" : "FAIL"}  ${l}${x ? `  (${x})` : ""}`); if (!c) fail++; }
console.log(`\n${R.length - fail}/${R.length} passed`);
process.exit(fail ? 1 : 0);

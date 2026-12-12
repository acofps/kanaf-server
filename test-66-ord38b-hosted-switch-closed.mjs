import { requireDedicatedDatabase } from "./test-support/guard.mjs"; // يجب أن يبقى أول استيراد
/**
 * KANAF-ORD-0038-ب — المفتاح مغلق (EMBEDDED_CHECKOUT = false في التطبيق): الدفع بصفحة ميسر المستضافة.
 * التطبيق والمفتاح مغلق يرسل ما كان main يرسله حرفاً: POST /api/payments/create-invoice { planId } بلا mode.
 * يقيس هنا، على قاعدة معزولة وبالمسارات الحقيقية (create-invoice، webhook بتوقيعه وتحقق المزوّد، التمريرة المجدولة):
 *   ح0  الخادم بلا PAYMENT_PUBLISHABLE_KEY إطلاقاً، وبإعداد الإنتاج (NODE_ENV=production وعناوين https).
 *   ح1  إنشاء الفاتورة ينجح ويعيد رابط صفحة ميسر — والطلب إلى ميسر بالمفتاح السري، ولا صفّ في invoice_checkouts.
 *   ح1ب للمقارنة: الطلب نفسه بـmode=embedded يُمنع (503) ولا يترك فاتورة — فالفحص يخصّ المضمَّن وحده.
 *   ح2  دفعة كاملة (Apple Pay) ← اشتراك نشط، فاتورة ضريبية برقمها، صفر بطاقات، صفر موافقات، لا سجلّ ورقة.
 *   ح3  «حسابي»: ما يعيده GET /api/billing/autorenew لهذا العضو.   ح4  التمريرة المجدولة لا تخصم شيئاً.
 *   ط   الشيء نفسه وAUTORENEW_ENABLED=1 (والمفتاح العلني غائب) — وحدث مستضاف يحمل رمز بطاقة (افتراضي).
 *   ق   بلا الهجرة 030 (invoice_checkouts محذوف): الدفع المستضاف يفعّل ويصدر الفاتورة، وما يقع للموافقة التلقائية.
 */
requireDedicatedDatabase(import.meta.url);
import { startSmtpSink } from "./test-support/smtp-sink.mjs";
import { confirmationsSettled } from "./notifications/subscription-confirmation.js";
const sink = await startSmtpSink();
delete process.env.PAYMENT_PUBLISHABLE_KEY;
delete process.env.AUTORENEW_ENABLED;
process.env.NODE_ENV = "production";
process.env.INTEGRATIONS_ENC_KEY = "b".repeat(64);
process.env.PAYMENT_SECRET_KEY = "sk_test_ord38b_local_only";
process.env.PAYMENT_WEBHOOK_SECRET = "ord38b-webhook-secret-local";
process.env.SERVER_BASE_URL = "https://api.tanfs.net";
process.env.APP_BASE_URL = "https://tanfs.net";
process.env.KANAF_PAYMENT_PROVIDER_VERIFY = "1";

/* ميسر — لا شبكة: يُجاب محلياً، ويُسجَّل كل طلب (المسار، ترويسة المصادقة، الجسم). */
const realFetch = globalThis.fetch;
const moyasar = { calls: [], invoices: new Map(), payments: new Map(), seq: 0 };
globalThis.fetch = async (url, init = {}) => {
  const href = String(url);
  if (href.startsWith("https://api.moyasar.com/")) {
    const body = init.body ? JSON.parse(init.body) : null;
    moyasar.calls.push({ method: init.method || "GET", path: href.replace("https://api.moyasar.com", ""), auth: (init.headers || {}).Authorization || (init.headers || {}).authorization || null, body });
    const json = (status, o) => new Response(JSON.stringify(o), { status, headers: { "Content-Type": "application/json" } });
    if (href === "https://api.moyasar.com/v1/invoices" && init.method === "POST") {
      const id = `mo_inv_${++moyasar.seq}`;
      const inv = { id, status: "initiated", amount: body.amount, currency: body.currency, url: `https://checkout.moyasar.com/invoices/${id}`, metadata: body.metadata };
      moyasar.invoices.set(id, inv);
      return json(201, inv);
    }
    const m = /^https:\/\/api\.moyasar\.com\/v1\/payments\/([^/]+)$/.exec(href);
    if (m && moyasar.payments.has(m[1])) return json(200, moyasar.payments.get(m[1]));
    return json(404, { message: "not found" });
  }
  return realFetch(url, init);
};

const express = (await import("express")).default;
const { query, pool } = await import("./db/pool.js");
const { issueAccessToken } = await import("./auth/tokens.js");
const { autorenewRouter } = await import("./billing/autorenew-routes.js");
const { paymentsRouter } = await import("./payments/routes.js");
const { paymentConfigProblems, embeddedConfigProblems } = await import("./payments/config-check.js");
const AR = await import("./billing/autorenew.js");
const { setRenewalProviderForTests } = await import("./billing/renewal-provider.js");
const out = console.log.bind(console);
const logged = []; // ما يطبعه الخادم (console.*) — يُقاس في ق
for (const k of ["error", "warn", "log"]) console[k] = (...a) => logged.push(`${k}: ${a.map(String).join(" ")}`);

const R = []; const ok = (l, c, x = "") => { R.push([l, !!c]); out(`${c ? "PASS" : "FAIL"}  ${l}${x && !c ? "  (" + x + ")" : ""}`); };
const M = (k, v) => out(`MEASURE ${k} ${JSON.stringify(v)}`);

const fake = { calls: [], async chargeToken(a) { this.calls.push(a); return { status: "paid", id: `fake_renew_${this.calls.length}`, amountHalalas: a.amountHalalas, currency: a.currency, brand: "visa", last4: "1111" }; } };
setRenewalProviderForTests(fake);
const app = express(); app.use(express.json());
app.use("/api/payments", paymentsRouter); app.use("/api/billing/autorenew", autorenewRouter);
const server = app.listen(0); const B = `http://127.0.0.1:${server.address().port}`;
const call = async (method, p, token, body) => {
  const r = await realFetch(B + p, { method, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const raw = await r.text(); let json = {}; try { json = JSON.parse(raw); } catch { /* */ } return { status: r.status, body: json };
};
let n = 0;
const mkUser = async (tag) => {
  const { rows: [u] } = await query(`INSERT INTO users (name,email,password_hash,email_verified_at,confirmed_adult) VALUES ($1,$2,'x',now(),true) RETURNING id, email`, [`عضو ${tag}`, `o38b-${tag}-${++n}@example.com`]);
  return { ...u, token: issueAccessToken({ id: u.id }) };
};
const count = async (sql, args) => Number((await query(sql, args)).rows[0].n);
const tableExists = async (t) => (await query(`SELECT to_regclass($1) IS NOT NULL AS e`, [`public.${t}`])).rows[0].e;
const footprint = async (u) => ({
  cards: await count(`SELECT count(*) AS n FROM payment_methods WHERE user_id = $1`, [u.id]),
  consents: await count(`SELECT count(*) AS n FROM autorenew_consents WHERE user_id = $1`, [u.id]),
  checkoutRows: (await tableExists("invoice_checkouts")) ? await count(`SELECT count(*) AS n FROM invoice_checkouts ic JOIN invoices i ON i.id = ic.invoice_id WHERE i.user_id = $1`, [u.id]) : "table_absent",
  cycles: await count(`SELECT count(*) AS n FROM renewal_cycles rc JOIN subscriptions s ON s.id = rc.subscription_id WHERE s.user_id = $1`, [u.id]),
});
/* حدث ميسر لصفحة مستضافة: الدفعة تحمل invoice_id فاتورة المزوّد (والبيانات الوصفية التي نُسخت منها). */
let seq = 0;
const hostedPaid = async (providerInvoiceId, { source }) => {
  const inv = moyasar.invoices.get(providerInvoiceId);
  const pay = { id: `pay_o38b_${++seq}`, status: "paid", amount: inv.amount, currency: inv.currency, invoice_id: providerInvoiceId, description: "اشتراك", source, metadata: inv.metadata };
  moyasar.payments.set(pay.id, pay); // تحقق المزوّد (KANAF_PAYMENT_PROVIDER_VERIFY=1) يقرؤها من هنا
  const body = { id: `evt_o38b_${seq}`, type: "payment_paid", secret_token: process.env.PAYMENT_WEBHOOK_SECRET, live: false, data: pay };
  const r = await call("POST", "/api/payments/webhook", null, body);
  const { rows: [ev] } = await query(`SELECT outcome, payload::text AS payload FROM webhook_events WHERE provider_event_id = $1`, [body.id]);
  return { status: r.status, outcome: ev?.outcome ? JSON.parse(ev.outcome) : null, payload: ev?.payload || "" };
};
const subOf = async (u) => (await query(`SELECT s.id, s.status, s.plan_id, ss.renewal_mode FROM subscriptions s LEFT JOIN subscription_state ss ON ss.subscription_id = s.id WHERE s.user_id = $1 ORDER BY s.created_at DESC LIMIT 1`, [u.id])).rows[0];
const invOf = async (id) => (await query(`SELECT status, amount_sar::float AS amount, provider_invoice_id, checkout_url, zatca_invoice_number FROM invoices WHERE id = $1`, [id])).rows[0];
/* نهاية الفترة غداً، ثم التمريرة المجدولة نفسها (sweepAutoRenewals) — ما الذي يُخصم؟ */
const sweepNearEnd = async (u) => {
  const sub = await subOf(u);
  await query(`UPDATE subscriptions SET current_period_end = now() + interval '20 hours' WHERE id = $1`, [sub.id]);
  const before = fake.calls.length;
  const r = await AR.sweepAutoRenewals();
  return { sweep: r.skipped ? r : { noticed: r.noticed, charged: (r.results || []).length }, chargesForUser: fake.calls.slice(before).filter((c) => String(c.metadata?.kanaf_renewal_cycle || "").startsWith(sub.id)).length };
};
const payClosedMode = async (u, source) => {
  const c = await call("POST", "/api/payments/create-invoice", u.token, { planId: "monthly" }); // ما يرسله التطبيق والمفتاح مغلق، حرفاً
  const w = c.body.invoiceId ? await hostedPaid((await invOf(c.body.invoiceId)).provider_invoice_id, { source }) : null;
  return { c, w };
};

try {
  await query(`INSERT INTO billing_settings (singleton) VALUES (true) ON CONFLICT (singleton) DO NOTHING`);
  await query(`UPDATE billing_settings SET invoice_number_prefix = 'TNFS-INV', document_number_token = NULL WHERE singleton`);
  await query(`INSERT INTO tax_settings (singleton, legal_name, vat_number, address) VALUES (true,'مؤسسة اختبار','399999999900003','جدة') ON CONFLICT (singleton) DO NOTHING`);
  await query(`UPDATE subscription_plans SET price_sar = 29 WHERE plan_key = 'monthly'`);

  /* ===== ح0) الإعداد ===== */
  const cfg = paymentConfigProblems(), ecfg = embeddedConfigProblems();
  M("H0_env", { PAYMENT_PUBLISHABLE_KEY_present: "PAYMENT_PUBLISHABLE_KEY" in process.env, NODE_ENV: process.env.NODE_ENV, AUTORENEW_ENABLED: process.env.AUTORENEW_ENABLED ?? null,
    paymentConfigProblems: cfg, embeddedConfigProblems: ecfg });
  ok("ح0 الخادم بلا PAYMENT_PUBLISHABLE_KEY إطلاقاً وبإعداد الإنتاج: فحص الدفع العام لا يمنع شيئاً، وفحص المضمَّن وحده يشكو المفتاح العلني",
    !("PAYMENT_PUBLISHABLE_KEY" in process.env) && cfg.blocking.length === 0 && ecfg.blocking.length === 1 && ecfg.blocking[0].name === "PAYMENT_PUBLISHABLE_KEY");

  /* ===== ح1) إنشاء الفاتورة ← رابط صفحة ميسر ===== */
  const a1 = await mkUser("a1");
  const invBefore = await count(`SELECT count(*) AS n FROM invoices WHERE user_id = $1`, [a1.id]);
  const c1 = await call("POST", "/api/payments/create-invoice", a1.token, { planId: "monthly" });
  const mo1 = moyasar.calls.filter((c) => c.path === "/v1/invoices").at(-1);
  const row1 = c1.body.invoiceId ? await invOf(c1.body.invoiceId) : null;
  const skAuth = "Basic " + Buffer.from(`${process.env.PAYMENT_SECRET_KEY}:`).toString("base64");
  M("H1_create_invoice", { status: c1.status, body: c1.body, moyasarRequest: mo1 && { method: mo1.method, path: mo1.path, authIsSecretKey: mo1.auth === skAuth, amount: mo1.body.amount, success_url: mo1.body.success_url, back_url: mo1.body.back_url, callback_url: mo1.body.callback_url ?? null, metadata: mo1.body.metadata },
    invoiceRow: row1, checkoutRows: (await footprint(a1)).checkoutRows });
  ok("ح1 🔴 بلا مفتاح علني: create-invoice { planId } ← 201 ورابط صفحة ميسر المستضافة؛ الطلب إلى ميسر /v1/invoices بالمفتاح السري، 29.00 ريال (2900 هللة)، العودة إلى جذر التطبيق ?invoice=",
    c1.status === 201 && c1.body.checkoutUrl === `https://checkout.moyasar.com/invoices/${row1?.provider_invoice_id}` && !("mode" in c1.body) && !("payment" in c1.body)
    && mo1?.method === "POST" && mo1.auth === skAuth && mo1.body.amount === 2900 && mo1.body.success_url === `https://tanfs.net/?invoice=${c1.body.invoiceId}`
    && row1.status === "pending" && row1.checkout_url === c1.body.checkoutUrl && invBefore === 0);
  ok("ح1ج المسار المستضاف لا يكتب في invoice_checkouts (لا سجلّ ورقة لنصّ لم يُعرض)", (await footprint(a1)).checkoutRows === 0);
  const again = await call("POST", "/api/payments/create-invoice", a1.token, { planId: "monthly" });
  ok("ح1د ضغطة ثانية خلال ساعتين تعيد الرابط نفسه ولا تنشئ فاتورة ثانية (سلوك main)", again.status === 200 && again.body.reused === true && again.body.checkoutUrl === c1.body.checkoutUrl
    && (await count(`SELECT count(*) AS n FROM invoices WHERE user_id = $1`, [a1.id])) === 1);

  /* ===== ح1ب) للمقارنة: الطلب المضمَّن بلا مفتاح علني ===== */
  const e1 = await mkUser("e1");
  const ce = await call("POST", "/api/payments/create-invoice", e1.token, { planId: "monthly", mode: "embedded" });
  M("H1b_embedded_without_pk", { status: ce.status, body: ce.body, invoicesLeft: await count(`SELECT count(*) AS n FROM invoices WHERE user_id = $1`, [e1.id]) });
  ok("ح1ب للمقارنة: الطلب نفسه بـmode=embedded ← 503 payment_provider_not_configured، ولا فاتورة تُترك — المنع يخصّ المضمَّن وحده",
    ce.status === 503 && ce.body.error === "payment_provider_not_configured" && (await count(`SELECT count(*) AS n FROM invoices WHERE user_id = $1`, [e1.id])) === 0);

  /* ===== ح2) الدفع الكامل بصفحة ميسر (Apple Pay) ===== */
  const w1 = await hostedPaid(row1.provider_invoice_id, { source: { type: "applepay", company: "visa", number: "XXXX-XXXX-XXXX-1111" } });
  const paid1 = await invOf(c1.body.invoiceId), sub1 = await subOf(a1), fp1 = await footprint(a1);
  const verifyCall = moyasar.calls.find((c) => c.path === `/v1/payments/pay_o38b_${seq}`);
  M("H2_hosted_payment", { webhook: w1.status, outcome: w1.outcome?.outcome, cardSaved: w1.outcome?.cardSaved ?? null, autorenew: w1.outcome?.autorenew, providerVerified: Boolean(verifyCall),
    invoice: paid1, subscription: sub1, footprint: fp1 });
  ok("ح2 🔴 دفعة كاملة بالمفتاح مغلقاً: الإشعار مقبول (وتحقق المزوّد قرأ الدفعة)، الاشتراك نشط، والفاتورة مدفوعة بفاتورة ضريبية برقمها",
    w1.status === 200 && w1.outcome?.outcome === "subscription_activated" && Boolean(verifyCall) && sub1.status === "active" && paid1.status === "paid" && /^TNFS-INV-/.test(paid1.zatca_invoice_number || ""));
  ok("ح2ب 🔴 صفر بطاقات، صفر موافقات، صفر سجلّ ورقة، صفر دورات تجديد؛ ونتيجة الموافقة التلقائية «no_checkout_offer»",
    fp1.cards === 0 && fp1.consents === 0 && fp1.checkoutRows === 0 && fp1.cycles === 0 && w1.outcome?.autorenew?.consent === false && w1.outcome?.autorenew?.reason === "no_checkout_offer");

  /* ===== ح3) «حسابي ← الاشتراك» ===== */
  const st1 = await call("GET", "/api/billing/autorenew", a1.token);
  M("H3_account_autorenew", st1.body);
  ok("ح3 «حسابي»: الخادم يقول available=false (AUTORENEW_ENABLED غير مضبوط كما في الإنتاج) ولا موافقة ولا بطاقة ولا عرض — فلا لوحة تجديد تُرسم",
    st1.status === 200 && st1.body.available === false && st1.body.active === false && !st1.body.card && !st1.body.offer);

  /* ===== ح4) التمريرة المجدولة ===== */
  const sw1 = await sweepNearEnd(a1);
  M("H4_sweep", sw1);
  ok("ح4 🔴 التمريرة المجدولة والاشتراك ينتهي غداً: لا خصم (والمفتاح AUTORENEW_ENABLED غائب: التمريرة لا تعمل أصلاً)", sw1.chargesForUser === 0 && sw1.sweep.skipped === true);

  /* ===== ط) AUTORENEW_ENABLED=1 والمفتاح العلني ما زال غائباً ===== */
  process.env.AUTORENEW_ENABLED = "1";
  const b1 = await mkUser("b1");
  const pb = await payClosedMode(b1, { type: "creditcard", company: "mada", number: "4847-83XX-XXXX-4444" });
  const fpb = await footprint(b1);
  const stb = await call("GET", "/api/billing/autorenew", b1.token);
  const toB = () => sink.inbox.filter((m) => m.to.join(",").includes(b1.email)).length;
  // بريد تأكيد الاشتراك (ORD-0035/6) يصل عند التفعيل لا من التمريرة، وإرساله غير
  // منتظَر — فيُنتظر استقراره ثم يُثبَّت الأساس، ولا يُعدّ إلا ما تُرسله التمريرة.
  await confirmationsSettled(); await new Promise((r) => setTimeout(r, 50));
  const mailsBeforeSweep = toB();
  const swb = await sweepNearEnd(b1);
  await confirmationsSettled(); await new Promise((r) => setTimeout(r, 50));
  const mailsB = toB() - mailsBeforeSweep;
  M("T_autorenew_enabled", { create: { status: pb.c.status, hasCheckoutUrl: Boolean(pb.c.body.checkoutUrl) }, webhook: pb.w?.status, outcome: pb.w?.outcome?.outcome, autorenew: pb.w?.outcome?.autorenew,
    footprint: fpb, account: stb.body, sweep: swb, mailsToMember: mailsB });
  ok("ط1 AUTORENEW_ENABLED=1 بلا مفتاح علني: الدفع المستضاف يفعّل، وصفر بطاقات وصفر موافقات وصفر سجلّ ورقة",
    pb.c.status === 201 && pb.w?.outcome?.outcome === "subscription_activated" && fpb.cards === 0 && fpb.consents === 0 && fpb.checkoutRows === 0);
  ok("ط2 🔴 التمريرة تعمل والاشتراك ينتهي غداً: لا خصم ولا دورة ولا إشعار للعضو", !swb.sweep.skipped && swb.chargesForUser === 0 && (await footprint(b1)).cycles === 0 && mailsB === 0);
  ok("ط3 «حسابي»: available=true، متوقف، بلا بطاقة ولا عرض (والتطبيق والمفتاح مغلق لا يعرض «يُعرض عليك مع أول دفعة بالبطاقة»)",
    stb.body.available === true && stb.body.active === false && !stb.body.card && !stb.body.offer);

  /* ط4) افتراضي: حدث مستضاف يحمل رمز بطاقة. الصفحة المستضافة لا تُطلب منها حفظ البطاقة (لا save_card في /v1/invoices)،
     فلا يُتوقّع رمز — لكن إن وصل: ما الذي يقع؟ (حفظ البطاقة من رمز في الإشعار سلوك main منذ ORD-0013 خلف AUTORENEW_ENABLED.) */
  const t1 = await mkUser("t1");
  const pt = await payClosedMode(t1, { type: "creditcard", company: "visa", number: "4111-11XX-XXXX-1111", token: "token_hosted_hypothetical_SECRET" });
  const fpt = await footprint(t1);
  const stt = await call("GET", "/api/billing/autorenew", t1.token);
  const swt = await sweepNearEnd(t1);
  M("T4_hosted_event_with_token", { outcome: pt.w?.outcome?.outcome, cardSaved: pt.w?.outcome?.cardSaved ?? null, autorenew: pt.w?.outcome?.autorenew, footprint: fpt, account: { available: stt.body.available, active: stt.body.active, card: stt.body.card, offerShown: Boolean(stt.body.offer) }, sweep: swt,
    tokenInEventLog: pt.w?.payload.includes("token_hosted_hypothetical_SECRET"), saveCardSentToMoyasar: moyasar.calls.filter((c) => c.path === "/v1/invoices").some((c) => "save_card" in (c.body || {})) });
  ok("ط4 حدث مستضاف يحمل رمزاً (افتراضي): لا موافقة ولا خصم ولو حُفظت البطاقة، والرمز محجوب في سجلّ الأحداث، ولا save_card في أي طلب /v1/invoices",
    pt.w?.outcome?.outcome === "subscription_activated" && fpt.consents === 0 && swt.chargesForUser === 0 && !pt.w?.payload.includes("token_hosted_hypothetical_SECRET")
    && !moyasar.calls.filter((c) => c.path === "/v1/invoices").some((c) => "save_card" in (c.body || {})));

  /* ===== ق) بلا الهجرة 030 ===== */
  delete process.env.AUTORENEW_ENABLED;
  await query(`DROP TABLE invoice_checkouts`);
  const q1 = await mkUser("q1");
  logged.length = 0;
  const sysErrBefore = await count(`SELECT coalesce(sum(count),0) AS n FROM system_errors`);
  const pq = await payClosedMode(q1, { type: "applepay", company: "mada", number: "XXXX-XXXX-XXXX-2222" });
  const fpq = await footprint(q1), subq = await subOf(q1), invq = await invOf(pq.c.body.invoiceId);
  const errLines = logged.filter((l) => /invoice_checkouts|\[autorenew\]/.test(l));
  const sysErrors = (await count(`SELECT coalesce(sum(count),0) AS n FROM system_errors`)) - sysErrBefore;
  M("Q_without_030", { tableExists: await tableExists("invoice_checkouts"), create: pq.c.status, webhook: pq.w?.status, outcome: pq.w?.outcome?.outcome, autorenew: pq.w?.outcome?.autorenew,
    subscription: subq?.status, invoice: invq, footprint: fpq, serverLogLines: errLines, systemErrorsAdded: sysErrors });
  ok("ق 🔴 بلا 030: إنشاء الفاتورة والدفع المستضاف يعملان — اشتراك نشط وفاتورة ضريبية — وصفر بطاقات وصفر موافقات",
    pq.c.status === 201 && pq.w?.status === 200 && pq.w?.outcome?.outcome === "subscription_activated" && subq.status === "active" && invq.status === "paid" && /^TNFS-INV-/.test(invq.zatca_invoice_number || "")
    && fpq.cards === 0 && fpq.consents === 0);
  ok("ق2 بلا 030 تفشل قراءة invoice_checkouts في كل دفعة مدفوعة: تُبتلع (autorenew.reason=error) ويُطبع سطر في سجلّ الخادم — لا في «أخطاء النظام»",
    pq.w?.outcome?.autorenew?.reason === "error" && errLines.length >= 1 && sysErrors === 0);
} catch (e) { R.push(["!! stopped", false]); out("FAIL  !! stopped: " + String(e?.stack || e).slice(0, 600)); }

let pass = 0, fail = 0;
for (const [, c] of R) c ? pass++ : fail++;
out(`\n  ${pass} ناجح، ${fail} فاشل`);
server.close(); await sink.close?.(); await pool.end();
process.exit(fail ? 1 : 0);

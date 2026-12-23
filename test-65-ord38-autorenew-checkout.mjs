import { requireDedicatedDatabase } from "./test-support/guard.mjs"; // يجب أن يبقى أول استيراد
/**
 * KANAF-ORD-0038 — التجديد التلقائي كاملاً: دفع بنموذج مضمَّن، سعر مجمَّد، موافقة بعد أول دفعة، العودة بعد الإشعار.
 * قاعدة معزولة، ومزوّد خصم وهمي، والمسار الحقيقي لحدث الدفع (POST /api/payments/webhook بتوقيعه) ولإنشاء الفاتورة
 * (POST /api/payments/create-invoice). كل حالة تطبع سطر MEASURE بما قيس، ثم PASS/FAIL.
 *   أ–ك: حالات DLV-0037 الإحدى عشرة.   ل: تجميد السعر (رفعاً وخفضاً).   م: العودة بعد الإشعار.
 *   ن: صفّ ألغاه النظام لا يُحيى.   س: الدفعة الأولى ← بطاقة وموافقة واحدة بنصّ المعروض.
 *   ع: المطابقة عبر metadata ومنع التكرار.   ف: إعادة استعمال الفاتورة المعلّقة والسلة المتروكة.
 */
requireDedicatedDatabase(import.meta.url);
import { startSmtpSink, mimeParts } from "./test-support/smtp-sink.mjs";
const sink = await startSmtpSink();
const ENC = "a".repeat(64);
process.env.INTEGRATIONS_ENC_KEY = ENC;
process.env.AUTORENEW_ENABLED = "1";
process.env.PAYMENT_SECRET_KEY = "sk_test_ord38_local_only";
process.env.PAYMENT_PUBLISHABLE_KEY = "pk_test_ord38localonly";
process.env.PAYMENT_WEBHOOK_SECRET = "ord38-webhook-secret-local";
process.env.APP_BASE_URL = "https://tanfs.net";

/* المزوّد المستضاف (للتحقق من أن الوضعين لا يعيد أحدهما فاتورة الآخر) — لا شبكة: يُجاب محلياً. */
const realFetch = globalThis.fetch;
let hostedSeq = 0, lastCharge = null; const moPayments = {};
globalThis.fetch = async (url, init) => {
  if (String(url) === "https://api.moyasar.com/v1/invoices") {
    const id = `mo_inv_hosted_${++hostedSeq}`;
    return new Response(JSON.stringify({ id, url: `https://checkout.test/${id}` }), { status: 201, headers: { "Content-Type": "application/json" } });
  }
  if (String(url) === "https://api.moyasar.com/v1/payments") {
    lastCharge = JSON.parse(init.body);
    return new Response(JSON.stringify({ id: "mo_direct", status: "paid", amount: lastCharge.amount, currency: "SAR", source: { type: "token", company: "mada", number: "XXXX-4444" } }), { status: 201, headers: { "Content-Type": "application/json" } });
  }
  if (String(url).startsWith("https://api.moyasar.com/v1/payments/")) {
    const p = moPayments[String(url).split("/").pop()];
    return new Response(JSON.stringify(p || { message: "not found" }), { status: p ? 200 : 404, headers: { "Content-Type": "application/json" } });
  }
  return realFetch(url, init);
};

const express = (await import("express")).default;
const { query, pool } = await import("./db/pool.js");
const { issueAccessToken } = await import("./auth/tokens.js");
const { autorenewRouter } = await import("./billing/autorenew-routes.js");
const { paymentsRouter } = await import("./payments/routes.js");
const AR = await import("./billing/autorenew.js");
const { saveCard } = await import("./billing/payment-methods.js");
const { setRenewalProviderForTests } = await import("./billing/renewal-provider.js");
const { abandonedWhere, purchasedLaterSql } = await import("./billing/abandoned.js");
const out = console.log.bind(console);
for (const k of ["error", "warn", "log"]) console[k] = () => {};

const R = []; const ok = (l, c, x = "") => { R.push([l, !!c]); out(`${c ? "PASS" : "FAIL"}  ${l}${x && !c ? "  (" + x + ")" : ""}`); };
const M = (k, v) => out(`MEASURE ${k} ${JSON.stringify(v)}`);

const fake = {
  name: "fake", calls: [], mode: "paid", seq: 0,
  async chargeToken(a) {
    this.calls.push(a);
    const id = `fake_pay_${++this.seq}`;
    if (this.mode === "failed") return { status: "failed", id, failureCode: "insufficient_funds" };
    return { status: "paid", id, amountHalalas: a.amountHalalas, currency: a.currency, brand: "visa", last4: "1111" };
  },
};
setRenewalProviderForTests(fake);
const app = express(); app.use(express.json());
app.use("/api/payments", paymentsRouter); app.use("/api/billing/autorenew", autorenewRouter);
const server = app.listen(0); const B = `http://127.0.0.1:${server.address().port}`;
const call = async (method, p, token, body) => {
  const r = await realFetch(B + p, { method, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const raw = await r.text(); let json = {}; try { json = JSON.parse(raw); } catch { /* */ } return { status: r.status, body: json };
};
const mailsTo = (email) => sink.inbox.filter((m) => m.to.join(",").includes(email)).map((m) => mimeParts(m.data).find((x) => x.type === "text/plain")?.text || "");
const cycles = async (subId) => (await query(`SELECT cycle_key, status, amount_sar::float AS amount, attempts, last_error, notice_sent_at FROM renewal_cycles WHERE subscription_id = $1 ORDER BY created_at`, [subId])).rows;
const consents = async (userId) => (await query(`SELECT id, amount_sar::float AS amount, consent_version, revoked_at IS NOT NULL AS revoked, revoked_by, revoke_reason, consent_text FROM autorenew_consents WHERE user_id = $1 ORDER BY granted_at`, [userId])).rows;
const subOf = async (subId) => (await query(`SELECT s.status, s.current_period_end, ss.renewal_mode FROM subscriptions s LEFT JOIN subscription_state ss ON ss.subscription_id = s.id WHERE s.id = $1`, [subId])).rows[0];
const latestSub = async (u) => { const { rows: [s] } = await query(`SELECT id FROM subscriptions WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1`, [u.id]); u.subId = s?.id; return s?.id; };
const chargesFor = (subId) => fake.calls.filter((c) => String(c.metadata?.kanaf_renewal_cycle || "").startsWith(subId)).map((c) => c.amountHalalas);
const count = async (sql, a) => (await query(sql, a)).rows[0].n;
const setPrice = (p) => query(`UPDATE subscription_plans SET price_sar = $1 WHERE plan_key = 'monthly'`, [p]);
let n = 0;
const mkUser = async (tag) => {
  const { rows: [u] } = await query(`INSERT INTO users (name,email,password_hash,email_verified_at,confirmed_adult) VALUES ($1,$2,'x',now(),true) RETURNING id, name, email`, [`عضو ${tag}`, `o38-${tag}-${++n}@example.com`]);
  return { ...u, token: issueAccessToken({ id: u.id }) };
};
const mkSub = async (u, endsInHours) => {
  const { rows: [s] } = await query(`INSERT INTO subscriptions (user_id, plan_id, status, started_at, current_period_end, payment_provider) VALUES ($1,'monthly','active', now() - interval '27 days', now() + make_interval(hours => $2), 'moyasar') RETURNING id`, [u.id, endsInHours]);
  await query(`INSERT INTO subscription_state (subscription_id, user_id, billing_cycle, billing_period_days, plan_price_sar, currency, current_period_start, provider) VALUES ($1,$2,'monthly',30,29,'SAR', now() - interval '27 days','moyasar')`, [s.id, u.id]);
  u.subId = s.id; return u;
};
const withCard = async (u, last4 = "1111") => { await saveCard(u.id, { provider: "fake", token: `token_${u.id.slice(0, 6)}_${last4}`, brand: "visa", last4 }); return u; };
const consented = async (tag, endsInHours = 84) => {
  const u = await withCard(await mkSub(await mkUser(tag), endsInHours));
  const off = (await call("GET", "/api/billing/autorenew", u.token)).body.offer;
  const g = await AR.grantConsent(u.id, { consentVersion: AR.CONSENT_VERSION, amountSar: off.amountSar });
  if (g.status !== 201) throw new Error(`grant ${tag} ${g.error}`);
  return u;
};
const makeDue = async (u, noticeDaysAgo = 4) => {
  await query(`UPDATE subscriptions SET current_period_end = date_trunc('second', now()) + interval '12 hours' WHERE id = $1`, [u.subId]);
  /* نهاية الفترة صفة للاشتراك: تُنقل في كل صفوف دورته (ومنها الملغاة)، وإلا رأى المسح «فترة جديدة» لا تقع في الواقع. */
  await query(`UPDATE renewal_cycles rc SET period_end = s.current_period_end,
                      notice_sent_at = CASE WHEN rc.status = 'noticed' THEN now() - make_interval(days => $2) ELSE rc.notice_sent_at END
                FROM subscriptions s WHERE s.id = rc.subscription_id AND rc.subscription_id = $1`, [u.subId, noticeDaysAgo]);
};
/* سجلّ الورقة كما يجب أن يُخزَّن، مبنياً في الاختبار من نصوص الورقة نفسها (لا باستدعاء دالة الخادم). */
const recordOf = (sc) => [
  "سجلّ ورقة الدفع — ما ظهر فيها للعميل عن الباقة والمبلغ والتجديد قبل أن يضغط زرّ الدفع، بنصّه حرفاً:",
  `عنوان الورقة: ${sc.title}`, `${sc.dueToday.label}: ${sc.dueToday.value}`, `${sc.renews.label}: ${sc.renews.value}`,
  `الزرّ الذي ضغطه: ${sc.payButton}`,
  "مرجع التفاصيل: شروط الاستخدام المنشورة على https://tanfs.net/terms.html — لم يُعرض نصّها ولا رابطها في ورقة الدفع.",
].join("\n");
/* حدث ميسر عبر مسار الإشعار الحقيقي (الدفع المباشر: لا invoice_id لدى المزوّد، والمطابقة بـmetadata). */
let seq = 0;
const webhook = async (invoiceId, { token = null, amount = 2900, eventId = null, paymentId = null, metadata } = {}) => {
  seq++;
  const data = { id: paymentId || `pay_o38_${seq}`, status: "paid", amount, currency: "SAR", invoice_id: null, description: "اشتراك",
    source: { type: "creditcard", company: "visa", number: "4111-11XX-XXXX-1111", ...(token ? { token } : {}) },
    metadata: metadata === undefined ? { kanaf_invoice_id: invoiceId } : metadata };
  const body = { id: eventId || `evt_o38_${seq}`, type: "payment_paid", secret_token: process.env.PAYMENT_WEBHOOK_SECRET, live: false, data };
  const r = await call("POST", "/api/payments/webhook", null, body);
  const { rows: [ev] } = await query(`SELECT outcome FROM webhook_events WHERE provider_event_id = $1`, [body.id]);
  return { status: r.status, body: r.body, outcome: ev?.outcome ? JSON.parse(ev.outcome) : null, data };
};
const embedded = (u, extra = {}) => call("POST", "/api/payments/create-invoice", u.token, { planId: "monthly", mode: "embedded", ...extra });
const checkoutRow = async (invoiceId) => (await query(`SELECT save_card, renewal_amount_sar::float AS renewal, consent_version, consent_text, autorenew_outcome FROM invoice_checkouts WHERE invoice_id = $1`, [invoiceId])).rows[0];

try {
  await query(`INSERT INTO billing_settings (singleton) VALUES (true) ON CONFLICT (singleton) DO NOTHING`);
  await query(`UPDATE billing_settings SET invoice_number_prefix = 'TNFS-INV', document_number_token = NULL WHERE singleton`);
  await query(`INSERT INTO tax_settings (singleton, legal_name, vat_number, address) VALUES (true,'مؤسسة اختبار','399999999900003','جدة') ON CONFLICT (singleton) DO NOTHING`);
  await setPrice(29);
  M("settings", { ...(await AR.autorenewSettings()), consentVersion: AR.CONSENT_VERSION, frozenBasis: AR.FROZEN_AMOUNT_BASIS });

  /* ===== س + أ) الدفعة الأولى بالنموذج المضمَّن ← بطاقة، وموافقة واحدة، ونصّها = المعروض حرفاً ===== */
  const s1 = await mkUser("s1");
  const c1 = await embedded(s1);
  const shown = c1.body.autorenew;
  M("S_checkout_response", { status: c1.status, mode: c1.body.mode, amounts: c1.body.amounts, saveCard: c1.body.payment?.saveCard, callbackUrl: c1.body.payment?.callbackUrl,
    metadata: c1.body.payment?.metadata, publishableKeyPrefix: String(c1.body.payment?.publishableKey).slice(0, 8), screen: shown?.screen, paragraphSent: "consentText" in (shown || {}) });
  /* ORD-0038-أ: لا فقرة موافقة في الورقة؛ الخادم يرسل نصوص الورقة (screen) ولا يرسل فقرة. */
  ok("S0 create-invoice (embedded) → 201: نصوص الورقة من الخادم — العنوان، «تدفع اليوم» 29.00، «يتجدد بـ» 29.00 «كل شهر»، ونصّ الزرّ؛ save_card مفعَّل، callback_url = جذر التطبيق ?invoice=، ولا فقرة موافقة",
    c1.status === 201 && c1.body.amounts.dueTodaySar === 29 && c1.body.amounts.renewalSar === 29 && c1.body.payment.saveCard === true
    && c1.body.payment.callbackUrl === `https://tanfs.net/?invoice=${c1.body.invoiceId}` && c1.body.payment.metadata.kanaf_invoice_id === c1.body.invoiceId
    && shown.screen.title === "الدفع — الباقة الشهرية" && shown.screen.dueToday.label === "تدفع اليوم" && shown.screen.dueToday.value === "29.00 ريال"
    && shown.screen.renews.label === "يتجدد بـ" && shown.screen.renews.value === "29.00 ريال كل شهر"
    && shown.screen.payButton === "ادفع 29.00 ريال وفعّل التجديد التلقائي" && !("consentText" in shown));
  const inv1 = (await query(`SELECT status, provider_invoice_id, checkout_url FROM invoices WHERE id = $1`, [c1.body.invoiceId])).rows[0];
  ok("S0b لا فاتورة لدى المزوّد ولا رابط في هذا المسار (provider_invoice_id وcheckout_url فارغان)، والفاتورة pending", inv1.status === "pending" && !inv1.provider_invoice_id && !inv1.checkout_url);
  const w1 = await webhook(c1.body.invoiceId, { token: "token_s1_SECRET" });
  await latestSub(s1);
  const s1cs = await consents(s1.id); const s1row = await checkoutRow(c1.body.invoiceId);
  const s1cards = (await query(`SELECT card_last4, encode(token_ciphertext,'escape') LIKE '%token_s1_SECRET%' AS plain FROM payment_methods WHERE user_id = $1 AND removed_at IS NULL`, [s1.id])).rows;
  M("S_first_payment", { webhook: w1.status, outcome: w1.outcome?.outcome, cardSaved: w1.outcome?.cardSaved, autorenew: w1.outcome?.autorenew, consents: s1cs.map((c) => ({ amount: c.amount, version: c.consent_version, revoked: c.revoked })),
    storedText: s1cs[0]?.consent_text, textEqualsShown: s1cs[0]?.consent_text === recordOf(shown.screen), cards: s1cards, checkoutOutcome: s1row.autorenew_outcome, renewalMode: (await subOf(s1.subId)).renewal_mode });
  ok("أ الدفعة الأولى ← اشتراك مفعّل، وموافقة تُنشأ تلقائياً بالمبلغ المجمَّد (29)، والتجديد صار تلقائياً",
    w1.outcome?.outcome === "subscription_activated" && s1cs.length === 1 && s1cs[0].amount === 29 && (await subOf(s1.subId)).renewal_mode === "automatic");
  /* ORD-0038-أ: المخزَّن = سجلّ ما ظهر في الورقة سطراً بسطر (يُبنى هنا مستقلاً من نصوص الورقة)، ولا جملة من
     الفقرة المحذوفة: لا «أوافق»، ولا «ثابت»، ولا «إشعار»، ولا «أوقف». */
  const sText = s1cs[0]?.consent_text || "";
  ok("س 🔴 بطاقة محفوظة (رمز مشفَّر لا نصّ صريح)، وموافقة واحدة (v4)، ونصّها المخزَّن = سجلّ ما ظهر في الورقة سطراً بسطر، بلا جملة لم تُعرض",
    s1cards.length === 1 && s1cards[0].card_last4 === "1111" && s1cards[0].plain === false && s1cs.length === 1 && s1cs[0].consent_version === "2026-12-v4"
    && sText === recordOf(shown.screen) && !/أوافق|ثابت|إشعار|أوقف|قرأ|اطّلع|اطلع/.test(sText) && sText.includes("https://tanfs.net/terms.html")
    && s1row.autorenew_outcome === "consent_granted");

  /* ORD-0038-أ §1-3: المدة من مدة الباقة لا نصّ ثابت — شهرية 30 يوماً، 6 أشهر 182، سنوية 365. */
  const periods = {};
  for (const pk of ["monthly", "6_months", "annual"]) {
    const u = await mkUser(`per_${pk}`);
    const r = await call("POST", "/api/payments/create-invoice", u.token, { planId: pk, mode: "embedded" });
    periods[pk] = r.body.autorenew?.screen?.renews?.value;
  }
  M("PERIOD_labels", periods);
  ok("مدة التجديد من مدة الباقة: «كل شهر» و«كل 6 أشهر» و«كل سنة»",
    periods.monthly === "29.00 ريال كل شهر" && periods["6_months"] === "139.00 ريال كل 6 أشهر" && periods.annual === "229.00 ريال كل سنة");

  /* ===== ع) المطابقة عبر metadata، والتكرار لا يُفعّل مرتين ===== */
  const endBefore = (await subOf(s1.subId)).current_period_end;
  const dupSame = await call("POST", "/api/payments/webhook", null, { id: `evt_o38_${seq}`, type: "payment_paid", secret_token: process.env.PAYMENT_WEBHOOK_SECRET, data: w1.data });
  const dupOther = await webhook(c1.body.invoiceId, { token: "token_s1_SECRET", paymentId: w1.data.id, eventId: "evt_o38_redelivery" });
  const pays = (await query(`SELECT count(*)::int n FROM payments WHERE invoice_id = $1`, [c1.body.invoiceId])).rows[0].n;
  const endAfter = (await subOf(s1.subId)).current_period_end;
  const u0 = await mkUser("u0"); const cu0 = await embedded(u0);
  const noMeta = await webhook(cu0.body.invoiceId, { metadata: {} });
  M("U_matching", { firstMatchedBy: "metadata.kanaf_invoice_id (data.invoice_id=null)", sameEvent: dupSame.body, samePaymentNewEvent: dupOther.outcome?.outcome, paymentsForInvoice: pays,
    periodEndUnchanged: String(endBefore) === String(endAfter), consents: (await consents(s1.id)).length, withoutMetadata: noMeta.outcome?.outcome });
  ok("ع 🔴 الحدث يُطابَق بفاتورتنا عبر metadata وحدها؛ التسليم المكرر لا يُعالَج، والدفعة نفسها بحدث آخر لا تمدّد ولا تكرّر موافقة؛ وبلا metadata لا مطابقة",
    w1.outcome?.outcome === "subscription_activated" && dupSame.body.duplicate === true && dupOther.outcome?.outcome === "payment_already_recorded" && pays === 1
    && String(endBefore) === String(endAfter) && (await consents(s1.id)).length === 1 && noMeta.outcome?.outcome === "unmatched_invoice");

  /* ===== ب) تعذّر حفظ البطاقة ← لا موافقة، ولا خطأ، والفاتورة تصدر، والسبب مسجَّل ===== */
  const b1 = await mkUser("b1"); const cb1 = await embedded(b1);
  delete process.env.INTEGRATIONS_ENC_KEY;
  const wb1 = await webhook(cb1.body.invoiceId, { token: "token_b1" });
  process.env.INTEGRATIONS_ENC_KEY = ENC;
  const b1inv = (await query(`SELECT status, zatca_invoice_number FROM invoices WHERE id = $1`, [cb1.body.invoiceId])).rows[0];
  M("B_card_save_fails", { webhook: wb1.status, outcome: wb1.outcome?.outcome, autorenew: wb1.outcome?.autorenew, invoice: b1inv, consents: (await consents(b1.id)).length, recorded: (await checkoutRow(cb1.body.invoiceId)).autorenew_outcome });
  ok("ب تعذّر الحفظ ← الاشتراك مفعّل والفاتورة صادرة برقمها، لا موافقة، والسبب مسجَّل على الفاتورة",
    wb1.status === 200 && wb1.outcome?.outcome === "subscription_activated" && b1inv.status === "paid" && /^TNFS-INV-/.test(b1inv.zatca_invoice_number || "")
    && (await consents(b1.id)).length === 0 && (await checkoutRow(cb1.body.invoiceId)).autorenew_outcome === "card_not_saved:encryption_not_configured");

  /* ===== ج) بطاقة محفوظة بلا موافقة ← يفعّلها من «حسابي»، واحدة لا اثنتان ===== */
  const j1 = await withCard(await mkSub(await mkUser("j1"), 400));
  const st = (await call("GET", "/api/billing/autorenew", j1.token)).body;
  const g1 = await call("POST", "/api/billing/autorenew/consent", j1.token, { consentVersion: st.offer.consentVersion, amountSar: st.offer.amountSar });
  const g2 = await call("POST", "/api/billing/autorenew/consent", j1.token, { consentVersion: st.offer.consentVersion, amountSar: st.offer.amountSar });
  const j1cs = await consents(j1.id);
  M("C_from_account", { offer: st.offer, first: g1.status, second: [g2.status, g2.body.error], consents: j1cs.length, textEqualsOffer: j1cs[0]?.consent_text === st.offer.text });
  ok("ج من «حسابي»: 201 مرة، ثم 409 already_active، ونصّها = نصّ العرض", g1.status === 201 && g2.status === 409 && g2.body.error === "already_active" && j1cs.length === 1 && j1cs[0].consent_text === st.offer.text);

  /* ===== د) الإشعار في موعده ===== */
  const d1 = await consented("d1", 100), d2 = await consented("d2", 84);
  await AR.sweepAutoRenewals(); await sink.waitMail(1);
  const d1c = await cycles(d1.subId), d2c = await cycles(d2.subId);
  M("D_notice", { endsIn100h: d1c.map((c) => c.status), endsIn84h: d2c.map((c) => c.status), mail84h: mailsTo(d2.email)[0]?.split("\n").find((l) => l.includes("يُخصم")) });
  ok("د الإشعار حين يبقى (المهلة 3 + يوم) أو أقل، لا قبل", d1c.length === 0 && d2c[0]?.status === "noticed" && mailsTo(d2.email).length === 1);

  /* ===== هـ) النجاح ===== */
  await makeDue(d2, 4);
  await AR.sweepAutoRenewals(); await sink.waitMail(sink.inbox.length + 1);
  const d2after = await subOf(d2.subId); const d2cy = (await cycles(d2.subId)).at(-1);
  const renewInv = (await query(`SELECT i.status, i.amount_sar::float AS amount, i.zatca_invoice_number FROM invoices i JOIN renewal_cycles rc ON rc.invoice_id = i.id WHERE rc.cycle_key = $1`, [d2cy.cycle_key])).rows[0];
  M("E_success", { cycle: d2cy.status, invoice: renewInv, consents: (await consents(d2.id)).map((c) => ({ revoked: c.revoked })) });
  ok("هـ نجاح: فاتورة مدفوعة برقمها، تمديد، والموافقة واحدة كما هي", d2cy.status === "succeeded" && renewInv.status === "paid" && !!renewInv.zatca_invoice_number && renewInv.amount === 29
    && new Date(d2after.current_period_end) > new Date(Date.now() + 29 * 86400000) && (await consents(d2.id)).filter((c) => !c.revoked).length === 1);

  /* ===== و) الفشل ===== */
  const f = await consented("f", 84); await AR.sweepAutoRenewals(); await makeDue(f, 4);
  fake.mode = "failed";
  const fseq = [];
  for (let i = 0; i < 3; i++) {
    await AR.sweepAutoRenewals(); fseq.push((await cycles(f.subId)).at(-1).status);
    await query(`UPDATE renewal_cycles SET next_attempt_at = now() - interval '1 minute' WHERE subscription_id = $1 AND status = 'retry'`, [f.subId]);
  }
  fake.mode = "paid";
  const fcs = await consents(f.id); const fsub = await subOf(f.subId);
  M("F_failure", { sequence: fseq, sub: fsub.status, renewalMode: fsub.renewal_mode, consent: fcs.map((c) => [c.revoked_by, c.revoke_reason]) });
  ok("و فشل: retry، retry، stopped؛ past_due؛ سُحبت الموافقة (retries_exhausted)؛ التجديد يدوي", fseq.join(",") === "retry,retry,stopped" && fsub.status === "past_due" && fcs[0].revoke_reason === "retries_exhausted" && fsub.renewal_mode === "manual");

  /* ===== ز + ل) 🔴 تجميد السعر: رفعاً وخفضاً، قبل الإشعار وبعده ===== */
  const priceCase = async (tag, newPrice, when) => {
    const u = await consented(tag, 84);
    if (when === "before_notice") await setPrice(newPrice);
    await AR.sweepAutoRenewals(); await sink.waitMail(sink.inbox.length);
    if (when === "after_notice") await setPrice(newPrice);
    await makeDue(u, 4); await AR.sweepAutoRenewals();
    const cy = (await cycles(u.subId)).at(-1);
    const notice = mailsTo(u.email).find((t) => t.includes("يتجدّد تلقائياً")) || "";
    const row = { consent: (await consents(u.id))[0].amount, planPriceNow: newPrice, changed: when, noticed: cy.amount,
      noticeSays: (notice.match(/يُخصم ([\d.]+ ر\.س)/) || [])[1] || null, charged: chargesFor(u.subId).map((h) => h / 100), cycle: cy.status };
    await setPrice(29);
    return row;
  };
  const L = {
    raise_before_notice: await priceCase("l1", 39, "before_notice"),
    raise_after_notice: await priceCase("l2", 39, "after_notice"),
    lower_before_notice: await priceCase("l3", 19, "before_notice"),
    lower_after_notice: await priceCase("l4", 19, "after_notice"),
  };
  for (const [k, v] of Object.entries(L)) M(`L_price_freeze_${k}`, v);
  const frozen = (v) => v.consent === 29 && v.noticed === 29 && v.noticeSays === "29.00 ر.س" && v.charged.length === 1 && v.charged[0] === 29 && v.cycle === "succeeded";
  ok("ز (حالة DLV-0037 الفاشلة) رُفع السعر 29←39 قبل الإشعار ← يُخصم 29 لا 39", frozen(L.raise_before_notice), JSON.stringify(L.raise_before_notice));
  ok("ل 🔴 تجميد السعر — رفعاً (39) وخفضاً (19)، قبل الإشعار وبعده: الإشعار يذكر 29 ويُخصم 29 مرة واحدة في الأربع",
    Object.values(L).every(frozen), JSON.stringify(L));

  /* ===== ح) الإيقاف ===== */
  const h = await consented("h", 84); await AR.sweepAutoRenewals();
  const hc = await call("POST", "/api/billing/autorenew/cancel", h.token);
  await makeDue(h, 4); await AR.sweepAutoRenewals();
  M("H_stop", { cancel: hc.status, cycles: (await cycles(h.subId)).map((c) => [c.status, c.last_error]), charges: chargesFor(h.subId).length, sub: (await subOf(h.subId)).status });
  ok("ح الإيقاف ← يُلغى الإشعار، ولا خصم، والاشتراك باقٍ إلى نهايته", hc.status === 200 && (await cycles(h.subId))[0].status === "cancelled" && chargesFor(h.subId).length === 0 && (await subOf(h.subId)).status === "active");

  /* ===== ط) العودة ← موافقة سارية واحدة ===== */
  const i1 = await consented("i1", 400);
  await call("POST", "/api/billing/autorenew/cancel", i1.token);
  const i1off = (await call("GET", "/api/billing/autorenew", i1.token)).body.offer;
  const i1g = await call("POST", "/api/billing/autorenew/consent", i1.token, { consentVersion: i1off.consentVersion, amountSar: i1off.amountSar });
  const i1cs = await consents(i1.id);
  M("I_resume", { status: i1g.status, consents: i1cs.map((c) => ({ revoked: c.revoked, by: c.revoked_by })) });
  ok("ط العودة ← موافقة سارية واحدة (والسابقة مسحوبة باسم العضو)", i1g.status === 201 && i1cs.filter((c) => !c.revoked).length === 1 && i1cs[0].revoked_by === "member");

  /* ===== م) العودة بعد الإشعار في المدة نفسها ← يتجدّد في موعده، ولا خصم مزدوج ===== */
  const m1 = await consented("m1", 84); await AR.sweepAutoRenewals();
  const m1notice = (await cycles(m1.subId))[0];
  await call("POST", "/api/billing/autorenew/cancel", m1.token);
  const m1stopped = (await cycles(m1.subId))[0];
  const m1off = (await call("GET", "/api/billing/autorenew", m1.token)).body.offer;
  const m1g = await call("POST", "/api/billing/autorenew/consent", m1.token, { consentVersion: m1off.consentVersion, amountSar: m1off.amountSar });
  const m1rev = (await cycles(m1.subId))[0];
  await makeDue(m1, 4);
  for (let i = 0; i < 3; i++) await AR.sweepAutoRenewals();
  const m1end = await cycles(m1.subId);
  const m1paid = (await query(`SELECT count(*)::int n FROM invoices WHERE subscription_id = $1 AND status = 'paid'`, [m1.subId])).rows[0].n;
  M("M_resume_after_notice", { afterNotice: m1notice.status, afterStop: [m1stopped.status, m1stopped.last_error], resume: m1g.status,
    afterResume: [m1rev.status, m1rev.last_error, m1rev.notice_sent_at === m1notice.notice_sent_at || String(m1rev.notice_sent_at) === String(m1notice.notice_sent_at)],
    final: m1end.map((c) => c.status), charges: chargesFor(m1.subId), paidRenewalInvoices: m1paid });
  ok("م العودة بعد الإشعار ← الصفّ نفسه يعود «مُشعَراً» بوقت إشعاره الأول، ويُخصم في موعده مرة واحدة (3 مسوح)",
    m1stopped.status === "cancelled" && m1g.status === 201 && m1rev.status === "noticed" && String(m1rev.notice_sent_at) === String(m1notice.notice_sent_at)
    && m1end.length === 1 && m1end[0].status === "succeeded" && chargesFor(m1.subId).length === 1 && m1paid === 1);
  // م2: عاد بمبلغ مختلف (تغيّر السعر بين الإيقاف والعودة) ← إشعار جديد بالمبلغ الجديد، ولا خصم قبل مهلته.
  const m2 = await consented("m2", 84); await AR.sweepAutoRenewals();
  await call("POST", "/api/billing/autorenew/cancel", m2.token);
  await setPrice(39);
  const m2off = (await call("GET", "/api/billing/autorenew", m2.token)).body.offer;
  await call("POST", "/api/billing/autorenew/consent", m2.token, { consentVersion: m2off.consentVersion, amountSar: m2off.amountSar });
  const m2cleared = await cycles(m2.subId);
  await AR.sweepAutoRenewals(); await sink.waitMail(sink.inbox.length);
  const m2new = await cycles(m2.subId);
  await query(`UPDATE subscriptions SET current_period_end = date_trunc('second', now()) + interval '12 hours' WHERE id = $1`, [m2.subId]);
  await query(`UPDATE renewal_cycles rc SET period_end = s.current_period_end FROM subscriptions s WHERE s.id = rc.subscription_id AND rc.subscription_id = $1`, [m2.subId]);
  await AR.sweepAutoRenewals();
  const m2early = chargesFor(m2.subId).length;
  await makeDue(m2, 4); await AR.sweepAutoRenewals();
  await setPrice(29);
  M("M2_resume_new_amount", { offer: m2off.amountSar, afterResume: m2cleared.length, newNotice: m2new.map((c) => [c.status, c.amount]), chargedBeforeNoticePeriod: m2early, charges: chargesFor(m2.subId).map((h) => h / 100) });
  ok("م2 عاد بمبلغ جديد (39) ← يُحذف الصفّ الملغى، ويُرسل إشعار بـ39، ولا خصم قبل مهلة الإشعار، ثم خصم واحد بـ39",
    m2off.amountSar === 39 && m2cleared.length === 0 && m2new.length === 1 && m2new[0].amount === 39 && m2early === 0 && chargesFor(m2.subId).join() === "3900");

  /* ===== ي + ن) صفّ ألغاه النظام أو الإدارة أو بدأ فيه خصم لا يُحيى ===== */
  const n1 = await consented("n1", 84); await AR.sweepAutoRenewals();
  await withCard(n1, "2222"); // تغيّر البطاقة: system/card_replaced
  const n1after = await cycles(n1.subId); const n1cs = await consents(n1.id);
  const n1off = (await call("GET", "/api/billing/autorenew", n1.token)).body.offer;
  const n1g = await call("POST", "/api/billing/autorenew/consent", n1.token, { consentVersion: n1off.consentVersion, amountSar: n1off.amountSar });
  await makeDue(n1, 4); await AR.sweepAutoRenewals(); await AR.sweepAutoRenewals();
  const n1end = await cycles(n1.subId);
  M("J_card_change", { consent: n1cs.map((c) => [c.revoked_by, c.revoke_reason]), cycleAfterCardChange: n1after.map((c) => [c.status, c.last_error]) });
  ok("ي تغيّر البطاقة يسحب الموافقة (system/card_replaced) ويُلغي دورتها المُشعَرة", n1cs[0].revoke_reason === "card_replaced" && n1after[0].status === "cancelled" && n1after[0].last_error === "revoked_by_system");
  const n2 = await consented("n2", 84); await AR.sweepAutoRenewals();
  await AR.revokeConsent(n2.id, { by: "admin", reason: "admin_test" });
  const n2off = (await call("GET", "/api/billing/autorenew", n2.token)).body.offer;
  const n2g = await call("POST", "/api/billing/autorenew/consent", n2.token, { consentVersion: n2off.consentVersion, amountSar: n2off.amountSar });
  await makeDue(n2, 4); await AR.sweepAutoRenewals();
  const n3 = await consented("n3", 84); await AR.sweepAutoRenewals(); await makeDue(n3, 4);
  fake.mode = "failed"; await AR.sweepAutoRenewals(); fake.mode = "paid"; // محاولة خصم فاشلة ← retry، attempts = 1
  await call("POST", "/api/billing/autorenew/cancel", n3.token);
  /* الواقع أولاً: بعد محاولة فاشلة يصير الاشتراك past_due، فالرجوع نفسه يُرفض. ثم نفرض active لنختبر الحارس وحده
     (attempts = 0) — حالة مصطنعة تُعلَن كذلك، لا تُحسب دليلاً على الواقع. */
  const n3real = await (async () => { const o = (await call("GET", "/api/billing/autorenew", n3.token)).body; const sub = (await query(`SELECT status FROM subscriptions WHERE id = $1`, [n3.subId])).rows[0].status;
    const r = await call("POST", "/api/billing/autorenew/consent", n3.token, { consentVersion: AR.CONSENT_VERSION, amountSar: 29 }); return { sub, offer: o.offer ? "shown" : null, resume: r.status, error: r.body?.error }; })();
  M("N_member_after_attempt_real", n3real);
  await query(`UPDATE subscriptions SET status = 'active' WHERE id = $1`, [n3.subId]); // مصطنع: ليُقبل الرجوع فنختبر الحارس
  const n3off = (await call("GET", "/api/billing/autorenew", n3.token)).body.offer;
  const n3g = await call("POST", "/api/billing/autorenew/consent", n3.token, { consentVersion: n3off.consentVersion, amountSar: n3off.amountSar });
  await query(`UPDATE renewal_cycles SET next_attempt_at = now() - interval '1 minute' WHERE subscription_id = $1`, [n3.subId]);
  await AR.sweepAutoRenewals();
  const N = {
    card_replaced: { resume: n1g.status, cycles: n1end.map((c) => [c.status, c.last_error]), charges: chargesFor(n1.subId).length },
    admin_revoked: { resume: n2g.status, cycles: (await cycles(n2.subId)).map((c) => [c.status, c.last_error]), charges: chargesFor(n2.subId).length },
    member_after_attempt: { resume: n3g.status, cycles: (await cycles(n3.subId)).map((c) => [c.status, c.last_error, c.attempts]), charges: chargesFor(n3.subId).length },
  };
  for (const [k, v] of Object.entries(N)) M(`N_not_revived_${k}`, v);
  ok("ن 🔴 الرجوع لا يُحيي صفّاً ألغاه النظام (تغيّر البطاقة) أو الإدارة أو بدأ فيه خصم: يبقى cancelled، ولا إشعار ثانٍ ولا خصم في الفترة",
    n1g.status === 201 && n1end.length === 1 && n1end[0].status === "cancelled" && N.card_replaced.charges === 0
    && n2g.status === 201 && N.admin_revoked.cycles.length === 1 && N.admin_revoked.cycles[0][0] === "cancelled" && N.admin_revoked.charges === 0
    && n3g.status === 201 && N.member_after_attempt.cycles.length === 1 && N.member_after_attempt.cycles[0][0] === "cancelled" && N.member_after_attempt.charges === 1 /* المحاولة الفاشلة الأولى وحدها */);

  /* ===== ك) لا تجديد بلا موافقة ===== */
  const k1 = await withCard(await mkSub(await mkUser("k1"), 84));
  const k2 = await mkSub(await mkUser("k2"), 84);
  await AR.sweepAutoRenewals(); await makeDue(k1, 4); await makeDue(k2, 4); await AR.sweepAutoRenewals();
  M("K_no_consent", { withCardNoConsent: (await cycles(k1.subId)).length, noCard: (await cycles(k2.subId)).length, charges: chargesFor(k1.subId).length + chargesFor(k2.subId).length });
  ok("ك لا إشعار ولا خصم بلا موافقة (ببطاقة أو بلا بطاقة)", (await cycles(k1.subId)).length === 0 && (await cycles(k2.subId)).length === 0 && chargesFor(k1.subId).length + chargesFor(k2.subId).length === 0);

  /* ===== KANAF-ORD-0060: مشترك سارٍ بلا تجديد تلقائي يدفع بالبطاقة ← تُحفظ ويصير تلقائياً. ومن تجديده سارٍ: تمديد بلا عرض ===== */
  const r1 = await mkSub(await mkUser("r1"), 400);
  const cr1 = await embedded(r1);
  const wr1 = await webhook(cr1.body.invoiceId, { token: "token_r1" });
  const cr2 = await embedded(r1); const wr2 = await webhook(cr2.body.invoiceId, {});
  M("R_entitled_payment", { saveCard: cr1.body.payment.saveCard, outcome: wr1.outcome?.outcome, recorded: (await checkoutRow(cr1.body.invoiceId)).autorenew_outcome, mode: (await subOf(r1.subId)).renewal_mode, again: [cr2.body.autorenew, cr2.body.payment.saveCard, wr2.outcome?.outcome] });
  ok("§3-5 مشترك سارٍ بلا تجديد تلقائي يدفع ← يُعرض «يتجدد بـ» وتُحفظ البطاقة، وrenewal_activated، ويصير تلقائياً", cr1.body.autorenew?.renewalAmountSar === 29 && cr1.body.payment.saveCard === true
    && wr1.outcome?.outcome === "renewal_activated" && (await consents(r1.id)).filter((c) => !c.revoked).length === 1 && (await subOf(r1.subId)).renewal_mode === "automatic");
  ok("§3-5ب ومن تجديده التلقائي سارٍ على الباقة نفسها يدفع ← تمديد بلا عرض ولا حفظ، وموافقته كما هي", cr2.body.autorenew === null && cr2.body.payment.saveCard === false && wr2.outcome?.outcome === "renewal_activated" && (await consents(r1.id)).length === 1);

  /* 🔴 إشعار دفعة التجديد يحمل رمز البطاقة نفسها: لا يستبدلها ولا يسحب الموافقة، فتبقى الفترة التالية تتجدد. */
  const v1 = await consented("v1"); await AR.sweepAutoRenewals(); await makeDue(v1);
  const race = { ...fake, async chargeToken(a) { const w = await webhook(a.metadata.kanaf_invoice_id, { token: a.token, paymentId: "pay_race_v1" }); this.w = w; return { status: "paid", id: "pay_race_v1", amountHalalas: a.amountHalalas, currency: "SAR", brand: "visa", last4: "1111" }; } };
  setRenewalProviderForTests(race); await AR.sweepAutoRenewals(); setRenewalProviderForTests(fake);
  const v1p = await count(`SELECT count(*)::int n FROM payments WHERE user_id = $1 AND status = 'paid'`, [v1.id]);
  M("V_renewal_webhook_race", { outcome: race.w?.outcome?.outcome, cardSaved: race.w?.outcome?.cardSaved ?? null, consents: await consents(v1.id).then((x) => x.map((c) => c.revoked)), cycle: (await cycles(v1.subId))[0].status, payments: v1p });
  ok("V 🔴 الإشعار يسبق ردّ الخصم: دفعة واحدة، والدورة ناجحة، والموافقة والبطاقة كما هما", (await cycles(v1.subId))[0].status === "succeeded" && v1p === 1 && (await consents(v1.id)).every((c) => !c.revoked)
    && (await count(`SELECT count(*)::int n FROM payment_methods WHERE user_id = $1`, [v1.id])) === 1 && (await subOf(v1.subId)).renewal_mode === "automatic");

  /* إشعار بلا رمز ← يُقرأ من الدفعة نفسها لدى ميسر. وشكل طلب الخصم بالرمز كما في عقده. */
  const y1 = await mkUser("y1"); const cy1 = await embedded(y1); moPayments.pay_y1 = { id: "pay_y1", status: "paid", source: { type: "creditcard", company: "mada", number: "XXXX-4444", token: "token_y1" } };
  const wy1 = await webhook(cy1.body.invoiceId, { paymentId: "pay_y1" });
  ok("Y إشعار بلا رمز ← الرمز من GET /v1/payments/:id، والتجديد تلقائي", wy1.outcome?.cardSaved === true && wy1.outcome?.autorenew?.consent === true, JSON.stringify(wy1.outcome));
  setRenewalProviderForTests(null);
  const direct = await (await import("./billing/renewal-provider.js")).getRenewalProvider().chargeToken({ token: "token_y1", amountHalalas: 2900, currency: "SAR", idempotencyKey: "11111111-1111-4111-8111-111111111111", description: "تجديد", metadata: { kanaf_invoice_id: "x" } });
  setRenewalProviderForTests(fake);
  ok("Y2 طلب الخصم: token وcallback_url وgiven_id والمبلغ بالهللة، بلا بيانات بطاقة", direct.status === "paid" && lastCharge.source.type === "token" && lastCharge.source.token === "token_y1" && /^https:/.test(lastCharge.callback_url) && lastCharge.given_id && lastCharge.amount === 2900 && Object.keys(lastCharge.source).length === 2, JSON.stringify(lastCharge));

  /* ===== §2: تغيّر الباقة يُسقط موافقة الباقة السابقة ===== */
  const p1 = await consented("p1", 400);
  await query(`INSERT INTO subscription_plans (plan_key, name, price_sar, duration_days, features, is_active, display_order) VALUES ('o38_annual','سنوي اختبار',229,365,'{}',true,9) ON CONFLICT (plan_key) DO NOTHING`);
  const cp1 = await call("POST", "/api/payments/create-invoice", p1.token, { planId: "o38_annual", mode: "embedded" });
  const wp1 = await webhook(cp1.body.invoiceId, { amount: 22900 });
  const p1cs = await consents(p1.id);
  M("P_plan_change", { outcome: wp1.outcome?.outcome, consent: p1cs.map((c) => [c.revoked_by, c.revoke_reason]) });
  ok("§2 شراء باقة أخرى ← تُسحب موافقة الباقة السابقة (system/plan_changed) بدل تجديد الجديدة بمبلغ القديمة", wp1.outcome?.outcome === "renewal_activated" && p1cs[0].revoke_reason === "plan_changed");

  /* ===== ف) إعادة استعمال الفاتورة المعلّقة، والسلة المتروكة ===== */
  const f1 = await mkUser("f1");
  const fa = await embedded(f1), fb = await embedded(f1);
  const fh = await call("POST", "/api/payments/create-invoice", f1.token, { planId: "monthly" }); // المستضاف
  const fh2 = await call("POST", "/api/payments/create-invoice", f1.token, { planId: "monthly" });
  const fc = await embedded(f1);
  process.env.AUTORENEW_ENABLED = "0";
  const fd = await embedded(f1); // تغيّر العرض (لا حفظ بطاقة ولا نصّ) ← لا يُعاد ما عُرض بشروط أخرى
  process.env.AUTORENEW_ENABLED = "1";
  const f2 = await mkUser("f2"); const f2c = await embedded(f2);
  const f3 = await mkUser("f3"); const f3c = await embedded(f3); await webhook(f3c.body.invoiceId, { token: "token_f3" });
  await query(`UPDATE invoices SET created_at = now() - interval '30 minutes' WHERE user_id = ANY($1::uuid[])`, [[f2.id, f3.id]]);
  const ab = async (u) => (await query(`SELECT count(*)::int n FROM invoices i JOIN users u ON u.id = i.user_id WHERE i.user_id = $1 AND u.deleted_at IS NULL AND ${abandonedWhere("i")} AND NOT ${purchasedLaterSql("i")}`, [u.id])).rows[0].n;
  const F = { embeddedTwice: [fa.status, fb.status, fa.body.invoiceId === fb.body.invoiceId, fb.body.reused], hostedAfterEmbedded: [fh.status, fh.body.invoiceId !== fa.body.invoiceId, !!fh.body.checkoutUrl],
    hostedTwice: [fh2.status, fh2.body.reused, fh2.body.invoiceId === fh.body.invoiceId], embeddedAfterHosted: [fc.status, fc.body.invoiceId === fa.body.invoiceId],
    offerChanged: [fd.status, fd.body.invoiceId !== fa.body.invoiceId, fd.body.payment?.saveCard], abandoned_startedNotPaid: await ab(f2), abandoned_paid: await ab(f3) };
  M("F_reuse_and_abandoned", F);
  ok("ف 🔴 إعادة الاستعمال في كل وضع على حدة (المضمَّن يعيد فاتورته بالعرض نفسه، والمستضاف كما كان، ولا يعيد أحدهما فاتورة الآخر)؛ ومن بدأ ولم يدفع «سلة متروكة» ومن دفع ليس منهم",
    fa.status === 201 && fb.status === 200 && fb.body.reused === true && fa.body.invoiceId === fb.body.invoiceId
    && fh.status === 201 && fh.body.invoiceId !== fa.body.invoiceId && fh2.body.reused === true && fh2.body.invoiceId === fh.body.invoiceId
    && fc.status === 200 && fc.body.invoiceId === fa.body.invoiceId && fd.status === 201 && fd.body.invoiceId !== fa.body.invoiceId && fd.body.payment.saveCard === false
    && F.abandoned_startedNotPaid === 1 && F.abandoned_paid === 0);

  /* ===== إعداد المفتاح العلني ===== */
  const z1 = await mkUser("z1");
  delete process.env.PAYMENT_PUBLISHABLE_KEY; const za = await embedded(z1);
  process.env.PAYMENT_PUBLISHABLE_KEY = "pk_live_mismatch"; const zb = await embedded(z1);
  process.env.PAYMENT_PUBLISHABLE_KEY = "pk_test_ord38localonly";
  const zInv = (await query(`SELECT count(*)::int n FROM invoices WHERE user_id = $1`, [z1.id])).rows[0].n;
  /* المفتاح من اللوحة (التكاملات ← ميسر) يفتح الدفع بلا متغيّر بيئة، وحذفه يغلقه. */
  delete process.env.PAYMENT_PUBLISHABLE_KEY;
  const { encryptSecret } = await import("./integrations/crypto.js"); const { publishableKeyProblem } = await import("./payments/publishable-key.js");
  const sealed = encryptSecret("pk_test_frompanel");
  const { rows: [zAdmin] } = await query(`INSERT INTO admin_users (name,email,password_hash,role) VALUES ('z','z-pk@kanaf.test','x','owner') RETURNING id`);
  await query(`INSERT INTO integration_credentials (service, key_name, ciphertext, iv, auth_tag, last4, updated_by) VALUES ('moyasar','publishable_key',$1,$2,$3,'anel',$4)`, [sealed.ciphertext, sealed.iv, sealed.authTag, zAdmin.id]);
  const zc = await embedded(z1); const zs = (await call("GET", "/api/billing/autorenew", z1.token)).body.checkoutSavesCard;
  await query(`DELETE FROM integration_credentials WHERE service = 'moyasar'`);
  const zd = await embedded(z1); const zs2 = (await call("GET", "/api/billing/autorenew", z1.token)).body.checkoutSavesCard;
  process.env.PAYMENT_PUBLISHABLE_KEY = "pk_test_ord38localonly";
  M("Z_config", { missing: [za.status, za.body.error], modeMismatch: [zb.status, zb.body.error], invoicesCreated: zInv, panel: [zc.status, zs], removed: [zd.status, zs2] });
  ok("Z بلا مفتاح عام ← 409 embedded_unavailable (يفتح التطبيق صفحة ميسر)، وبوضع يخالف السري ← 503، وكلاهما قبل إنشاء أي فاتورة", za.status === 409 && zb.status === 503 && za.body.error === "embedded_unavailable" && zb.body.error === "embedded_unavailable" && zInv === 0);
  ok("Z2 المفتاح المحفوظ في اللوحة يفتح الدفع بالبطاقة فوراً، وحذفه يعيده إلى صفحة ميسر", zc.status === 201 && zc.body.payment.publishableKey === "pk_test_frompanel" && zs === true && zd.status === 409 && zs2 === false);
  ok("Z3 يُرفض السري، وما ليس مفتاحاً، والوضع المخالف", publishableKeyProblem("sk_" + "live_x") === "publishable_key_is_secret" && publishableKeyProblem("abc") === "publishable_key_invalid" && publishableKeyProblem("pk_test_a", "sk_" + "live_b") === "publishable_key_mode_mismatch" && publishableKeyProblem("pk_live_a", "sk_" + "live_b") === null);

  /* ===== 🔴 لا بيانات بطاقة في القاعدة ===== */
  const dump = JSON.stringify((await query(`SELECT payload FROM webhook_events`)).rows) + JSON.stringify((await query(`SELECT * FROM invoice_checkouts`)).rows);
  ok("🔴 لا رمز بطاقة بنصّ صريح في سجل الأحداث ولا في invoice_checkouts", !/token_s1_SECRET|token_f3/.test(dump));
} catch (e) { R.push(["!! stopped", false]); out("FAIL  !! stopped: " + String(e?.stack || e).slice(0, 600)); }

let pass = 0, fail = 0;
for (const [, c] of R) c ? pass++ : fail++;
out(`\n  ${pass} ناجح، ${fail} فاشل`);
server.close(); await sink.close?.(); await pool.end();
process.exit(fail ? 1 : 0);

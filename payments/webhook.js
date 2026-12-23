import { withTransaction } from "../db/pool.js";
import { isGenuineWebhook, HANDLED_WEBHOOK_EVENTS, fetchPayment } from "./moyasar.js";
import { verifyPaymentEvent, verifyRefundEvent, providerRefundedTotal, recordHold, resolveHoldsFor, providerVerifyEnabled, fetchProviderPayment, receivedSummary } from "./verify.js";
import { generateAndStoreInvoice } from "../invoicing/generate.js";
import { withDocumentSlot } from "../invoicing/slot.js";
import { recordRefund, issueCreditNoteDocument, releaseStaleRefundHolds } from "./refund.js";
import { kickQoyod } from "../integrations/qoyod.js";
import { activateOrExtendSubscription, markPastDueIfEntitled } from "../billing/subscription.js";
import { getBillingSettings } from "../billing/config.js";
import { captureCardAfterPayment } from "../billing/payment-methods.js";
import { autoConsentAfterPayment } from "../billing/checkout.js";
import { serverError } from "../ops/http-errors.js";
import { queueSubscriptionConfirmation } from "../notifications/subscription-confirmation.js";

/* ============================================================
   معالج الـWebhook — المكان الوحيد الذي تتغيّر فيه الحالة المالية

   خمس مشاكل حقيقية في النسخة السابقة، كل واحدة منها كانت تكلّف
   مالاً أو تمنع وصوله:

   1. 🔴 الدفع الناجح بعد الفاشل كان يُتجاهَل.
      الحماية من التكرار كانت: «إذا كانت الفاتورة paid أو failed
      فتجاهل». لكن الفشل ثم إعادة المحاولة على نفس رابط الدفع سيناريو
      عادي جداً — البطاقة تُرفض، فيعيد العميل المحاولة وينجح. الفاتورة
      صارت failed عند المحاولة الأولى، فيُرفض payment_paid التالي
      بوصفه «مكرراً». العميل يُخصم منه ولا يُفعَّل اشتراكه، ولا شيء
      في السجل يقول إن ذلك حدث.
      الإصلاح: مرساة منع التكرار صارت **الدفعة** لا الفاتورة. سؤال
      «هل رأيت هذه الدفعة؟» غير سؤال «هل هذه الفاتورة مدفوعة؟».

   2. 🔴 حدث متأخر كان يقدر يخفض حالة صحيحة.
      payment_failed لمحاولة قديمة يصل بعد payment_paid لمحاولة
      ناجحة (وارد جداً مع إعادة المحاولة عند المزوّد) كان يحوّل
      فاتورة مدفوعة إلى فاشلة. الآن الانتقالات في اتجاه واحد: ما
      دُفع لا يُنزع بحدث أقدم.

   3. 🔴 لا سجل أحداث إطلاقاً.
      حدث فشلت معالجته كان يختفي مع سطر في stdout. لا طريقة لمعرفة
      ماذا وصل، ولا لإعادة تشغيله. الآن كل حدث موثّق مع حمولته
      وعدد محاولاته ونتيجته، وقابل لإعادة التشغيل من اللوحة.

   4. 🔴 الاسترداد الجزئي غير مدعوم أصلاً.
      كان الاسترداد إما كل شيء أو لا شيء، وكان يُلغي الوصول دائماً.

   5. 🔴 الأحداث المسجَّلة لدى المزوّد لا تشمل الاسترداد
      (انظر payments/register_webhook.js) — فمعالج الاسترداد لم يكن
      ليُستدعى في الإنتاج مهما كان صحيحاً.

   ⚠️ ملاحظة أمنية على السجل: الحمولة تُخزَّن بعد نزع secret_token.
   وحدث بتوقيع غير صالح **لا يُكتب في الجدول إطلاقاً** — يُرفض قبل
   أي كتابة. غير ذلك يعني أن أي شخص على الإنترنت يقدر ينفخ جدولاً
   نقرؤه من اللوحة، بمجرد إرسال طلبات لعنوان معروف.
   ============================================================ */

/** ينزع السر من الحمولة قبل تخزينها. جدول السجلات ليس مخزن أسرار. */
function sanitizePayload(body) {
  if (!body || typeof body !== "object") return {};
  const { secret_token, ...rest } = body;
  /* KANAF-ORD-0038: رمز البطاقة المحفوظة (data.source.token) يُخصم به بلا حضور العميل — مكانه payment_methods
     مشفّراً وحده، لا نصّاً صريحاً في سجل الأحداث (ولا في «الحمولة الخام» في اللوحة). المعالجة الأولى تقرأ الحدث
     الوارد نفسه لا المحفوظ؛ وإعادة التشغيل من اللوحة لا تحفظ بطاقة (لا رمز في المحفوظ). */
  if (rest.data?.source?.token) rest.data = { ...rest.data, source: { ...rest.data.source, token: "[redacted]" } };
  return rest;
}

/** الهللات → ريالات. Moyasar يتعامل بأصغر وحدة دائماً. */
function halalasToSar(halalas) {
  const n = Number(halalas);
  return Number.isFinite(n) ? Number((n / 100).toFixed(2)) : 0;
}

/**
 * مفتاح منع التكرار.
 *
 * الأفضل دائماً معرّف الحدث نفسه — إعادة تسليم نفس الحدث من المزوّد
 * تحمل نفس المعرّف. وإن غاب (حمولة قديمة أو مزوّد مختلف مستقبلاً)
 * نبني مفتاحاً مركّباً من النوع ومعرّف الكائن وحالته، وهو أضعف
 * قليلاً لكنه يظل يمنع التسليم المكرر الحقيقي.
 */
function buildDedupKey(body) {
  const provider = "moyasar";
  if (body?.id) return `${provider}:evt:${body.id}`;
  const type = body?.type || "unknown";
  const objectId = body?.data?.id || "unknown";
  const objectStatus = body?.data?.status || "";
  // إجمالي المسترد من المصدر الموحد (refunded الموثق أو refunded_amount البديل) — COR-02
  const rt = providerRefundedTotal(body?.data);
  const refunded = rt.ok ? rt.halalas : (body?.data?.refunded ?? body?.data?.refunded_amount ?? "");
  return `${provider}:${type}:${objectId}:${objectStatus}:${refunded}`;
}

/* ربط الحدث بالفاتورة صار في payments/verify.js (resolveInvoice): الطرق الثلاث تُحل كلها ويُكشف تعارضها
   بدل أخذ أول تطابق (KANAF-ORD-0003 N-02). */

/**
 * يسجّل صف الدفعة أو يحدّثه.
 *
 * يعيد { payment, alreadyTerminal } — و`alreadyTerminal` هو مرساة
 * منع التكرار الحقيقية: دفعة مسجّلة كـpaid لا تُفعّل اشتراكاً مرة
 * ثانية مهما تكرر الحدث أو تعدّدت مساراته.
 */
async function upsertPayment(client, { invoice, providerPayment, status }) {
  const providerPaymentId = providerPayment.id;
  /* حدث «مدفوع» وصل هنا بعد verifyPaymentEvent: مبلغه مطابق للمتوقع بالهللة. حدث الفشل لا ينقل
     مالاً؛ مبلغه يُسجَّل إن كان صالحاً وإلا مبلغ الفاتورة المحلي (للعرض فقط، بلا استحقاق). */
  const validHalalas = typeof providerPayment.amount === "number" && Number.isInteger(providerPayment.amount) && providerPayment.amount > 0;
  const amountSar = validHalalas ? halalasToSar(providerPayment.amount) : Number(invoice.amount_sar);

  const { rows: existingRows } = await client.query(
    `SELECT id, status, amount, refunded_amount FROM payments
     WHERE provider = 'moyasar' AND provider_payment_id = $1 FOR UPDATE`,
    [providerPaymentId]
  );
  const existing = existingRows[0];

  // الحالات النهائية لا تُنزع بحدث لاحق. هذا ما يجعل الحدث المتأخر
  // غير المرتّب غير ضار: يُسجَّل ويُتجاهل أثره، لا يقلب حالة صحيحة.
  const TERMINAL = ["paid", "refunded", "partially_refunded"];
  if (existing && TERMINAL.includes(existing.status)) {
    return { payment: existing, alreadyTerminal: true };
  }

  const source = providerPayment.source || {};
  const failureReason =
    status === "failed"
      ? (source.message || providerPayment.description || "رفض من بوابة الدفع")
      : null;

  if (existing) {
    const { rows } = await client.query(
      `UPDATE payments
       SET status = $1, method = $2, card_brand = $3, card_last4 = $4,
           failure_reason = $5, amount = $6,
           captured_at = CASE WHEN $1 = 'paid' THEN now() ELSE captured_at END,
           updated_at = now()
       WHERE id = $7
       RETURNING id, status, amount, refunded_amount`,
      [status, source.type || null, source.company || source.brand || null,
       source.number ? String(source.number).slice(-4) : null,
       failureReason, amountSar, existing.id]
    );
    return { payment: rows[0], alreadyTerminal: false };
  }

  const settings = await getBillingSettings(client);
  const { rows } = await client.query(
    `INSERT INTO payments
       (user_id, invoice_id, provider, provider_payment_id, amount, currency,
        method, card_brand, card_last4, status, failure_reason, captured_at)
     VALUES ($1, $2, 'moyasar', $3, $4, $5, $6, $7, $8, $9, $10,
             CASE WHEN $9 = 'paid' THEN now() ELSE NULL END)
     RETURNING id, status, amount, refunded_amount`,
    [
      invoice.user_id, invoice.id, providerPaymentId, amountSar,
      /^[A-Z]{3}$/.test(String(providerPayment.currency || "")) ? providerPayment.currency : settings.currency,
      source.type || null, source.company || source.brand || null,
      source.number ? String(source.number).slice(-4) : null,
      status, failureReason,
    ]
  );
  return { payment: rows[0], alreadyTerminal: false };
}

/* ------------------------------------------------------------
   معالجات الأحداث — كل واحد يعمل داخل معاملة واحدة
   ------------------------------------------------------------ */

/* نتيجة «معلّق»: حدث لم يُقبل — يُحفظ للفحص بلا تفعيل ولا وثيقة ولا استرداد (N-02). */
async function heldOutcome(client, v, ctx, eventType, providerPayment) {
  const holdId = await recordHold(client, {
    reason: v.reason, source: ctx.source || "webhook", eventType, webhookEventId: ctx.webhookEventId || null,
    data: providerPayment, invoice: v.invoice || null, expected: v.expected || null, received: v.received || receivedSummary(providerPayment),
  });
  return { outcome: `held:${v.reason}`, held: true, holdReason: v.reason, holdId, invoiceId: v.invoice?.id || null };
}

async function handlePaymentPaid(client, providerPayment, ctx = {}) {
  const settings0 = await getBillingSettings(client);
  const v = await verifyPaymentEvent(client, { eventType: "payment_paid", data: providerPayment, currency: settings0.currency, provider: ctx.provider || null });
  if (v.unmatched) return { outcome: "unmatched_invoice" };
  if (v.hold) return heldOutcome(client, v, ctx, "payment_paid", providerPayment);
  if (v.duplicate) {
    await resolveHoldsFor(client, providerPayment.id, { by: ctx.source || "webhook", outcome: "payment_already_recorded" });
    return {
      outcome: "payment_already_recorded",
      invoiceId: v.invoice.id,
      invoiceNumber: v.invoice.zatca_invoice_number || null,
      needsInvoiceDocument: v.invoice.status === "paid" && !v.invoice.zatca_invoice_number,
    };
  }
  const invoice = v.invoice;

  const { payment, alreadyTerminal } = await upsertPayment(client, {
    invoice, providerPayment, status: "paid",
  });
  if (alreadyTerminal) {
    /* الدفعة مسجّلة من قبل، فلا نلمس المال. لكن قد تكون الفاتورة
       الضريبية لم تصدر (فشل مستند سابق) — وإعادة التشغيل يجب أن
       تصلح ذلك، لا أن تتوقف عند "مسجّلة أصلاً" وتترك فاتورة مدفوعة
       بلا رقم قانوني إلى الأبد. */
    return {
      outcome: "payment_already_recorded",
      invoiceId: invoice.id,
      invoiceNumber: invoice.zatca_invoice_number || null,
      needsInvoiceDocument: invoice.status === "paid" && !invoice.zatca_invoice_number,
    };
  }

  // الفاتورة تُرفع إلى paid حتى لو كانت failed — وهذا جوهر الإصلاح:
  // محاولة فاشلة سابقة لا تُغلق الفاتورة أمام محاولة ناجحة لاحقة.
  await client.query(
    `UPDATE invoices SET status = 'paid', provider_payment_id = $1, updated_at = now() WHERE id = $2`,
    [providerPayment.id, invoice.id]
  );

  const { rows: planRows } = await client.query(
    `SELECT plan_key, name, duration_days, price_sar FROM subscription_plans WHERE plan_key = $1`,
    [invoice.plan_id]
  );
  const plan = planRows[0];
  if (!plan) {
    // الدفع مسجَّل والفاتورة مدفوعة — لكن لا يمكن تفعيل اشتراك
    // لباقة محذوفة. لا نُسقط المال، نضع الحالة تحت التسوية اليدوية
    // بنتيجة صريحة تظهر في سجل الأحداث.
    return { outcome: "paid_but_unknown_plan_needs_reconciliation", invoiceId: invoice.id, paymentId: payment.id };
  }

  const settings = await getBillingSettings(client);
  const activation = await activateOrExtendSubscription(client, {
    userId: invoice.user_id,
    planKey: plan.plan_key,
    planName: plan.name,
    durationDays: plan.duration_days,
    priceSar: invoice.amount_sar,
    currency: settings.currency,
    invoiceId: invoice.id,
    paymentId: payment.id,
  });
  await resolveHoldsFor(client, providerPayment.id, { by: ctx.source || "webhook", outcome: activation.isRenewal ? "renewal_activated" : "subscription_activated" });

  /* --------------------------------------------------------
     🔴 الفاتورة الضريبية **لا** تُولَّد هنا. كانت تُولَّد داخل هذه
     المعاملة بالضبط، وأسقطت أول دفعة حقيقية على الإنتاج.

     ما حدث: nextval على تسلسل الأرقام فشل بـ
     «permission denied for sequence» (التسلسل مملوك للمستخدم
     الفائق، والتطبيق يتصل بمستخدم آخر). التقط try/catch الخطأ
     وأكمل التنفيذ — لكن PostgreSQL كان قد وضع المعاملة في حالة
     مُجهَضة عند أول عبارة فاشلة، و COMMIT على معاملة مُجهَضة
     **ينجح ظاهرياً وينفّذ ROLLBACK فعلياً**، بلا خطأ يُرفع.

     فضاع كل شيء: الدفعة، وحالة الفاتورة، والاشتراك — بينما سجل
     الأحداث يقول "processed" ويعطي معرّفات لصفوف لم تعد موجودة.
     العميل دفع، والنظام يظن أنه نجح، ولا أثر لشيء.

     الدرس: **لا يجوز التقاط خطأ داخل معاملة ثم الاستمرار.** أي
     خطأ من قاعدة البيانات يُجهض المعاملة كلها، فالالتقاط لا يعزل
     شيئاً — يخفي الانهيار فقط.

     الإصلاح: تلتزم هذه المعاملة بالمال وحده (دفعة + فاتورة
     مدفوعة + اشتراك). وإصدار المستند يجري في معاملة مستقلة بعد
     التثبيت، فيتحقق المقصود الأصلي فعلياً: فشل المستند لا يمسّ
     اشتراكاً دفع العميل ثمنه.
     -------------------------------------------------------- */
  return {
    outcome: activation.isRenewal ? "renewal_activated" : "subscription_activated",
    invoiceId: invoice.id,
    paymentId: payment.id,
    subscriptionId: activation.subscriptionId,
    invoiceNumber: invoice.zatca_invoice_number || null,
    // يقرؤه المُنادي بعد نجاح المعاملة — انظر issueInvoiceDocument.
    needsInvoiceDocument: !invoice.zatca_invoice_number,
  };
}

async function handlePaymentFailed(client, providerPayment, ctx = {}) {
  const v = await verifyPaymentEvent(client, { eventType: "payment_failed", data: providerPayment });
  if (v.unmatched) return { outcome: "unmatched_invoice" };
  if (v.hold) return heldOutcome(client, v, ctx, "payment_failed", providerPayment);
  const invoice = v.invoice;

  const { payment, alreadyTerminal } = await upsertPayment(client, {
    invoice, providerPayment, status: "failed",
  });
  if (alreadyTerminal) {
    // هذه هي الحماية من الأحداث خارج الترتيب: فشل محاولة قديمة يصل
    // بعد نجاح محاولة أحدث. يُسجَّل، ولا يُنقص شيئاً.
    return { outcome: "ignored_out_of_order_after_success", invoiceId: invoice.id };
  }

  // الفاتورة تُعلَّم فاشلة فقط إن كانت ما تزال معلّقة. فاتورة مدفوعة
  // لا تعود فاشلة أبداً.
  await client.query(
    `UPDATE invoices SET status = 'failed', provider_payment_id = $1, updated_at = now()
     WHERE id = $2 AND status = 'pending'`,
    [providerPayment.id, invoice.id]
  );

  // متعثّر السداد ينطبق فقط على من له اشتراك ساري المفعول — أي أن
  // هذه كانت دفعة تجديد. أول دفعة فاشلة لمستخدم جديد لا تنشئ
  // اشتراكاً بلا أساس مالي.
  const pastDueId = await markPastDueIfEntitled(client, invoice.user_id);

  return {
    outcome: pastDueId ? "renewal_failed_marked_past_due" : "payment_failed_no_entitlement_granted",
    invoiceId: invoice.id,
    paymentId: payment.id,
  };
}

async function handlePaymentRefunded(client, providerPayment, eventId, ctx = {}) {
  const { rows: paymentRows } = await client.query(
    `SELECT id, user_id, invoice_id, subscription_id, amount, refunded_amount, status
     FROM payments WHERE provider = 'moyasar' AND provider_payment_id = $1 FOR UPDATE`,
    [providerPayment.id]
  );
  const payment = paymentRows[0];
  if (!payment) return { outcome: "unmatched_payment" };
  /* N-02: الإجمالي المسترد الغائب كان يُعامَل استرداداً كاملاً (Number(payment.amount)). الآن يُعلَّق
     الحدث: قيمة مفقودة لا تتحول إلى مبلغ. والإجمالي يجب أن يكون صحيحاً غير سالب ولا يتجاوز الدفعة. */
  const { rows: payCur } = await client.query(`SELECT currency FROM payments WHERE id = $1`, [payment.id]);
  const rv = verifyRefundEvent({ ...payment, currency: payCur[0]?.currency }, providerPayment);
  if (rv.hold) return heldOutcome(client, { ...rv, invoice: payment.invoice_id ? { id: payment.invoice_id } : null }, ctx, "payment_refunded", providerPayment);

  // المزوّد يرسل **إجمالي** المبلغ المسترد على الدفعة، لا الفرق.
  // الطرح هو ما يجعل هذا المسار صحيحاً مع الاسترداد الجزئي المتعدد
  // وآمناً تماماً أمام التسليم المكرر في آن واحد: الحدث المكرر
  // يعطي فرقاً صفراً فلا يفعل شيئاً.
  const providerTotalRefunded = halalasToSar(rv.totalHalalas);
  const delta = Number((providerTotalRefunded - Number(payment.refunded_amount)).toFixed(2));

  /* حدث استرداد سليم يحل حجوزات الاسترداد المفتوحة لهذه الدفعة (ومنها ما حُجز قبل COR-02 لأن الحقل
     الموثق refunded لم يكن يُقرأ) — يحدث في كل منفذ: webhook، replay، reconcile، recheck. */
  const refundHoldsResolved = await resolveHoldsFor(client, providerPayment.id, { by: ctx.source || "webhook", outcome: "refund_verified" }, "payment_refunded");
  if (delta <= 0) {
    // الإجمالي مسجَّل كاملاً — حجز معلّق قديم لا يمثّل مالاً إضافياً (R15-11).
    const released = await releaseStaleRefundHolds(client, payment.id, providerTotalRefunded);
    return { outcome: "refund_already_recorded", paymentId: payment.id, ...(released ? { releasedHolds: released } : {}), ...(refundHoldsResolved ? { refundHoldsResolved } : {}) };
  }

  const result = await recordRefund(client, {
    payment,
    amountSar: delta,
    totalRefundedSar: providerTotalRefunded,
    reason: "استرداد عبر بوابة الدفع",
    initiatedBy: "provider",
    providerRefundId: eventId || null,
  });
  await releaseStaleRefundHolds(client, payment.id, providerTotalRefunded);

  return {
    outcome: result.kind === "full" ? "refunded_full" : "refunded_partial",
    paymentId: payment.id,
    creditNoteNumber: result.creditNoteNumber || null,
    refundedTotal: providerTotalRefunded,
    ...(refundHoldsResolved ? { refundHoldsResolved } : {}),
    // يُصدره المُنادي بعد تثبيت المعاملة، لا داخلها.
    refundId: result.refundId || null,
    needsCreditNote: Boolean(result.needsCreditNote),
  };
}

async function handlePaymentVoided(client, providerPayment, ctx = {}) {
  const v = await verifyPaymentEvent(client, { eventType: "payment_voided", data: providerPayment });
  if (v.unmatched) return { outcome: "unmatched_invoice" };
  if (v.hold) return heldOutcome(client, v, ctx, "payment_voided", providerPayment);
  const invoice = v.invoice;

  const { payment, alreadyTerminal } = await upsertPayment(client, {
    invoice, providerPayment, status: "voided",
  });
  if (alreadyTerminal) return { outcome: "ignored_out_of_order_after_success", invoiceId: invoice.id };

  await client.query(
    `UPDATE invoices SET status = 'failed', updated_at = now() WHERE id = $1 AND status = 'pending'`,
    [invoice.id]
  );
  return { outcome: "payment_voided", invoiceId: invoice.id, paymentId: payment.id };
}

/**
 * يُصدر الفاتورة الضريبية لفاتورة مدفوعة، **في معاملة مستقلة**.
 *
 * يُنادى بعد نجاح معاملة الدفع وتثبيتها. فشله هنا لا يمسّ الدفعة
 * ولا الاشتراك — وهذا هو المقصود الذي فشل تنفيذه من قبل حين كان
 * التوليد داخل نفس المعاملة.
 *
 * يعيد رقم الفاتورة عند النجاح، و null عند الفشل. والفاتورة
 * المدفوعة بلا رقم تظهر في تقرير التكامل تحت
 * paid_invoice_without_tax_number، وتُعاد محاولتها من زر
 * «إعادة توليد» في صفحة الفواتير.
 */
export async function issueInvoiceDocument(invoiceId) {
  if (!invoiceId) return null;
  try {
    // X09: البوابة قبل المعاملة — المنتظر لا يمسك اتصالاً من المجمّع
    return await withDocumentSlot(() => withTransaction(async (client) => {
      const { rows } = await client.query(
        `SELECT i.id, i.user_id, i.plan_id, i.amount_sar, i.zatca_invoice_number,
                u.name AS user_name, u.email AS user_email,
                ss.current_period_start, s.current_period_end, ss.billing_cycle
         FROM invoices i
         JOIN users u ON u.id = i.user_id
         LEFT JOIN subscriptions s ON s.id = i.subscription_id
         LEFT JOIN subscription_state ss ON ss.subscription_id = s.id
         WHERE i.id = $1 AND i.status IN ('paid', 'refunded')
         FOR UPDATE OF i`,
        [invoiceId]
      );
      const invoice = rows[0];
      if (!invoice) return null;
      if (invoice.zatca_invoice_number) return invoice.zatca_invoice_number;

      const { rows: planRows } = await client.query(
        `SELECT plan_key, name FROM subscription_plans WHERE plan_key = $1`, [invoice.plan_id]
      );

      const generated = await generateAndStoreInvoice({
        invoiceId: invoice.id,
        userId: invoice.user_id,
        planName: planRows[0]?.name || invoice.plan_id,
        planKey: planRows[0]?.plan_key || invoice.plan_id,
        totalSar: invoice.amount_sar,
        buyerEmail: invoice.user_email,
        buyerName: invoice.user_name,
        billingCycle: invoice.billing_cycle,
        periodStart: invoice.current_period_start,
        periodEnd: invoice.current_period_end,
      }, client);

      return generated?.invoiceNumber || null;
    }));
  } catch (err) {
    console.error(
      `[invoice] تعذّر إصدار الفاتورة الضريبية للفاتورة ${invoiceId}. ` +
      `الدفعة والاشتراك سليمان ولم يتأثرا. السبب:`, err
    );
    return null;
  }
}

/* ------------------------------------------------------------
   الموزّع
   ------------------------------------------------------------ */

/* ctx: { source: 'webhook'|'replay'|'reconcile'|'recheck', webhookEventId, provider }
   provider = بيانات المزوّد المقروءة خارج المعاملة (عند تفعيل التحقق منه)؛ تُطابَق تحت القفل. */
export async function processWebhookEvent(client, { eventType, body, ctx = {} }) {
  const providerPayment = body?.data || {};
  switch (eventType) {
    case "payment_paid":     return handlePaymentPaid(client, providerPayment, ctx);
    case "payment_failed":   return handlePaymentFailed(client, providerPayment, ctx);
    case "payment_refunded": return handlePaymentRefunded(client, providerPayment, body?.id, ctx);
    case "payment_voided":   return handlePaymentVoided(client, providerPayment, ctx);
    default:
      return { outcome: `unhandled_event_type:${eventType}` };
  }
}

/* نتائج تُسجَّل ignored: لا أثر مالي جديد (تكرار صحيح، عدم ربط، حدث متأخر) أو معلّق للفحص. */
const IGNORED_OUTCOMES = [
  "unmatched_invoice", "unmatched_payment", "payment_already_recorded",
  "refund_already_recorded", "ignored_out_of_order_after_success",
];

/**
 * المنافذ الثلاثة (webhook، replay، reconcile/recheck) تمر من هنا — KANAF-ORD-0003 N-02/ج.
 * 1) تحقق المزوّد إن فُعّل (KANAF_PAYMENT_PROVIDER_VERIFY=1): قراءة خارج أي معاملة وبلا قفل، بمهلة
 *    ومحاولتين. تعذّره ← معلّق مؤقت (verification_unavailable)، لا سقوط إلى الثقة بالحمولة.
 * 2) المعالجة تحت القفل في معاملة المال، والتحقق المحلي يعاد فيها دائماً (والمزوّد إن قُرئ).
 * 3) المستند بعد التثبيت (كما كان). النتائج الخمس: معلّق لعدم المطابقة؛ معلّق مؤقت؛ عولج؛ تكرار صحيح
 *    بلا أثر مالي؛ عولج ولم يصدر المستند (documentIssued=false — يُستكمل بالإعادة أو زر إعادة التوليد).
 * providerData: بيانات مزوّد قُرئت سلفاً (reconcile) — تُستعمل بدل قراءة ثانية.
 */
export async function settlePaymentEvent({ eventType, body, source, webhookEventId = null, providerData = null }) {
  let provider = providerData;
  if (!provider && eventType === "payment_paid" && providerVerifyEnabled() && body?.data?.id) {
    const f = await fetchProviderPayment(fetchPayment, body.data.id);
    if (!f.ok) {
      const holdId = await withTransaction((c) => recordHold(c, {
        kind: "verification_unavailable", reason: "provider_unverified", source, eventType, webhookEventId,
        data: body.data, received: { ...receivedSummary(body.data), provider_error: f.error },
      }));
      return { result: { outcome: "held:provider_unverified", held: true, temporary: true, holdReason: "provider_unverified", holdId }, eventStatus: "failed" };
    }
    provider = f.data;
  }
  const result = await withTransaction((client) => processWebhookEvent(client, { eventType, body, ctx: { source, webhookEventId, provider } }));
  // بعد التثبيت لا قبله: إصدار المستند لا يشارك معاملة المال.
  if (result.needsInvoiceDocument) {
    result.invoiceNumber = await issueInvoiceDocument(result.invoiceId);
    result.documentIssued = Boolean(result.invoiceNumber);
    delete result.needsInvoiceDocument;
    if (result.invoiceNumber) kickQoyod(result.invoiceId); // KANAF-ORD-0056 — لا يُنتظر ولا يرمي
  }
  /* KANAF-ORD-0013 §7.1: رمز البطاقة (إن طلب التطبيق حفظها) يُحفظ بعد تثبيت المال، في معاملته
     المستقلة، ولا يرمي. خلف AUTORENEW_ENABLED — معطَّل = لا شيء يُحفظ. */
  if (eventType === "payment_paid" && (result.outcome === "subscription_activated" || result.outcome === "renewal_activated")) {
    const card = await captureCardAfterPayment(result.invoiceId, body?.data);
    if (card.saved) result.cardSaved = true;
    result.autorenew = await autoConsentAfterPayment(result, card); // KANAF-ORD-0038 §3 — لا يرمي، ولا موافقة عند التجديد
  }
  /* KANAF-ORD-0035/6: بريد تأكيد الاشتراك — اشتراك جديد وحده (لا renewal_activated)، بعد تثبيت المال
     وبعد محاولة إصدار الفاتورة. لا يُنتظر ولا يرمي: فشله لا يُفشل التفعيل ولا يؤخّر الردّ.
     منع التكرار مرساته الدفعة (notifications/subscription-confirmation.js). */
  if (eventType === "payment_paid" && result.outcome === "subscription_activated") queueSubscriptionConfirmation(result);
  if (result.needsCreditNote) {
    result.creditNoteNumber = await issueCreditNoteDocument(result.refundId);
    delete result.needsCreditNote;
  }
  const eventStatus = result.held || IGNORED_OUTCOMES.includes(result.outcome) ? "ignored" : "processed";
  return { result, eventStatus };
}

/**
 * نقطة الدخول من Express.
 *
 * عقد الردود مع المزوّد، وهو مقصود بدقة:
 *   • 401 — توقيع غير صالح. لا كتابة، ولا إعادة محاولة مفيدة.
 *   • 200 — استُلم وعولج، أو استُلم وتُجوهل بوعي (نوع غير مدعوم،
 *           فاتورة غير معروفة، تكرار). كلها ليست مشاكل عند المزوّد،
 *           وإرجاع خطأ فيها يستدعي عاصفة إعادة محاولات بلا فائدة.
 *   • 500 — خطأ حقيقي عندنا. **مطلوب** أن يعيد المزوّد المحاولة،
 *           والحدث محفوظ بحالة failed فيُعالَج في المحاولة التالية
 *           بدل أن يُرفض بوصفه مكرراً.
 */
export async function handleMoyasarWebhook(req, res) {
  const body = req.body;

  if (!isGenuineWebhook(body)) {
    console.warn("[webhook] رُفض حدث بتوقيع غير صالح أو مفقود");
    return res.status(401).json({ error: "invalid_webhook" });
  }

  const eventType = String(body?.type || "unknown");
  const dedupKey = buildDedupKey(body);
  const objectId = body?.data?.id || null;

  let eventRow;
  try {
    // xmax = 0 يميّز الإدراج الجديد من التحديث عند التعارض — الطريقة
    // القياسية لمعرفة «هل رأيت هذا الحدث قبل الآن؟» في عبارة واحدة
    // ذرّية، بلا سباق بين قراءة وكتابة.
    const { rows } = await withTransaction(async (client) =>
      client.query(
        `INSERT INTO webhook_events
           (provider, provider_event_id, event_type, dedup_key, object_id,
            signature_valid, status, payload)
         VALUES ('moyasar', $1, $2, $3, $4, true, 'received', $5)
         ON CONFLICT (dedup_key) DO UPDATE SET attempts = webhook_events.attempts + 1
         RETURNING id, status, attempts, (xmax = 0) AS inserted`,
        [body?.id || null, eventType, dedupKey, objectId, JSON.stringify(sanitizePayload(body))]
      )
    );
    eventRow = rows[0];
  } catch (err) {
    return serverError(res, err, "webhook:record-event", req);
  }

  // تكرار حقيقي: حدث سبق أن عولج أو تُجوهل بوعي. لا يُعاد تنفيذه.
  if (!eventRow.inserted && (eventRow.status === "processed" || eventRow.status === "ignored")) {
    console.log(`[webhook] تسليم مكرر للحدث ${dedupKey} (المحاولة ${eventRow.attempts}) — تُجوهل`);
    return res.status(200).json({ ok: true, duplicate: true });
  }

  if (!HANDLED_WEBHOOK_EVENTS.includes(eventType)) {
    await withTransaction(async (client) =>
      client.query(
        `UPDATE webhook_events SET status = 'ignored', outcome = $1, processed_at = now() WHERE id = $2`,
        [`unhandled_event_type:${eventType}`, eventRow.id]
      )
    );
    return res.status(200).json({ ok: true, ignored: true });
  }

  try {
    const { result, eventStatus } = await settlePaymentEvent({ eventType, body, source: "webhook", webhookEventId: eventRow.id });

    await withTransaction(async (client) =>
      client.query(
        `UPDATE webhook_events SET status = $1, outcome = $2, error = $3, processed_at = now() WHERE id = $4`,
        [eventStatus, JSON.stringify(result), result.temporary ? "provider verification unavailable" : null, eventRow.id]
      )
    );

    console.log(`[webhook] ${eventType} → ${result.outcome}`);
    /* 200 = استلام فقط، لا تفعيل. المعلّق بوعي (عدم مطابقة) يُرد 200 فلا عاصفة إعادة محاولات؛
       تعذّر التحقق المؤقت يُرد 500 ليعيد المزوّد المحاولة، والحدث محفوظ بحالة failed. */
    if (result.temporary) {
      return serverError(res, Object.assign(new Error("provider verification unavailable"), { code: "verification_unavailable" }),
        "webhook:verify", req, { body: { error: "verification_unavailable" } });
    }
    return res.status(200).json({ ok: true, outcome: result.outcome });
  } catch (err) {
    console.error(`[webhook] فشلت معالجة ${eventType}:`, err);
    try {
      await withTransaction(async (client) =>
        client.query(
          `UPDATE webhook_events SET status = 'failed', error = $1, processed_at = now() WHERE id = $2`,
          [String(err?.message || err).slice(0, 2000), eventRow.id]
        )
      );
    } catch (logErr) {
      console.error("[webhook] تعذّر تسجيل فشل المعالجة:", logErr);
    }
    // 500 مقصود: نريد إعادة المحاولة من المزوّد. الحدث محفوظ
    // بحالة failed، والمحاولة التالية تُعالَج بدل أن تُرفض كمكررة.
    return serverError(res, err, "webhook:process", req);
  }
}

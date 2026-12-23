import { query, withTransaction } from "../db/pool.js";
import { publishableKey, publishableKeyProblem } from "./publishable-key.js";
import { checkoutAutorenewOffer } from "../billing/checkout.js";
import { serverError } from "../ops/http-errors.js";

/* ============================================================
   الدفع بالنموذج المضمَّن — KANAF-ORD-0038 §1
   (POST /api/payments/create-invoice { planId, mode: "embedded" })

   🔴 بيانات البطاقة لا تمرّ بهذا الخادم: المتصفح يرسلها إلى المزوّد مباشرة (POST /v1/payments بالمفتاح
      العلني)، وهذا الخادم لا يستقبل منها شيئاً ولا يسجّله. ما يُعاد هنا هو ما يحتاجه المتصفح ليبني الطلب:
      المبلغ والعملة والوصف وcallback_url والبيانات الوصفية والمفتاح العلني وsave_card.

   • لا فاتورة لدى المزوّد في هذا المسار (لا provider_invoice_id ولا checkout_url). الحدث يُطابَق بفاتورتنا
     عبر metadata.kanaf_invoice_id — الطريق القائم في payments/verify.js (resolveInvoice).
   • callback_url **يعود** هنا — المزوّد يشترطه لمصدر creditcard. لا يناقض ORD-0033: ذاك حذفه من
     **الفواتير المستضافة** لأن ميسر يرسل إليه POST إشعاراً بلا توقيع. هنا هو وجهة **المتصفح** بعد 3-D Secure:
     جذر التطبيق مع ?invoice= — المعامل الذي يقرؤه التطبيق (ORD-0033) — لا مسار الإشعار.
   • إعادة الاستعمال: فاتورة معلّقة لنفس الحساب والباقة والمبلغ خلال ساعتين، **في هذا الوضع** وبالعرض نفسه
     (حفظ البطاقة، والنصّ، ومبلغ التجديد) — تُعاد كما هي. بديل شرط checkout_url IS NOT NULL في المستضاف:
     العلامة هنا صفّ invoice_checkouts. والوضعان لا يعيد أحدهما فاتورة الآخر.
   • السلة المتروكة لا تتغيّر: تعريفها (billing/abandoned.js) فاتورة pending مضى عليها 20 دقيقة بلا فاتورة
     مدفوعة بعدها، ولا يقرأ checkout_url. فمن بدأ هنا ولم يُكمل يبقى «سلة متروكة»، ومن دفع صارت فاتورته
     paid فلا يُعدّ منهم.
   ============================================================ */

export async function createEmbeddedCheckout(req, res, { plan, settings, baseUrl }) {
  const userId = req.userId;
  /* KANAF-ORD-0060: بلا مفتاح عام يُجاب 409 قبل إنشاء أي فاتورة، فيفتح التطبيق صفحة ميسر المستضافة — حالة
     متوقعة لا عطب. ومفتاح محفوظ لا يصلح (شكله أو وضعه يخالف المفتاح السري) عطب يُسجَّل، والجواب نفسه. */
  const pk = await publishableKey();
  const problem = pk ? publishableKeyProblem(pk) : null;
  if (!pk || problem) {
    if (!problem) return res.status(409).json({ error: "embedded_unavailable" });
    return serverError(res, Object.assign(new Error(`embedded payment config: ${problem}`), { code: "payment_provider_not_configured" }),
      "payments:create-invoice", req, { status: 503, body: { error: "embedded_unavailable" } });
  }

  const amountDueSar = Number(plan.price_sar);
  const offer = await checkoutAutorenewOffer(userId, plan, amountDueSar);
  const saveCard = Boolean(offer);

  const { rows: reusable } = await query(
    `SELECT i.id, i.amount_sar, ic.save_card, ic.renewal_amount_sar, ic.consent_version, ic.consent_text
       FROM invoices i JOIN invoice_checkouts ic ON ic.invoice_id = i.id
      WHERE i.user_id = $1 AND i.plan_id = $2 AND i.status = 'pending'
        AND i.amount_sar = $3
        AND i.created_at > now() - interval '2 hours'
        AND ic.mode = 'embedded' AND ic.save_card = $4
        AND ic.consent_version IS NOT DISTINCT FROM $5
        AND ic.consent_text IS NOT DISTINCT FROM $6
        AND ic.renewal_amount_sar IS NOT DISTINCT FROM $7
      ORDER BY i.created_at DESC LIMIT 1`,
    [userId, plan.plan_key, plan.price_sar, saveCard, offer?.consentVersion ?? null, offer?.consentText ?? null, offer?.renewalAmountSar ?? null]
  );

  let invoiceId = reusable[0]?.id || null;
  const reused = Boolean(invoiceId);
  if (!invoiceId) {
    invoiceId = await withTransaction(async (client) => {
      const { rows } = await client.query(
        `INSERT INTO invoices (user_id, plan_id, amount_sar, status) VALUES ($1, $2, $3, 'pending') RETURNING id`,
        [userId, plan.plan_key, plan.price_sar]);
      const id = rows[0].id;
      await client.query(
        `INSERT INTO invoice_payment_expectations (invoice_id, amount_halalas, currency) VALUES ($1, $2, $3)`,
        [id, Math.round(amountDueSar * 100), settings.currency]);
      await client.query(
        `INSERT INTO invoice_checkouts (invoice_id, mode, amount_due_sar, save_card, renewal_amount_sar, consent_version, consent_text)
         VALUES ($1, 'embedded', $2, $3, $4, $5, $6)`,
        [id, amountDueSar, saveCard, offer?.renewalAmountSar ?? null, offer?.consentVersion ?? null, offer?.consentText ?? null]);
      return id;
    });
  }

  return res.status(reused ? 200 : 201).json({
    invoiceId,
    mode: "embedded",
    reused,
    amounts: { dueTodaySar: amountDueSar, renewalSar: offer ? offer.renewalAmountSar : null, currency: settings.currency },
    /* ORD-0038-أ: نصوص الورقة يعرضها التطبيق كما هي (screen)؛ سجلّها (consent_text) يبقى هنا ولا يُعرض. */
    autorenew: offer ? { consentVersion: offer.consentVersion, renewalAmountSar: offer.renewalAmountSar, screen: offer.screen } : null,
    // ما يبني منه المتصفح طلبه إلى المزوّد. لا سرّ فيه: المفتاح العلني لا يُنشئ إلا دفعات.
    payment: {
      publishableKey: pk,
      amountHalalas: Math.round(amountDueSar * 100),
      currency: settings.currency,
      description: `اشتراك تنفس+ — ${plan.name}`,
      callbackUrl: `${baseUrl}/?invoice=${invoiceId}`,
      metadata: { kanaf_invoice_id: invoiceId, kanaf_user_id: userId, kanaf_plan: plan.plan_key },
      saveCard,
    },
  });
}

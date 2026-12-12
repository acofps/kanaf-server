import { withTransaction } from "../db/pool.js";
import { refundPayment } from "./moyasar.js";
import { generateAndStoreCreditNote } from "../invoicing/generate.js";
import { withDocumentSlot } from "../invoicing/slot.js";
import { getBillingSettings } from "../billing/config.js";
import { providerRefundedTotal } from "./verify.js";

/* ============================================================
   الاسترداد — كامل وجزئي، منفَّذ لدى المزوّد فعلاً

   ما كان قبل هذا الملف:
   مسار الاسترداد الإداري كان يعلّم الفاتورة `refunded`، يلغي
   الاشتراك، ويصدر إشعاراً دائناً — **دون أن ينادي Moyasar إطلاقاً**.
   أي أن الدفاتر والفاتورة القانونية تقولان إن المبلغ رُدّ، والمال لم
   يتحرك. هذا أخطر من عطل ظاهر: يُنتج وثيقة ضريبية صحيحة الشكل تصف
   واقعة لم تحدث.

   ولم يكن الاسترداد الجزئي مدعوماً أصلاً — لا في الكود ولا في
   المخطط.

   ============================================================
   لماذا نداء المزوّد خارج المعاملة، على مرحلتين
   ============================================================
   نداء شبكة داخل معاملة يبقي قفل الصف مفتوحاً طوال زمن الشبكة،
   وانقطاع الاتصال بعد تنفيذ الاسترداد لدى المزوّد يُرجِّع المعاملة
   عندنا — فيخرج المال ولا يبقى له أثر. لذلك ثلاث خطوات:

     1. معاملة قصيرة: قفل الدفعة، التحقق من المتاح، وحجز المبلغ
        بصف استرداد بحالة pending.
     2. نداء المزوّد خارج أي معاملة.
     3. معاملة ثانية: تثبيت النتيجة، أو تحرير الحجز عند الفشل.

   الحجز في الخطوة 1 هو ما يمنع نقرتين متزامنتين من استرداد المبلغ
   مرتين: المتاح = المبلغ − المسترد فعلاً − المحجوز المعلّق.
   ============================================================ */

/** يحسب المتاح للاسترداد على دفعة، مع احتساب الحجوزات المعلّقة. */
async function lockAndComputeAvailable(client, paymentId) {
  /* KANAF-ORD-0001 R15-11 — القفل أولاً ثم جمع الحجوزات في عبارة مستقلة.
     كان المجموع استعلاماً فرعياً داخل نفس عبارة FOR UPDATE: في READ COMMITTED
     تأخذ العبارة لقطتها قبل انتظار القفل، فإن بدأ طلب ثانٍ قبل أن يثبّت الأول
     حجزه، رأى بعد فك القفل مجموع حجوزات قديماً (0) فحجز مرة ثانية ونادى
     المزوّد مرتين. العبارة الثانية تأخذ لقطة جديدة بعد القفل فترى الحجز. */
  const { rows } = await client.query(
    `SELECT p.id, p.user_id, p.invoice_id, p.subscription_id, p.amount,
            p.refunded_amount, p.status, p.currency, p.provider, p.provider_payment_id
     FROM payments p WHERE p.id = $1 FOR UPDATE`,
    [paymentId]
  );
  if (rows[0]) {
    const { rows: [h] } = await client.query(
      `SELECT COALESCE(SUM(amount), 0) AS pending_amount FROM refunds
        WHERE payment_id = $1 AND status = 'pending'`,
      [paymentId]
    );
    rows[0].pending_amount = h.pending_amount;
  }
  const payment = rows[0];
  if (!payment) return null;
  const available = Number(
    (Number(payment.amount) - Number(payment.refunded_amount) - Number(payment.pending_amount)).toFixed(2)
  );
  return { payment, available };
}

/**
 * يثبّت أثر استرداد نجح لدى المزوّد: يحدّث الدفعة، ويصدر إشعاراً
 * دائناً بمبلغ هذا الاسترداد وحده، ويحدّث الفاتورة والاشتراك حسب
 * ما إذا كان الاسترداد كاملاً.
 *
 * يُستدعى من مسارين: بعد استرداد إداري نجح، ومن معالج الـwebhook حين
 * يتم الاسترداد من لوحة المزوّد مباشرة. المسار واحد فلا يمكن أن
 * يختلف السلوك بينهما.
 *
 * `totalRefundedSar` هو الإجمالي المسترد على الدفعة بعد هذه العملية.
 * تمريره صراحةً — لا حسابه هنا — لأن المزوّد هو مصدر الحقيقة في
 * مسار الـwebhook.
 */
export async function recordRefund(client, {
  payment, amountSar, totalRefundedSar, reason, initiatedBy = "admin",
  providerRefundId = null, adminUserId = null, refundId = null,
}) {
  const amount = Number(Number(amountSar).toFixed(2));
  const totalRefunded = Number(Number(totalRefundedSar ?? amount).toFixed(2));
  const paymentAmount = Number(payment.amount);

  if (amount <= 0) throw Object.assign(new Error("refund_amount_must_be_positive"), { status: 400 });
  if (totalRefunded > paymentAmount + 0.001) {
    // خط الدفاع الأول في الكود؛ الثاني قيد CHECK على الجدول نفسه.
    throw Object.assign(new Error("refund_exceeds_captured_amount"), { status: 409 });
  }

  const isFull = Math.abs(totalRefunded - paymentAmount) < 0.005;
  const settings = await getBillingSettings(client);

  let refundRowId = refundId;
  if (refundRowId) {
    const { rowCount } = await client.query(
      `UPDATE refunds SET status = 'succeeded', provider_refund_id = COALESCE($1, provider_refund_id),
              kind = $2, updated_at = now()
       WHERE id = $3 AND status = 'pending'`,
      [providerRefundId, isFull ? "full" : "partial", refundRowId]
    );
    if (rowCount === 0) return { alreadyRecorded: true, kind: isFull ? "full" : "partial", creditNoteNumber: null };
  } else {
    // مسار الـwebhook: لا حجز سابق. القيد الفريد على
    // (provider, provider_refund_id) يجعل الحدث المكرر لا ينتج صفاً
    // ثانياً حتى لو تجاوز كل الفحوص التي قبله.
    const { rows } = await client.query(
      `INSERT INTO refunds
         (user_id, payment_id, invoice_id, amount, currency, kind, provider,
          provider_refund_id, status, reason, initiated_by, admin_user_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'succeeded', $9, $10, $11)
       ON CONFLICT (provider, provider_refund_id) WHERE provider_refund_id IS NOT NULL DO NOTHING
       RETURNING id`,
      [
        payment.user_id, payment.id, payment.invoice_id, amount, settings.currency,
        isFull ? "full" : "partial", payment.provider || "moyasar", providerRefundId,
        reason || null, initiatedBy, adminUserId,
      ]
    );
    if (!rows[0]) return { alreadyRecorded: true, kind: isFull ? "full" : "partial", creditNoteNumber: null };
    refundRowId = rows[0].id;
  }

  await client.query(
    `UPDATE payments
     SET refunded_amount = $1,
         status = CASE WHEN $2 THEN 'refunded' ELSE 'partially_refunded' END,
         updated_at = now()
     WHERE id = $3`,
    [totalRefunded, isFull, payment.id]
  );

  /* --------------------------------------------------------
     الفاتورة والاشتراك.

     الاسترداد الجزئي **لا** يحوّل الفاتورة إلى refunded ولا يلغي
     الوصول. سببان: قيد CHECK على invoices.status لا يعرف حالة
     «مستردة جزئياً» أصلاً (وتوسيعه كان ممنوعاً بقيد الملكية، والقيد سقط منذ
     ORD-0012 — KANAF-ORD-0014 §2.8)؛ والأهم أن
     رد جزء من المبلغ لا يعني أن الخدمة لم تُقدَّم. الإشعار الدائن
     هو ما يوثّق الجزء المردود، وهو الوثيقة الصحيحة لذلك نظاماً.

     الاسترداد الكامل يلغي فوراً الوصول الذي موّلته **هذه الدفعة وحدها**
     (KANAF-ORD-0048 §3 M1) — بخلاف الإلغاء العادي الذي قد يُترك ليكمل
     مدته المدفوعة. القاعدة: يُلغى الاشتراك المربوط بالدفعة
     (payments.subscription_id) إلا إذا موّلته دفعة أحدث ما زالت مدفوعة
     وغير مستردة كاملاً. السبب: التجديد يمدّ صف الاشتراك نفسه
     (activateOrExtendSubscription)، فآخر دفعة سارية هي التي تموّل المدة
     الحالية؛ واسترداد دفعة قديمة استُهلكت مدتها لا يسحب مدة دفعها غيرها.
     قيد معروف: لا تقسيط نسبي في النظام، فلا تُقصَّر current_period_end
     عند استرداد دفعة قديمة مُدّت بها المدة.
     دفعة قديمة بلا subscription_id (قبل الربط): يُرجع إلى اشتراكات
     المستخدم السارية بالفحص نفسه على دفعاته.
     -------------------------------------------------------- */
  if (isFull) {
    await client.query(`UPDATE invoices SET status = 'refunded', updated_at = now() WHERE id = $1`, [payment.invoice_id]);
    await client.query(
      `UPDATE subscriptions s SET status = 'canceled', canceled_at = now(), updated_at = now()
       FROM payments p
       WHERE p.id = $1
         AND s.status IN ('active', 'past_due', 'trialing')
         AND (CASE WHEN p.subscription_id IS NOT NULL THEN s.id = p.subscription_id ELSE s.user_id = p.user_id END)
         AND NOT EXISTS (
           SELECT 1 FROM payments n
           WHERE n.id <> p.id
             AND (CASE WHEN p.subscription_id IS NOT NULL THEN n.subscription_id = p.subscription_id ELSE n.user_id = p.user_id END)
             AND n.status IN ('paid', 'partially_refunded')
             AND COALESCE(n.refunded_amount, 0) < n.amount
             AND COALESCE(n.captured_at, n.created_at) > COALESCE(p.captured_at, p.created_at)
         )`,
      [payment.id]
    );
  }

  /* --------------------------------------------------------
     🔴 الإشعار الدائن **لا** يُصدر هنا — للسبب نفسه الذي أسقط أول
     دفعة حقيقية على الإنتاج (انظر التعليق المفصّل في
     payments/webhook.js).

     التقاط خطأ داخل معاملة ثم الاستمرار لا يعزل شيئاً: أي خطأ من
     قاعدة البيانات يُجهض المعاملة كلها، و COMMIT بعده ينجح ظاهرياً
     وينفّذ ROLLBACK فعلياً. فكان فشل إصدار الإشعار سيمحو الاسترداد
     نفسه — والمال يكون قد غادر حساب المزوّد فعلاً.

     الإصدار الآن في معاملة مستقلة عبر issueCreditNoteDocument،
     يستدعيها المُنادي بعد التثبيت.
     -------------------------------------------------------- */
  return {
    alreadyRecorded: false,
    refundId: refundRowId,
    kind: isFull ? "full" : "partial",
    amount,
    totalRefunded,
    creditNoteId: null,
    creditNoteNumber: null,
    needsCreditNote: true,
  };
}

/**
 * يُصدر الإشعار الدائن لاسترداد مسجَّل، **في معاملة مستقلة**.
 *
 * فشله لا يمسّ الاسترداد — العميل استحق ماله وقد غادر فعلاً. يظهر
 * عندها في تقرير التكامل تحت succeeded_refund_without_credit_note.
 */
export async function issueCreditNoteDocument(refundId) {
  if (!refundId) return null;
  try {
    // X09: البوابة قبل المعاملة — المنتظر لا يمسك اتصالاً من المجمّع
    return await withDocumentSlot(() => withTransaction(async (client) => {
      const { rows } = await client.query(
        `SELECT r.id, r.user_id, r.invoice_id, r.amount, r.reason, r.provider_refund_id,
                r.credit_note_id, i.plan_id, u.name AS user_name, u.email AS user_email
         FROM refunds r
         JOIN users u ON u.id = r.user_id
         LEFT JOIN invoices i ON i.id = r.invoice_id
         WHERE r.id = $1 AND r.status = 'succeeded'
         FOR UPDATE OF r`,
        [refundId]
      );
      const refund = rows[0];
      if (!refund || refund.credit_note_id) return null;

      const { rows: planRows } = await client.query(
        `SELECT name FROM subscription_plans WHERE plan_key = $1`, [refund.plan_id]
      );

      const creditNote = await generateAndStoreCreditNote({
        originalInvoiceId: refund.invoice_id,
        userId: refund.user_id,
        planName: planRows[0]?.name || refund.plan_id || "اشتراك",
        amountSar: refund.amount,
        reason: refund.reason || "استرداد",
        buyerEmail: refund.user_email,
        buyerName: refund.user_name,
        providerRefundId: refund.provider_refund_id,
      }, client);

      if (creditNote?.creditNoteId) {
        await client.query(
          `UPDATE refunds SET credit_note_id = $1, updated_at = now() WHERE id = $2`,
          [creditNote.creditNoteId, refund.id]
        );
      }
      return creditNote?.creditNoteNumber || null;
    }));
  } catch (err) {
    console.error(
      `[refund] تعذّر إصدار الإشعار الدائن للاسترداد ${refundId}. ` +
      `الاسترداد نفسه سليم ولم يتأثر. السبب:`, err
    );
    return null;
  }
}

/**
 * الاسترداد الإداري الكامل: تحقق → حجز → نداء المزوّد → تثبيت.
 *
 * `amountSar` اختياري — تركه فارغاً يعني استرداد كامل المتبقّي.
 */
export async function executeRefund({ paymentId, amountSar, reason, adminUserId }) {
  /* 1) حجز داخل معاملة قصيرة */
  const reservation = await withTransaction(async (client) => {
    const found = await lockAndComputeAvailable(client, paymentId);
    if (!found) throw Object.assign(new Error("payment_not_found"), { status: 404 });
    const { payment, available } = found;

    if (payment.status === "failed" || payment.status === "voided" || payment.status === "pending") {
      throw Object.assign(new Error("payment_not_captured"), { status: 409 });
    }
    if (available <= 0) {
      throw Object.assign(new Error("already_fully_refunded"), { status: 409 });
    }

    const requested = amountSar === undefined || amountSar === null
      ? available
      : Number(Number(amountSar).toFixed(2));

    if (!Number.isFinite(requested) || requested <= 0) {
      throw Object.assign(new Error("refund_amount_must_be_positive"), { status: 400 });
    }
    if (requested > available + 0.001) {
      throw Object.assign(new Error("refund_exceeds_available_amount"), { status: 409, available });
    }

    const settings = await getBillingSettings(client);
    const isFull = Math.abs(requested - available) < 0.005 &&
                   Math.abs(Number(payment.refunded_amount)) < 0.005;

    const { rows } = await client.query(
      `INSERT INTO refunds
         (user_id, payment_id, invoice_id, amount, currency, kind, provider,
          status, reason, initiated_by, admin_user_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', $8, 'admin', $9)
       RETURNING id`,
      [
        payment.user_id, payment.id, payment.invoice_id, requested, settings.currency,
        isFull ? "full" : "partial", payment.provider || "moyasar", reason || null, adminUserId,
      ]
    );

    return { payment, requested, available, refundId: rows[0].id };
  });

  /* 2) نداء المزوّد — خارج المعاملة */
  let providerResponse;
  try {
    const fullRemaining = Math.abs(reservation.requested - reservation.available) < 0.005;
    providerResponse = await refundPayment(
      reservation.payment.provider_payment_id,
      // استرداد كامل المتبقّي يُرسل بلا مبلغ — سلوك المزوّد
      // الافتراضي، ويتجنّب فروق التقريب على الهللة الأخيرة.
      fullRemaining ? undefined : reservation.requested
    );
  } catch (err) {
    /* KANAF-ORD-0001 R15-11 — رفض مؤكد أم نتيجة مجهولة؟
       رد 4xx من المزوّد = رفض مؤكد: لم يُسترد شيء، يُحرَّر الحجز.
       انقطاع الشبكة أو مهلة أو 5xx = **لا نعرف**: قد يكون الاسترداد نُفّذ
       لدى المزوّد ثم ضاع الرد. كان الحالتان تُعاملان رفضاً فيُحرَّر الحجز،
       فتسمح إعادة المحاولة باسترداد ثانٍ لمبلغ رُدّ فعلاً. الآن يبقى الصف
       pending (المبلغ محجوز فلا يتكرر) حتى تحسمه المطابقة أو حدث المزوّد
       (releaseStaleRefundHolds أدناه). */
    const definite = Number(err?.status) >= 400 && Number(err?.status) < 500;
    if (definite) {
      await withTransaction((client) =>
        client.query(
          `UPDATE refunds SET status = 'failed', error = $1, updated_at = now() WHERE id = $2`,
          [String(err?.message || err).slice(0, 2000), reservation.refundId]
        )
      );
      throw Object.assign(new Error("provider_refund_failed"), {
        status: 502,
        detail: String(err?.message || err),
      });
    }
    await withTransaction((client) =>
      client.query(
        `UPDATE refunds SET error = $1, updated_at = now() WHERE id = $2 AND status = 'pending'`,
        [`outcome_unknown: ${String(err?.message || err)}`.slice(0, 2000), reservation.refundId]
      )
    );
    throw Object.assign(new Error("provider_outcome_unknown"), {
      status: 502,
      detail: String(err?.message || err),
    });
  }

  /* 3) تثبيت النتيجة، ثم إصدار الإشعار في معاملة مستقلة */
  const settled = await withTransaction(async (client) => {
    const found = await lockAndComputeAvailable(client, paymentId);
    const payment = found.payment;

    // إجمالي المسترد كما يراه المزوّد هو المرجع (providerRefundedTotal: `refunded` الموثق، أو
    // `refunded_amount` البديل — COR-02). إن لم يرجعه بقيمة صالحة لا تتجاوز الدفعة، نجمع ما لدينا مع
    // المبلغ الذي طلبناه نحن ونجح طلبه (مصدره طلبنا لا قيمة مفقودة).
    const pt = providerRefundedTotal(providerResponse);
    const providerTotal = pt.ok && pt.halalas <= Math.round(Number(payment.amount) * 100)
      ? Number((pt.halalas / 100).toFixed(2))
      : Number((Number(payment.refunded_amount) + reservation.requested).toFixed(2));

    return recordRefund(client, {
      payment,
      amountSar: reservation.requested,
      totalRefundedSar: providerTotal,
      reason,
      initiatedBy: "admin",
      providerRefundId: providerResponse?.id ? `${providerResponse.id}:${providerTotal}` : null,
      adminUserId,
      refundId: reservation.refundId,
    });
  });

  if (settled.needsCreditNote) {
    settled.creditNoteNumber = await issueCreditNoteDocument(settled.refundId);
    delete settled.needsCreditNote;
  }
  return settled;
}


/* ============================================================
   تحرير الحجوزات المعلّقة بعد أن يُحسم الإجمالي — KANAF-ORD-0001 R15-11

   يُنادى داخل معاملة بعد أن نعرف إجمالي المسترد **كما يراه المزوّد**
   (حدث payment_refunded أو مطابقة). إن طابق المسجَّل عندنا، فكل صف
   pending أقدم من STALE_MINUTES لا يمثّل مالاً لم يُسجَّل:
     • إما أن المزوّد لم ينفّذه أصلاً،
     • أو نفّذه وسُجّل عبر حدث المزوّد في صف آخر.
   فيُعلَّم failed ويتحرّر حجزه. لا يمسّ صفاً أحدث (نداء جارٍ الآن)،
   ولا يحرّر شيئاً إن كان إجمالي المزوّد يختلف (يبقى للمراجعة).
   ============================================================ */
const STALE_MINUTES = 10;
export async function releaseStaleRefundHolds(client, paymentId, providerTotalRefundedSar) {
  if (providerTotalRefundedSar === undefined || providerTotalRefundedSar === null) return 0;
  const { rows } = await client.query(`SELECT refunded_amount FROM payments WHERE id = $1 FOR UPDATE`, [paymentId]);
  if (!rows[0]) return 0;
  if (Math.abs(Number(rows[0].refunded_amount) - Number(providerTotalRefundedSar)) >= 0.005) return 0;
  const { rowCount } = await client.query(
    `UPDATE refunds
        SET status = 'failed',
            error = COALESCE(error || ' | ', '') || 'released: provider total equals recorded refunds',
            updated_at = now()
      WHERE payment_id = $1 AND status = 'pending'
        AND updated_at < now() - ($2 || ' minutes')::interval`,
    [paymentId, String(STALE_MINUTES)]
  );
  return rowCount;
}

import express from "express";
import { query, withTransaction } from "../db/pool.js";
import {
  requireAdminAuth, requirePermission, requireReasonAndLog, requireUuidParam,
  logAdminAction, fail,
} from "./middleware.js";
import { getBillingSettings } from "../billing/config.js";
import { effectiveStatusSql, entitledSql } from "../billing/subscription.js";
import {
  UUID_RE, likeTerm, readPaging,
  buildSubscriptionFilter, buildPaymentFilter, buildInvoiceFilter, buildCreditNoteFilter,
} from "./filters.js";
import { executeRefund, issueCreditNoteDocument, releaseStaleRefundHolds } from "../payments/refund.js";
import { settlePaymentEvent } from "../payments/webhook.js";
import { fetchProviderPayment, providerRefundedTotal } from "../payments/verify.js";
import { fetchPayment } from "../payments/moyasar.js";
import { serverError } from "../ops/http-errors.js";

export const billingRouter = express.Router();

/* ============================================================
   صفحات الإدارة المالية

   قبل هذه المرحلة كانت اللوحة تعرض:
     • الفواتير — المدفوعة فقط، بلا إجمالي ولا فلاتر ولا ترتيب،
       وبعدّاد «يحتاج انتباه» محسوب على الصفحة المعروضة وحدها فيقول
       صفراً بينما الصفحة التالية مليئة.
     • الإشعارات الدائنة — قائمة بلا ترقيم بحد 100.
     • الاشتراكات — لا شيء. لا مسار ولا صفحة.
     • المدفوعات — لا شيء، ولا كان ممكناً بناؤها: لم يكن هناك كيان
       دفعة أصلاً (انظر ترحيل 004).
     • المؤشرات المالية — لا شيء عدا عدّاد اشتراكات فعّالة يقرأ
       status = 'active' حرفياً، فيعدّ اشتراكات انتهت مدتها منذ شهور.
   ============================================================ */

/* ---------- أدوات مشتركة ---------- */

/** صاحب الدفعة — يُستخدم هدفاً لسجل التدقيق في المسارات المالية. */
async function paymentOwner(req) {
  const { rows } = await query(`SELECT user_id FROM payments WHERE id = $1`, [req.params.id]);
  return rows[0]?.user_id || null;
}

/**
 * حدود نطاق التاريخ بالمنطقة الزمنية المحاسبية لا بمنطقة الخادم.
 *
 * الخادم على Render يعمل بتوقيت UTC. «إيراد اليوم» محسوباً بـUTC
 * يبدأ الساعة 3 فجراً بتوقيت الرياض وينتهي 3 فجر اليوم التالي — أي
 * أن مبيعات ثلاث ساعات تُنسب دائماً لليوم الخطأ. المنطقة تأتي من
 * billing_settings.reporting_timezone.
 */
function dateBoundsSql(fromParam, toParam, tzParam) {
  return {
    fromExpr: `(${fromParam}::date)::timestamp AT TIME ZONE ${tzParam}`,
    // نهاية اليوم شاملة: `to` بتاريخ فقط كانت ستستبعد كل ذلك اليوم.
    toExpr: `((${toParam}::date + 1))::timestamp AT TIME ZONE ${tzParam}`,
  };
}

/* KANAF-ORD-0012 §2.4: الحدود تُفسَّر بمنطقة التقارير (dateBoundsSql)، فاليوم الافتراضي يجب أن
   يُحسب بها أيضاً. كان يُؤخذ تاريخ UTC، فبين 21:00 و24:00 UTC (منتصف الليل وما بعده في الرياض)
   كان «اليوم» هو الأمس، وتسقط من المؤشرات كل عملية جرت بعد منتصف الليل بتوقيت الرياض. */
export function dayInZone(ms, tz) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));
}
function defaultRange(req, tz) {
  const now = Date.now();
  const to = String(req.query.to || "").trim() || dayInZone(now, tz);
  const from = String(req.query.from || "").trim() || dayInZone(now - 29 * 86400000, tz);
  return { from, to };
}

/* ============================================================
   1) الاشتراكات
   ============================================================ */

// GET /admin/billing/subscriptions
billingRouter.get("/subscriptions", requireAdminAuth, requirePermission("subscriptions:view"), async (req, res) => {
  try {
    const { page, pageSize, offset } = readPaging(req);
    // الشرط والترتيب من البنّاء المشترك — نفسه الذي يستعمله التصدير،
    // فلا يمكن لملف CSV أن يصف مجموعة غير التي على الشاشة.
    const { fromAndJoins, params, next: p, statusExpr, orderBy, filters } = buildSubscriptionFilter(req.query);
    const sortCol = orderBy.col, dir = orderBy.dir;

    const { rows: countRows } = await query(`SELECT count(*)::int AS total ${fromAndJoins}`, params);
    const total = countRows[0].total;

    const limitP = p(pageSize);
    const offsetP = p(offset);

    const { rows } = await query(
      `SELECT s.id, s.user_id, u.name AS user_name, u.email AS user_email,
              s.plan_id, sp.name AS plan_name, s.status AS stored_status,
              ${statusExpr} AS status,
              ${entitledSql("s")} AS entitled,
              s.started_at, ss.current_period_start, s.current_period_end,
              s.current_period_end AS renewal_date,
              s.canceled_at, ss.cancel_at_period_end, ss.cancel_requested_at,
              ss.billing_cycle, ss.billing_period_days, ss.plan_price_sar,
              COALESCE(ss.currency, 'SAR') AS currency,
              s.payment_provider AS provider, ss.provider_subscription_id,
              ss.last_invoice_id, ss.last_payment_id, ss.renewal_mode,
              s.created_at
       ${fromAndJoins}
       -- s.id فاصل تعادل إجباري: صفّان بنفس اللحظة يتبادلان الترتيب
       -- بين طلبين، فتتكرر سجلات وتضيع أخرى بين الصفحات.
       ORDER BY ${sortCol} ${dir} NULLS LAST, s.id DESC
       LIMIT ${limitP} OFFSET ${offsetP}`,
      params
    );

    res.json({
      subscriptions: rows, page, pageSize, total,
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
      filters: { ...filters, sort: req.query.sort || "created_at", dir: dir.toLowerCase() },
    });
  } catch (err) {
    return fail(res, err, "admin/billing:subscriptions", req);
  }
});

/* ============================================================
   2) المدفوعات
   ============================================================ */

// GET /admin/billing/payments
billingRouter.get("/payments", requireAdminAuth, requirePermission("payments:view"), async (req, res) => {
  try {
    const { page, pageSize, offset } = readPaging(req);
    const { fromAndJoins, params, next: pp, orderBy, filters } = buildPaymentFilter(req.query);
    const sortCol = orderBy.col, dir = orderBy.dir;

    const { rows: countRows } = await query(`SELECT count(*)::int AS total ${fromAndJoins}`, params);
    const total = countRows[0].total;

    const { rows: sumRows } = await query(
      `SELECT COALESCE(SUM(p.amount) FILTER (WHERE p.status IN ('paid','refunded','partially_refunded')), 0) AS gross,
              COALESCE(SUM(p.refunded_amount), 0) AS refunded
       ${fromAndJoins}`,
      params
    );

    const limitP = pp(pageSize);
    const offsetP = pp(offset);

    const { rows } = await query(
      `SELECT p.id, p.user_id, u.name AS user_name, u.email AS user_email,
              p.invoice_id, i.zatca_invoice_number AS invoice_number, i.status AS invoice_status,
              p.subscription_id, p.amount, p.currency, p.method, p.card_brand, p.card_last4,
              p.provider, p.provider_payment_id AS transaction_id, p.status,
              p.failure_reason, p.refunded_amount, p.captured_at, p.created_at
       ${fromAndJoins}
       ORDER BY ${sortCol} ${dir} NULLS LAST, p.id DESC
       LIMIT ${limitP} OFFSET ${offsetP}`,
      params
    );

    res.json({
      payments: rows, page, pageSize, total,
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
      totals: {
        gross: Number(sumRows[0].gross),
        refunded: Number(sumRows[0].refunded),
        net: Number((Number(sumRows[0].gross) - Number(sumRows[0].refunded)).toFixed(2)),
      },
      filters: { ...filters, sort: req.query.sort || "created_at", dir: dir.toLowerCase() },
    });
  } catch (err) {
    return fail(res, err, "admin/billing:payments", req);
  }
});

/* ============================================================
   3) الفواتير — كل الحالات، لا المدفوعة فقط
   ============================================================ */

billingRouter.get("/invoices", requireAdminAuth, requirePermission("invoices:view"), async (req, res) => {
  try {
    const { page, pageSize, offset } = readPaging(req);
    const { fromAndJoins, params, next: pp, hasWhere, orderBy, filters } = buildInvoiceFilter(req.query);
    const sortCol = orderBy.col, dir = orderBy.dir;

    const { rows: countRows } = await query(`SELECT count(*)::int AS total ${fromAndJoins}`, params);
    const total = countRows[0].total;

    // «يحتاج انتباه» يُحسب على كامل المجموعة لا على الصفحة المعروضة.
    // كان محسوباً على الصفحة، فيقول صفراً بينما الصفحة الثالثة فيها
    // خمس فواتير مدفوعة بلا رقم ضريبي.
    const { rows: attentionRows } = await query(
      `SELECT count(*)::int AS n ${fromAndJoins} ${hasWhere ? "AND" : "WHERE"} i.status = 'paid' AND i.zatca_invoice_number IS NULL`,
      params
    );

    /* KANAF-ORD-0015 §2.7.2: ترويسة على **الفلتر المطبَّق** لا على كل التاريخ — الشرط نفسه بالضبط.
       الإيراد قبل الضريبة = subtotal (دخل المنشأة)، والضريبة محصَّلة للدولة، والإجمالي المحصَّل = amount.
       والإشعارات الدائنة سطر مستقلّ: ما صدر منها على فواتير هذا النطاق — لا يُطرح من الأرقام الثلاثة. */
    const { rows: [sum] } = await query(
      `SELECT count(*)::int AS count, COALESCE(sum(i.subtotal_sar), 0)::numeric(14,2) AS subtotal,
              COALESCE(sum(i.vat_sar), 0)::numeric(14,2) AS vat, COALESCE(sum(i.amount_sar), 0)::numeric(14,2) AS total,
              count(*) FILTER (WHERE i.subtotal_sar IS NULL)::int AS without_split
       ${fromAndJoins}`, params);
    const { rows: [cnSum] } = await query(
      `SELECT count(*)::int AS count, COALESCE(sum(c.subtotal_sar), 0)::numeric(14,2) AS subtotal,
              COALESCE(sum(c.vat_sar), 0)::numeric(14,2) AS vat, COALESCE(sum(c.amount_sar), 0)::numeric(14,2) AS total
         FROM credit_notes c WHERE c.original_invoice_id IN (SELECT i.id ${fromAndJoins})`, params);

    const limitP = pp(pageSize);
    const offsetP = pp(offset);
    // معرّف الدفعة القابلة للاسترداد لا يُرسل إلا لمن يملك الاسترداد — لا حاجة لغيره به.
    const canSeeRefundable = req.admin.can("payments:refund");

    const { rows } = await query(
      `SELECT i.id, i.zatca_invoice_number AS invoice_number, i.user_id,
              u.name AS user_name, u.email AS user_email,
              i.subscription_id, i.plan_id, sp.name AS plan_name,
              i.amount_sar, i.subtotal_sar, i.vat_sar,
              COALESCE(st.discount_sar, 0) AS discount_sar,
              COALESCE(st.currency, 'SAR') AS currency, st.vat_rate,
              st.seller_legal_name, st.seller_vat_number, st.buyer_name, st.buyer_email,
              st.line_items, st.period_start, st.period_end,
              i.status AS payment_status, i.provider_invoice_id, i.provider_payment_id,
              i.zatca_issued_at, i.created_at,
              (i.pdf_data IS NOT NULL) AS has_pdf,
              /* KANAF-ORD-0035/5: الفاتورة ← الدفعة القابلة للاسترداد.
                 payments.invoice_id رابط منطقي غير فريد إلى invoices.id: للفاتورة
                 صفر دفعات (معلّقة) أو أكثر (محاولة فاشلة ثم ناجحة، أو دفعتان). القابلة
                 للاسترداد بالشرط نفسه في زر المدفوعات وexecuteRefund: paid أو
                 partially_refunded ومتبقٍّ موجب. القراءة هنا فقط؛ الاسترداد نفسه
                 يبقى POST /payments/:id/refund كما هو. */
              (SELECT count(*)::int FROM payments p WHERE p.invoice_id = i.id) AS payment_count,
              (SELECT count(*)::int FROM payments p
                WHERE p.invoice_id = i.id AND p.status IN ('paid', 'partially_refunded') AND p.amount > p.refunded_amount) AS refundable_count
              ${canSeeRefundable ? `,
              (SELECT json_build_object('id', p.id, 'amount', p.amount, 'refunded_amount', p.refunded_amount, 'currency', p.currency)
                 FROM payments p
                WHERE p.invoice_id = i.id AND p.status IN ('paid', 'partially_refunded') AND p.amount > p.refunded_amount
                ORDER BY p.created_at, p.id LIMIT 1) AS refundable_payment` : ""}
       ${fromAndJoins}
       ORDER BY ${sortCol} ${dir} NULLS LAST, i.id DESC
       LIMIT ${limitP} OFFSET ${offsetP}`,
      params
    );

    res.json({
      invoices: rows, page, pageSize, total,
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
      needsAttention: attentionRows[0].n,
      summary: { ...sum, creditNotes: cnSum },
      filters: { ...filters, sort: req.query.sort || "created_at", dir: dir.toLowerCase() },
    });
  } catch (err) {
    return fail(res, err, "admin/billing:invoices", req);
  }
});

/* ============================================================
   4) الإشعارات الدائنة
   ============================================================ */

billingRouter.get("/credit-notes", requireAdminAuth, requirePermission("credit_notes:view"), async (req, res) => {
  try {
    const { page, pageSize, offset } = readPaging(req);
    const { fromAndJoins, params, next: pp, filters } = buildCreditNoteFilter(req.query);

    const { rows: countRows } = await query(`SELECT count(*)::int AS total ${fromAndJoins}`, params);
    const total = countRows[0].total;

    const limitP = pp(pageSize);
    const offsetP = pp(offset);

    const { rows } = await query(
      `SELECT cn.id, cn.zatca_credit_note_number AS credit_note_number,
              cn.amount_sar, cn.subtotal_sar, cn.vat_sar, cn.reason, cn.zatca_issued_at,
              cn.provider_refund_id, i.zatca_invoice_number AS original_invoice_number,
              i.id AS original_invoice_id, cn.user_id, u.email AS user_email, u.name AS user_name,
              (cn.pdf_data IS NOT NULL) AS has_pdf
       ${fromAndJoins}
       ORDER BY cn.zatca_issued_at DESC NULLS LAST, cn.id DESC
       LIMIT ${limitP} OFFSET ${offsetP}`,
      params
    );

    const { rows: [sum] } = await query(
      `SELECT count(*)::int AS count, COALESCE(sum(cn.subtotal_sar), 0)::numeric(14,2) AS subtotal,
              COALESCE(sum(cn.vat_sar), 0)::numeric(14,2) AS vat, COALESCE(sum(cn.amount_sar), 0)::numeric(14,2) AS total
       ${fromAndJoins}`, params.slice(0, params.length - 2));
    res.json({
      creditNotes: rows, page, pageSize, total,
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
      summary: sum, filters,
    });
  } catch (err) {
    return fail(res, err, "admin/billing:credit-notes", req);
  }
});

/* ============================================================
   5) الاسترداد — عبر المزوّد فعلاً، كامل أو جزئي
   ============================================================ */

/**
 * POST /admin/billing/payments/:id/refund  { amountSar?, reason }
 *
 * تركُ amountSar فارغاً = استرداد كامل المتبقّي.
 *
 * كل شيء هنا يمر بـexecuteRefund، وهي نفسها المنطق الذي يستخدمه
 * مسار الـwebhook للتثبيت — فلا يمكن أن يختلف أثر استرداد بدأ من
 * اللوحة عن أثر استرداد بدأ من لوحة المزوّد.
 */
billingRouter.post(
  "/payments/:id/refund",
  requireAdminAuth,
  requirePermission("payments:refund"),
  requireUuidParam("id"),
  // الهدف مستخدم صاحب الدفعة، لا معرّف المسار — معرّف المسار هنا
  // معرّف دفعة، وكتابته في عمود يشير إلى users تُفشل السجل والعملية.
  requireReasonAndLog("payment_refund", { resolveTargetUserId: paymentOwner }),
  async (req, res) => {
    const reason = String(req.body?.reason || "").trim();
    const amountSar = req.body?.amountSar;

    try {
      const { rows: before } = await query(
        `SELECT id, user_id, amount, refunded_amount, status FROM payments WHERE id = $1`,
        [req.params.id]
      );
      if (!before[0]) return res.status(404).json({ error: "payment_not_found" });

      const result = await executeRefund({
        paymentId: req.params.id,
        amountSar: amountSar === undefined || amountSar === null || amountSar === "" ? undefined : Number(amountSar),
        reason,
        adminUserId: req.admin.id,
      });

      if (result.alreadyRecorded) return res.status(409).json({ error: "refund_already_recorded" });

      // يُسجَّل بعد نجاح التغيير لا قبله — السجل يجب ألا يدّعي أبداً
      // تغييراً لم يحدث.
      await logAdminAction({
        adminUserId: req.admin.id,
        targetUserId: before[0].user_id,
        action: "payment_refund",
        oldValue: { status: before[0].status, refunded_amount: Number(before[0].refunded_amount) },
        newValue: { kind: result.kind, refunded_amount: result.totalRefunded, credit_note: result.creditNoteNumber },
        reason,
        metadata: { payment_id: req.params.id, amount: result.amount },
        ipAddress: req.ip,
      });

      res.json({ ok: true, ...result });
    } catch (err) {
      if (err.status) {
        return res.status(err.status).json({ error: err.message, detail: err.detail, available: err.available });
      }
      return fail(res, err, "admin/billing:refund", req);
    }
  }
);

/** GET /admin/billing/refunds — سجل الاستردادات، بما فيها الفاشلة. */
billingRouter.get("/refunds", requireAdminAuth, requirePermission("refunds:view"), async (req, res) => {
  try {
    const { page, pageSize, offset } = readPaging(req);
    const { rows: countRows } = await query(`SELECT count(*)::int AS total FROM refunds`);
    const { rows } = await query(
      `SELECT r.id, r.user_id, u.email AS user_email, u.name AS user_name,
              r.payment_id, r.invoice_id, r.credit_note_id, cn.zatca_credit_note_number AS credit_note_number,
              r.amount, r.currency, r.kind, r.provider, r.provider_refund_id,
              r.status, r.reason, r.initiated_by, r.admin_user_id, r.error, r.created_at
       FROM refunds r
       JOIN users u ON u.id = r.user_id
       LEFT JOIN credit_notes cn ON cn.id = r.credit_note_id
       ORDER BY r.created_at DESC, r.id DESC
       LIMIT $1 OFFSET $2`,
      [pageSize, offset]
    );
    res.json({
      refunds: rows, page, pageSize, total: countRows[0].total,
      totalPages: Math.max(1, Math.ceil(countRows[0].total / pageSize)),
    });
  } catch (err) {
    return fail(res, err, "admin/billing:refunds-list", req);
  }
});

/* ============================================================
   6) مؤشرات الأداء المالية

   كل مؤشر له تعريف مكتوب يرجع مع الرد نفسه — لا رقم بلا تعريف،
   ولا قيمة ثابتة في أي مكان.
   ============================================================ */

billingRouter.get("/kpis", requireAdminAuth, requirePermission("reports:view_kpis"), async (req, res) => {
  try {
    const settings = await getBillingSettings();
    const tz = settings.reportingTimezone;
    const { from, to } = defaultRange(req, tz);
    const { fromExpr, toExpr } = dateBoundsSql("$1", "$2", "$3");
    const rangeParams = [from, to, tz];

    const entitled = entitledSql("s");

    const [
      { rows: subsNow },
      { rows: cycles },
      { rows: canceled },
      { rows: pay },
      { rows: refundAgg },
      { rows: newSubs },
    ] = await Promise.all([
      // الاشتراكات الفعّالة **الآن** — لقطة لحظية لا تتأثر بنطاق
      // التاريخ، لأن «كم مشترك عندي» سؤال عن اللحظة لا عن الفترة.
      // ويُقاس على أحدث اشتراك لكل مستخدم، فلا يُحتسب من ألغى ثم عاد
      // مرتين.
      query(
        `SELECT count(*)::int AS n FROM (
           SELECT DISTINCT ON (s.user_id) s.id, s.status, s.current_period_end
           FROM subscriptions s ORDER BY s.user_id, s.created_at DESC
         ) s WHERE ${entitled}`
      ),
      query(
        `SELECT COALESCE(ss.billing_cycle, 'unknown') AS cycle, count(*)::int AS n
         FROM (
           SELECT DISTINCT ON (s.user_id) s.id, s.status, s.current_period_end
           FROM subscriptions s ORDER BY s.user_id, s.created_at DESC
         ) s
         LEFT JOIN subscription_state ss ON ss.subscription_id = s.id
         WHERE ${entitled}
         GROUP BY 1`
      ),
      query(
        `SELECT
           count(*) FILTER (WHERE s.canceled_at >= ${fromExpr} AND s.canceled_at < ${toExpr})::int AS canceled_in_range,
           count(*) FILTER (WHERE ss.cancel_at_period_end = true AND s.status <> 'canceled')::int AS scheduled_to_cancel
         FROM subscriptions s LEFT JOIN subscription_state ss ON ss.subscription_id = s.id`,
        rangeParams
      ),
      query(
        `SELECT
           count(*) FILTER (WHERE p.status IN ('paid','refunded','partially_refunded'))::int AS successful_payments,
           count(*) FILTER (WHERE p.status = 'failed')::int AS failed_payments,
           count(*)::int AS total_payment_attempts,
           COALESCE(SUM(p.amount) FILTER (WHERE p.status IN ('paid','refunded','partially_refunded')), 0) AS gross_revenue,
           COALESCE(SUM(p.refunded_amount) FILTER (WHERE p.status IN ('refunded','partially_refunded')), 0) AS refunded_from_these
         FROM payments p
         WHERE COALESCE(p.captured_at, p.created_at) >= ${fromExpr}
           AND COALESCE(p.captured_at, p.created_at) < ${toExpr}`,
        rangeParams
      ),
      query(
        `SELECT count(*)::int AS refund_count, COALESCE(SUM(r.amount), 0) AS refund_total
         FROM refunds r
         WHERE r.status = 'succeeded' AND r.created_at >= ${fromExpr} AND r.created_at < ${toExpr}`,
        rangeParams
      ),
      query(
        `SELECT count(*)::int AS n FROM subscriptions s
         WHERE s.started_at >= ${fromExpr} AND s.started_at < ${toExpr}`,
        rangeParams
      ),
    ]);

    const gross = Number(pay[0].gross_revenue);
    const refundedInRange = Number(refundAgg[0].refund_total);
    const attempts = Number(pay[0].total_payment_attempts);

    const byCycle = Object.fromEntries(cycles.map((r) => [r.cycle, r.n]));

    res.json({
      range: { from, to, timezone: tz },
      currency: settings.currency,
      kpis: {
        activeSubscriptions: subsNow[0].n,
        monthlySubscriptions: byCycle.monthly || 0,
        semiannualSubscriptions: byCycle.semiannual || 0,
        annualSubscriptions: byCycle.annual || 0,
        newSubscriptionsInRange: newSubs[0].n,
        canceledInRange: canceled[0].canceled_in_range,
        scheduledToCancel: canceled[0].scheduled_to_cancel,
        grossRevenue: Number(gross.toFixed(2)),
        refunds: Number(refundedInRange.toFixed(2)),
        netRevenue: Number((gross - refundedInRange).toFixed(2)),
        successfulPayments: pay[0].successful_payments,
        failedPayments: pay[0].failed_payments,
        paymentAttempts: attempts,
        paymentSuccessRate: attempts > 0
          ? Number(((pay[0].successful_payments / attempts) * 100).toFixed(1))
          : null,
        refundCount: refundAgg[0].refund_count,
      },
      // التعريف يرافق الرقم دائماً. رقم مالي بلا تعريف يُقرأ بطريقة
      // مختلفة من كل من ينظر إليه.
      definitions: {
        activeSubscriptions:
          "لقطة لحظية: عدد المستخدمين الذين أحدثُ اشتراك لهم حالته المخزّنة active أو trialing أو past_due، ونهاية فترته المدفوعة في المستقبل. لا يتأثر بنطاق التاريخ.",
        monthlySubscriptions: "من activeSubscriptions، من دورة فوترته monthly (مدة الباقة ≤ 31 يوماً).",
        semiannualSubscriptions: "من activeSubscriptions، مدة الباقة بين 32 و186 يوماً.",
        annualSubscriptions: "من activeSubscriptions، مدة الباقة بين 187 و366 يوماً.",
        newSubscriptionsInRange: "اشتراكات بدأت (started_at) داخل النطاق.",
        canceledInRange: "اشتراكات تحمل canceled_at داخل النطاق — الإلغاء الفوري أو الناتج عن استرداد كامل.",
        scheduledToCancel: "اشتراكات سارية طُلب إلغاؤها بنهاية المدة ولم تنتهِ بعد. ليست ملغاة، لكنها لن تُجدَّد.",
        grossRevenue:
          "مجموع مبالغ الدفعات التي حُصّلت داخل النطاق (paid أو refunded أو partially_refunded)، بتاريخ التحصيل لا تاريخ إنشاء الفاتورة. شامل الضريبة.",
        refunds: "مجموع الاستردادات الناجحة التي وقعت داخل النطاق — بتاريخ وقوع الاسترداد، لا تاريخ الدفعة الأصلية.",
        netRevenue: "grossRevenue ناقص refunds. قد يكون سالباً في نطاق تكثر فيه استردادات لدفعات أقدم، وهذا صحيح لا خطأ.",
        failedPayments: "محاولات دفع حالتها failed داخل النطاق. المحاولة الفاشلة ثم الناجحة تُحسب في الاثنين لأنهما معاملتان حقيقيتان.",
        paymentSuccessRate: "successfulPayments ÷ paymentAttempts × 100، وnull حين لا توجد محاولات.",
        timezone: `كل الحدود الزمنية محسوبة بـ${tz} من billing_settings — لا بتوقيت الخادم (UTC على Render).`,
        currency: `عملة واحدة (${settings.currency}) من الإعداد المركزي؛ لا تحويل عملات في النظام، فالمبالغ تُجمع مباشرة.`,
      },
    });
  } catch (err) {
    return fail(res, err, "admin/billing:kpis", req);
  }
});

/* ============================================================
   7) سجل أحداث الـwebhook — الرؤية وإعادة التشغيل
   ============================================================ */

billingRouter.get("/webhook-events", requireAdminAuth, requirePermission("webhooks:view"), async (req, res) => {
  try {
    const { page, pageSize, offset } = readPaging(req);
    const status = String(req.query.status || "all");
    const type = String(req.query.type || "all");

    const where = [];
    const params = [];
    const pp = (v) => `$${params.push(v)}`;
    if (status !== "all") where.push(`status = ${pp(status)}`);
    if (type !== "all") where.push(`event_type = ${pp(type)}`);
    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";

    const { rows: countRows } = await query(`SELECT count(*)::int AS total FROM webhook_events ${whereSql}`, params);
    const limitP = pp(pageSize);
    const offsetP = pp(offset);

    const { rows } = await query(
      `SELECT id, provider, provider_event_id, event_type, object_id, dedup_key,
              signature_valid, status, outcome, error, attempts, received_at, processed_at
       FROM webhook_events ${whereSql}
       ORDER BY received_at DESC, id DESC
       LIMIT ${limitP} OFFSET ${offsetP}`,
      params
    );

    const { rows: summary } = await query(
      `SELECT status, count(*)::int AS n FROM webhook_events GROUP BY status`
    );

    res.json({
      events: rows, page, pageSize, total: countRows[0].total,
      totalPages: Math.max(1, Math.ceil(countRows[0].total / pageSize)),
      summary: Object.fromEntries(summary.map((r) => [r.status, r.n])),
    });
  } catch (err) {
    return fail(res, err, "admin/billing:webhook-events", req);
  }
});

/** الحمولة الكاملة لحدث واحد — للتشخيص. السر منزوع منها عند التخزين. */
billingRouter.get("/webhook-events/:id", requireAdminAuth, requirePermission("webhooks:view_payload"), requireUuidParam("id"), async (req, res) => {
  try {
    const { rows } = await query(`SELECT * FROM webhook_events WHERE id = $1`, [req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: "not_found" });
    res.json({ event: rows[0] });
  } catch (err) {
    return fail(res, err, "admin/billing", req);
  }
});

/**
 * POST /admin/billing/webhook-events/:id/replay  { reason }
 *
 * التعافي من الفشل: حدث فشلت معالجته لخطأ عابر (انقطاع قاعدة بيانات،
 * إعداد ضريبي ناقص وقتها) يُعاد تشغيله بحمولته المحفوظة بعد إصلاح
 * السبب — بدل انتظار إعادة محاولة من المزوّد قد تكون نافذتها انتهت.
 *
 * يقبل أي حدث محفوظ — الفاشل والمستلم **والمعالَج** (KANAF-ORD-0002 B-10:
 * كان هذا التعليق يقول إن المعالَج لا يُعاد أبداً، والكود أدناه يسمح عن قصد).
 * الحماية من التكرار على مستوى الدفعة لا الحدث: دفعة مسجلة ← النتيجة
 * payment_already_recorded بلا أثر مالي. السبب والتفصيل في التعليق داخل المعالج.
 */
billingRouter.post(
  "/webhook-events/:id/replay",
  requireAdminAuth,
  requirePermission("webhooks:replay"),
  requireUuidParam("id"),
  // حدث webhook لا يخص مستخدماً بعينه بالضرورة — لا هدف.
  requireReasonAndLog("webhook_replay", { resolveTargetUserId: () => null }),
  async (req, res) => {
    try {
      const { rows } = await query(`SELECT id, event_type, payload, status FROM webhook_events WHERE id = $1`, [req.params.id]);
      const event = rows[0];
      if (!event) return res.status(404).json({ error: "not_found" });

      /* ------------------------------------------------------
         إعادة تشغيل حدث "processed" مسموحة عن قصد.

         كان الشرط يرفضها، بافتراض أن المعالَج معالَج فعلاً. وسقط
         هذا الافتراض على الإنتاج: حدث سُجّل processed بينما معاملته
         تراجعت بصمت (خطأ صلاحية على تسلسل الأرقام أجهض المعاملة،
         و COMMIT بعده نفّذ ROLLBACK) — فلم يبقَ ما يُعاد تشغيله ولا
         طريق لاستعادته.

         وإعادة التشغيل آمنة أصلاً: الحماية الحقيقية من التكرار على
         مستوى **الدفعة** لا الحدث. فلو كانت الدفعة مسجَّلة تعود
         النتيجة payment_already_recorded بلا أثر، ولو لم تكن مسجَّلة
         فهذا بالضبط ما نريد إصلاحه.
         ------------------------------------------------------ */
      /* نفس التحقق والمعالجة التي يمر بها الـwebhook (settlePaymentEvent — N-02/ج). حالة الحدث تتبع
         النتيجة الفعلية: معلّق أو تكرار ← ignored، تعذّر تحقق مؤقت ← failed، مقبول ← processed. لا
         يُكتب processed على نتيجة مرفوضة. الإعادة لا تتجاوز التحقق ولا تجعل حدثاً مدفوعاً. */
      const { result, eventStatus } = await settlePaymentEvent({
        eventType: event.event_type, body: event.payload, source: "replay", webhookEventId: event.id,
      });

      await query(
        `UPDATE webhook_events SET status = $1, outcome = $2, error = $3,
                attempts = attempts + 1, processed_at = now() WHERE id = $4`,
        [eventStatus, JSON.stringify({ ...result, replayed_by: req.admin.id }), result.temporary ? "provider verification unavailable" : null, event.id]
      );

      await logAdminAction({
        adminUserId: req.admin.id, action: "webhook_replay",
        oldValue: { status: event.status }, newValue: { status: eventStatus, outcome: result.outcome },
        reason: String(req.body?.reason || req.query?.reason), metadata: { event_id: event.id }, ipAddress: req.ip,
      });

      res.json({ ok: !result.held, outcome: result.outcome, held: Boolean(result.held), holdReason: result.holdReason || null, eventStatus });
    } catch (err) {
      await query(`UPDATE webhook_events SET status = 'failed', error = $1, attempts = attempts + 1 WHERE id = $2`,
        [String(err?.message || err).slice(0, 2000), req.params.id]).catch(() => {});
      return serverError(res, err, "admin/billing:replay", req, { body: { error: "replay_failed", detail: String(err?.message || err) } });
    }
  }
);

/**
 * POST /admin/billing/payments/:id/reconcile  { reason }
 * يسأل المزوّد عن حالة الدفعة الحقيقية ويطبّقها.
 * للحالة التي لا يصل فيها webhook إطلاقاً — عنوان خاطئ، انقطاع
 * طويل، أو حدث غير مسجَّل لدى المزوّد.
 */
billingRouter.post(
  "/payments/:id/reconcile",
  requireAdminAuth,
  requirePermission("payments:reconcile"),
  requireUuidParam("id"),
  requireReasonAndLog("payment_reconcile", { resolveTargetUserId: paymentOwner }),
  async (req, res) => {
    try {
      const { rows } = await query(
        `SELECT id, provider_payment_id, status FROM payments WHERE id = $1`, [req.params.id]
      );
      if (!rows[0]) return res.status(404).json({ error: "payment_not_found" });
      if (!rows[0].provider_payment_id) return res.status(409).json({ error: "no_provider_payment_id" });

      const providerPayment = await fetchPayment(rows[0].provider_payment_id);
      const map = { paid: "payment_paid", failed: "payment_failed", refunded: "payment_refunded", voided: "payment_voided" };
      const eventType = map[providerPayment?.status];
      if (!eventType) {
        return res.status(422).json({ error: "provider_status_not_actionable", providerStatus: providerPayment?.status });
      }

      /* بيانات المزوّد المقروءة هي الحمولة وهي دليل المزوّد معاً؛ وتمر بالتحقق المحلي نفسه (N-02/ج). */
      const { result } = await settlePaymentEvent({
        eventType, body: { id: null, type: eventType, data: providerPayment }, source: "reconcile", providerData: providerPayment,
      });

      /* R15-11: إجمالي المزوّد صار معروفاً — يُحسم أي حجز استرداد معلّق
         نتيجته مجهولة (أقدم من 10 دقائق) إن طابق المسجَّل. */
      const prt = providerRefundedTotal(providerPayment);   // COR-02: refunded الموثق أو refunded_amount البديل
      if (prt.ok) {
        result.releasedHolds = await withTransaction((client) =>
          releaseStaleRefundHolds(client, req.params.id, Number((prt.halalas / 100).toFixed(2))));
      }
      await logAdminAction({
        adminUserId: req.admin.id, action: "payment_reconcile",
        oldValue: { status: rows[0].status }, newValue: { providerStatus: providerPayment.status, outcome: result.outcome },
        reason: String(req.body?.reason || req.query?.reason), metadata: { payment_id: req.params.id }, ipAddress: req.ip,
      });

      res.json({ ok: !result.held, providerStatus: providerPayment.status, outcome: result.outcome, held: Boolean(result.held), holdReason: result.holdReason || null, releasedHolds: result.releasedHolds || 0 });
    } catch (err) {
      return serverError(res, err, "admin/billing:reconcile", req, { body: { error: "reconcile_failed", detail: String(err?.message || err) } });
    }
  }
);

/* ============================================================
   8) تقرير تكامل البيانات

   كل فحص هنا يقابل حالة مالية غير منطقية مطلوب منعها. الفحص لا
   يمنع بذاته — المنع في القيود والمعاملات — لكنه يكشف ما تسرّب قبل
   وجودها، وما قد يتسرّب من مسار لم يخطر على البال.
   ============================================================ */

/* ============================================================
   أحداث الدفع المعلّقة — KANAF-ORD-0003 N-02/ج
   حدث لم يُقبل (عدم مطابقة أو تعذّر تحقق مؤقت) يُحفظ في payment_event_holds بلا أثر مالي.
   • القائمة: payments:view (المحاسب، الدعم، المدير، المالك) — معرّفات آمنة والمتوقع والوارد والسبب،
     لا الحمولة الخام (تلك خلف webhooks:view_payload كما كانت).
   • إعادة الفحص: payments:reconcile — تقرأ دليل المزوّد **دائماً** حين للحجز معرّف دفعة (مستقلةً عن
     KANAF_PAYMENT_PROVIDER_VERIFY الذي يحكم التحقق التلقائي في مسار webhook وحده — ORD-0004 COR-03،
     كما تفعل المطابقة القائمة)، ثم تمرره على المحقق نفسه تحت القفل (settlePaymentEvent). تعذّر المزوّد
     ← 503 والحجز يبقى مفتوحاً؛ لا سقوط إلى الحمولة المحفوظة دليلَ قبول. بلا معرّف دفعة: الحمولة المحفوظة
     وحدها (فلا قبول ممكن). لا «اجعلها مدفوعة»، ولا تحرير حالة يدوي: القبول يأتي من الدليل وحده.
   • الإغلاق بلا أثر: payments:reconcile، بسبب مكتوب — يغلق الاستثناء بعد فحصه ولا يمس مالاً.
   ============================================================ */
const HOLD_LABELS = {
  missing_payment_id: "معرّف الدفعة غائب", status_mismatch: "نوع الحدث يناقض حالة الدفعة",
  invoice_identity_conflict: "تعارض معرّفات الفاتورة", payment_invoice_conflict: "الدفعة مسجّلة لفاتورة أو مستخدم آخر",
  second_payment_for_paid_invoice: "دفعة ثانية لفاتورة مسدَّدة", invoice_not_payable: "الفاتورة لا تقبل دفعاً",
  amount_missing: "المبلغ غائب", amount_invalid: "المبلغ غير صالح", amount_mismatch: "المبلغ لا يطابق الفاتورة",
  currency_missing: "العملة غائبة", currency_invalid: "العملة غير صالحة", currency_mismatch: "العملة لا تطابق الفاتورة",
  legacy_currency_unverifiable: "فاتورة قديمة وتغيّرت العملة بعد إنشائها", provider_disagrees: "المزوّد يخالف الحدث",
  provider_unverified: "تعذّر التحقق من المزوّد مؤقتاً", refund_amount_missing: "إجمالي الاسترداد غائب",
  refund_amount_invalid: "إجمالي الاسترداد غير صالح", refund_currency_mismatch: "عملة الاسترداد لا تطابق الدفعة",
  refund_total_conflict: "حقلا إجمالي الاسترداد (refunded و refunded_amount) مختلفان",
};
const holdOut = (h) => ({
  id: h.id, kind: h.kind, reason: h.reason, reasonLabel: HOLD_LABELS[h.reason] || h.reason, source: h.source,
  eventType: h.event_type, providerPaymentId: h.provider_payment_id, invoiceId: h.invoice_id, webhookEventId: h.webhook_event_id,
  expected: h.expected, received: h.received, status: h.status, resolution: h.resolution, seenCount: h.seen_count,
  createdAt: h.created_at, updatedAt: h.updated_at, resolvedAt: h.resolved_at,
  nextStep: h.status !== "open" ? null
    : !h.provider_payment_id ? "لا معرّف دفعة: لا قبول ممكن — افحص لدى المزوّد ثم أغلق بسبب"
    : h.kind === "verification_unavailable" ? "أعد الفحص لاحقاً: يقرأ الدفعة من المزوّد الآن"
    : "«إعادة الفحص» تقرأ الدفعة من المزوّد الآن؛ تُقبل فقط إن طابقت الفاتورة",
});

billingRouter.get("/payment-holds", requireAdminAuth, requirePermission("payments:view"), async (req, res) => {
  try {
    const status = ["open", "resolved", "dismissed", "all"].includes(req.query.status) ? req.query.status : "open";
    const { rows } = await query(
      `SELECT * FROM payment_event_holds ${status === "all" ? "" : "WHERE status = $1"} ORDER BY created_at DESC LIMIT 200`,
      status === "all" ? [] : [status]);
    res.json({ holds: rows.map(holdOut) });
  } catch (err) {
    return serverError(res, err, "admin/billing:holds-list", req);
  }
});

const holdOwner = async (req) => {
  const { rows } = await query(
    `SELECT i.user_id FROM payment_event_holds h JOIN invoices i ON i.id = h.invoice_id WHERE h.id = $1`, [req.params.id]);
  return rows[0]?.user_id || null;
};

billingRouter.post(
  "/payment-holds/:id/recheck",
  requireAdminAuth, requirePermission("payments:reconcile"), requireUuidParam("id"),
  requireReasonAndLog("payment_hold_recheck", { resolveTargetUserId: holdOwner }),
  async (req, res) => {
    try {
      const { rows } = await query(`SELECT * FROM payment_event_holds WHERE id = $1`, [req.params.id]);
      const h = rows[0];
      if (!h) return res.status(404).json({ error: "not_found" });
      if (h.status !== "open") return res.status(409).json({ error: "hold_not_open", status: h.status });
      let body = null, providerData = null;
      const { rows: ev } = h.webhook_event_id
        ? await query(`SELECT payload FROM webhook_events WHERE id = $1`, [h.webhook_event_id]) : { rows: [] };
      if (h.provider_payment_id) {
        const f = await fetchProviderPayment(fetchPayment, h.provider_payment_id);
        if (!f.ok) {
          await logAdminAction({
            adminUserId: req.admin.id, action: "payment_hold_recheck",
            oldValue: { status: h.status, reason: h.reason }, newValue: { outcome: "provider_unavailable", held: true },
            reason: String(req.body?.reason || req.query?.reason), metadata: { hold_id: h.id, provider_checked: false, provider_error: f.error }, ipAddress: req.ip,
          });
          return serverError(res, Object.assign(new Error(`provider unavailable: ${f.error}`), { code: "provider_unavailable" }), "admin/billing:hold-recheck", req,
            { status: 503, body: { error: "provider_unavailable", held: true, detail: f.error } });
        }
        providerData = f.data;
        body = { id: null, type: h.event_type, data: f.data };
      } else if (ev[0]) {
        body = ev[0].payload;
      } else {
        return res.status(409).json({ error: "no_provider_payment_id" });
      }
      const { result } = await settlePaymentEvent({ eventType: h.event_type, body, source: "recheck", providerData, webhookEventId: h.webhook_event_id });
      /* الحكم من حالة الحجز بعد التسوية لا من غياب held في النتيجة: دليل لا يرتبط بالفاتورة
         (unmatched_invoice مثلاً) لا يُحجز من جديد ولا يحل الحجز — فهو «ما زال محجوزاً» لا «طابق». */
      const { rows: [after] } = await query(`SELECT status FROM payment_event_holds WHERE id = $1`, [h.id]);
      const stillHeld = after?.status === "open" || Boolean(result.held);
      await logAdminAction({
        adminUserId: req.admin.id, action: "payment_hold_recheck",
        oldValue: { status: h.status, reason: h.reason }, newValue: { outcome: result.outcome, held: stillHeld, holdStatus: after?.status || null },
        reason: String(req.body?.reason || req.query?.reason), metadata: { hold_id: h.id, provider_checked: Boolean(providerData) }, ipAddress: req.ip,
      });
      res.json({ ok: !stillHeld, outcome: result.outcome, held: stillHeld, holdStatus: after?.status || null,
        holdReason: result.holdReason || (stillHeld ? result.outcome : null), providerChecked: Boolean(providerData) });
    } catch (err) {
      return serverError(res, err, "admin/billing:hold-recheck", req, { body: { error: "recheck_failed" } });
    }
  }
);

billingRouter.post(
  "/payment-holds/:id/dismiss",
  requireAdminAuth, requirePermission("payments:reconcile"), requireUuidParam("id"),
  requireReasonAndLog("payment_hold_dismiss", { resolveTargetUserId: holdOwner }),
  async (req, res) => {
    try {
      const reason = String(req.body?.reason || req.query?.reason);
      const { rows } = await query(
        `UPDATE payment_event_holds SET status = 'dismissed', resolution = $2::jsonb, resolved_at = now(), updated_at = now()
          WHERE id = $1 AND status = 'open' RETURNING id`,
        [req.params.id, JSON.stringify({ by: req.admin.id, action: "dismissed_without_money_effect", reason })]);
      if (!rows[0]) return res.status(409).json({ error: "hold_not_open" });
      await logAdminAction({
        adminUserId: req.admin.id, action: "payment_hold_dismiss", oldValue: { status: "open" }, newValue: { status: "dismissed" },
        reason, metadata: { hold_id: req.params.id }, ipAddress: req.ip,
      });
      res.json({ ok: true });
    } catch (err) {
      return serverError(res, err, "admin/billing:hold-dismiss", req);
    }
  }
);

billingRouter.get("/integrity", requireAdminAuth, requirePermission("reports:view_integrity"), async (req, res) => {
  try {
    const [
      { rows: subsNoPayment },
      { rows: paidInvoiceFailedPayment },
      { rows: dupTxn },
      { rows: dupInvoiceNumber },
      { rows: orphanInvoices },
      { rows: overRefunded },
      { rows: refundsNoCreditNote },
      { rows: paidNoZatca },
      { rows: orphanPayments },
      { rows: openHolds },
    ] = await Promise.all([
      // اشتراك فعّال بلا أي دفعة ناجحة، وسعره أكبر من صفر.
      query(
        `SELECT s.id, s.user_id, s.plan_id, s.current_period_end
         FROM (SELECT DISTINCT ON (user_id) * FROM subscriptions ORDER BY user_id, created_at DESC) s
         WHERE ${entitledSql("s")}
           AND NOT EXISTS (
             SELECT 1 FROM payments p
             WHERE p.user_id = s.user_id AND p.status IN ('paid','partially_refunded')
           )
         LIMIT 100`
      ),
      // فاتورة مدفوعة ودفعتها فاشلة — تناقض صريح.
      query(
        `SELECT i.id AS invoice_id, i.zatca_invoice_number, p.id AS payment_id, p.status AS payment_status
         FROM invoices i JOIN payments p ON p.invoice_id = i.id
         WHERE i.status = 'paid' AND p.status = 'failed'
           AND NOT EXISTS (SELECT 1 FROM payments p2 WHERE p2.invoice_id = i.id AND p2.status IN ('paid','refunded','partially_refunded'))
         LIMIT 100`
      ),
      // أرقام معاملات مكررة. الفهرس الفريد على payments يمنعها من
      // الآن، ولا فهرس فريد على invoices.provider_payment_id — فيبقى الفحص.
      // (كان ذلك لقيد الملكية؛ القيد سقط منذ ORD-0012 وصار الفهرس ممكناً بترحيلة — KANAF-ORD-0014 §2.8)
      query(
        `SELECT provider_payment_id, count(*)::int AS n FROM invoices
         WHERE provider_payment_id IS NOT NULL
         GROUP BY 1 HAVING count(*) > 1 LIMIT 100`
      ),
      query(
        `SELECT zatca_invoice_number, count(*)::int AS n FROM invoices
         WHERE zatca_invoice_number IS NOT NULL
         GROUP BY 1 HAVING count(*) > 1 LIMIT 100`
      ),
      // فاتورة مدفوعة لا تشير إلى اشتراك — يتيمة من جهة الاشتراك.
      query(
        `SELECT id, user_id, plan_id, amount_sar, created_at FROM invoices
         WHERE status IN ('paid','refunded') AND subscription_id IS NULL LIMIT 100`
      ),
      query(
        `SELECT id, user_id, amount, refunded_amount FROM payments
         WHERE refunded_amount > amount LIMIT 100`
      ),
      query(
        `SELECT r.id, r.payment_id, r.amount, r.created_at FROM refunds r
         WHERE r.status = 'succeeded' AND r.credit_note_id IS NULL LIMIT 100`
      ),
      query(
        `SELECT id, user_id, amount_sar, created_at FROM invoices
         WHERE status = 'paid' AND zatca_invoice_number IS NULL LIMIT 100`
      ),
      // دفعة تشير إلى فاتورة غير موجودة — الرابط منطقي بلا قيد
      // مرجعي (انظر رأس الترحيل 004)، فهذا هو ما يعوّض عنه.
      query(
        `SELECT p.id, p.invoice_id FROM payments p
         WHERE NOT EXISTS (SELECT 1 FROM invoices i WHERE i.id = p.invoice_id) LIMIT 100`
      ),
      // حدث دفع محجوز لم يُفصل فيه (ORD-0003 N-02): مال قد يكون حُصِّل بلا تفعيل.
      query(
        `SELECT id, kind, reason, source, event_type, provider_payment_id, invoice_id, seen_count, created_at
         FROM payment_event_holds WHERE status = 'open' ORDER BY created_at LIMIT 100`
      ),
    ]);

    const checks = [
      { key: "active_subscription_without_successful_payment", severity: "high",
        description: "اشتراك ساري المفعول بلا أي دفعة ناجحة على الحساب.",
        count: subsNoPayment.length, samples: subsNoPayment },
      { key: "paid_invoice_with_failed_payment_only", severity: "high",
        description: "فاتورة معلّمة مدفوعة وكل دفعاتها فاشلة.",
        count: paidInvoiceFailedPayment.length, samples: paidInvoiceFailedPayment },
      { key: "duplicate_transaction_ids", severity: "high",
        description: "رقم معاملة واحد لدى المزوّد مرتبط بأكثر من فاتورة.",
        count: dupTxn.length, samples: dupTxn },
      { key: "duplicate_invoice_numbers", severity: "critical",
        description: "رقم فاتورة ضريبية مكرر. يمنعه قيد فريد، ووجوده هنا يعني تلاعباً مباشراً بالقاعدة.",
        count: dupInvoiceNumber.length, samples: dupInvoiceNumber },
      { key: "orphan_paid_invoices", severity: "medium",
        description: "فاتورة مدفوعة غير مرتبطة بأي اشتراك.",
        count: orphanInvoices.length, samples: orphanInvoices },
      { key: "refund_exceeds_captured", severity: "critical",
        description: "مبلغ مسترد أكبر من المحصَّل. يمنعه قيد CHECK على الجدول.",
        count: overRefunded.length, samples: overRefunded },
      { key: "succeeded_refund_without_credit_note", severity: "medium",
        description: "استرداد نجح دون إصدار إشعار دائن — يحتاج تسوية يدوية.",
        count: refundsNoCreditNote.length, samples: refundsNoCreditNote },
      { key: "paid_invoice_without_tax_number", severity: "high",
        description: "فاتورة مدفوعة بلا رقم ضريبي. أعد التوليد من صفحة الفواتير بعد ضبط الإعدادات الضريبية.",
        count: paidNoZatca.length, samples: paidNoZatca },
      { key: "payment_pointing_to_missing_invoice", severity: "high",
        description: "دفعة تشير إلى فاتورة غير موجودة.",
        count: orphanPayments.length, samples: orphanPayments },
      { key: "open_payment_event_holds", severity: "high",
        description: "حدث دفع محجوز (عدم مطابقة أو تعذّر تحقق) بلا فصل. افتحه من «أحداث الدفع المحجوزة».",
        count: openHolds.length, samples: openHolds },
    ];

    const totalIssues = checks.reduce((sum, c) => sum + c.count, 0);
    res.json({ ok: totalIssues === 0, totalIssues, checkedAt: new Date().toISOString(), checks });
  } catch (err) {
    return fail(res, err, "admin/billing:integrity", req);
  }
});

/* ============================================================
   9) الإعداد المالي المركزي
   ============================================================ */

billingRouter.get("/settings", requireAdminAuth, requirePermission("billing_settings:view"), async (req, res) => {
  try {
    const settings = await getBillingSettings();
    const { rows } = await query(`SELECT updated_at, updated_by FROM billing_settings LIMIT 1`);
    res.json({ settings: { ...settings, updatedAt: rows[0]?.updated_at || null } });
  } catch (err) {
    return fail(res, err, "admin/billing", req);
  }
});

/**
 * PUT /admin/billing/settings  { vatRate?, pricesIncludeVat?, currency?, reportingTimezone?, reason }
 *
 * محصور بـowner ومشروط بسبب مكتوب: تغيير النسبة يغيّر كل فاتورة
 * تصدر بعده. الفواتير الصادرة لا تتأثر — نسبتها مجمّدة في
 * invoice_state وقت إصدارها.
 */
billingRouter.put(
  "/settings",
  requireAdminAuth,
  requirePermission("billing_settings:edit"),
  // إعداد عام للنظام كله — لا مستخدم هدفاً له.
  requireReasonAndLog("update_billing_settings", { resolveTargetUserId: () => null }),
  async (req, res) => {
    try {
      const { vatRate, pricesIncludeVat, currency, reportingTimezone,
              invoiceNumberPrefix, creditNoteNumberPrefix } = req.body || {};

      if (vatRate !== undefined) {
        // Number("") = 0 — حقل فارغ كان يحفظ ضريبة 0% لكل فاتورة قادمة (KANAF-ORD-0001، تدقيق البطاقات)
        if (vatRate === null || (typeof vatRate === "string" && vatRate.trim() === "")) {
          return res.status(400).json({ error: "vat_rate_required", message: "النسبة مطلوبة: 0.15 لخمسة عشر بالمئة." });
        }
        const r = Number(vatRate);
        if (!Number.isFinite(r) || r < 0 || r >= 1) {
          return res.status(400).json({
            error: "vat_rate_must_be_between_0_and_1",
            message: "النسبة تُكتب ككسر عشري: 0.15 لخمسة عشر بالمئة، لا 15.",
          });
        }
      }
      if (currency !== undefined && !/^[A-Z]{3}$/.test(String(currency))) {
        return res.status(400).json({ error: "currency_must_be_3_letter_code" });
      }
      if (reportingTimezone !== undefined) {
        // تحقق حقيقي من صلاحية المنطقة بدل قبول أي نص: منطقة خاطئة
        // تكسر كل استعلامات المؤشرات لاحقاً بخطأ غامض.
        try { new Intl.DateTimeFormat("en", { timeZone: String(reportingTimezone) }); }
        catch { return res.status(400).json({ error: "invalid_timezone" }); }
      }

      const before = await getBillingSettings();

      const { rows } = await query(
        `UPDATE billing_settings SET
           vat_rate = COALESCE($1, vat_rate),
           prices_include_vat = COALESCE($2, prices_include_vat),
           currency = COALESCE($3, currency),
           reporting_timezone = COALESCE($4, reporting_timezone),
           invoice_number_prefix = COALESCE($5, invoice_number_prefix),
           credit_note_number_prefix = COALESCE($6, credit_note_number_prefix),
           updated_by = $7, updated_at = now()
         WHERE singleton = true
         RETURNING vat_rate, prices_include_vat, currency, reporting_timezone,
                   invoice_number_prefix, credit_note_number_prefix, updated_at`,
        [
          vatRate === undefined ? null : Number(vatRate),
          pricesIncludeVat === undefined ? null : !!pricesIncludeVat,
          currency === undefined ? null : String(currency),
          reportingTimezone === undefined ? null : String(reportingTimezone),
          invoiceNumberPrefix === undefined ? null : String(invoiceNumberPrefix),
          creditNoteNumberPrefix === undefined ? null : String(creditNoteNumberPrefix),
          req.admin.id,
        ]
      );
      if (!rows[0]) return res.status(404).json({ error: "settings_row_missing_run_migration_004" });

      await logAdminAction({
        adminUserId: req.admin.id, action: "update_billing_settings",
        oldValue: { vatRate: before.vatRate, currency: before.currency, pricesIncludeVat: before.pricesIncludeVat, reportingTimezone: before.reportingTimezone },
        newValue: {
          vatRate: Number(rows[0].vat_rate), currency: rows[0].currency,
          pricesIncludeVat: rows[0].prices_include_vat, reportingTimezone: rows[0].reporting_timezone,
        },
        reason: String(req.body?.reason || req.query?.reason), ipAddress: req.ip,
      });

      res.json({ settings: rows[0] });
    } catch (err) {
      return fail(res, err, "admin/billing:settings-update", req);
    }
  }
);

/* ============================================================
   10) User 360 — كل ما يخص مستخدماً واحداً مالياً في نداء واحد
   ============================================================ */

billingRouter.get("/users/:id/billing", requireAdminAuth, requirePermission("billing:view_user"), requireUuidParam("id"), async (req, res) => {
  try {
    const userId = req.params.id;
    const settings = await getBillingSettings();

    const [{ rows: subs }, { rows: pays }, { rows: invs }, { rows: notes }, { rows: refs }] = await Promise.all([
      query(
        `SELECT s.id, s.plan_id, sp.name AS plan_name, s.status AS stored_status,
                ${effectiveStatusSql("s", "ss")} AS status,
                ${entitledSql("s")} AS entitled,
                s.started_at, ss.current_period_start, s.current_period_end,
                s.canceled_at, ss.cancel_at_period_end, ss.billing_cycle,
                ss.plan_price_sar, COALESCE(ss.currency, 'SAR') AS currency,
                s.payment_provider AS provider, ss.renewal_mode, s.created_at
         FROM subscriptions s
         LEFT JOIN subscription_state ss ON ss.subscription_id = s.id
         LEFT JOIN subscription_plans sp ON sp.plan_key = s.plan_id
         WHERE s.user_id = $1 ORDER BY s.created_at DESC`,
        [userId]
      ),
      query(
        `SELECT p.id, p.invoice_id, p.subscription_id, p.amount, p.currency, p.method,
                p.card_brand, p.card_last4, p.provider, p.provider_payment_id AS transaction_id,
                p.status, p.failure_reason, p.refunded_amount, p.captured_at, p.created_at
         FROM payments p WHERE p.user_id = $1 ORDER BY p.created_at DESC LIMIT 100`,
        [userId]
      ),
      query(
        `SELECT i.id, i.zatca_invoice_number AS invoice_number, i.subscription_id, i.plan_id,
                i.amount_sar, i.subtotal_sar, i.vat_sar, i.status, i.zatca_issued_at, i.created_at,
                COALESCE(st.currency, 'SAR') AS currency, st.vat_rate,
                (i.pdf_data IS NOT NULL) AS has_pdf
         FROM invoices i LEFT JOIN invoice_state st ON st.invoice_id = i.id
         WHERE i.user_id = $1 ORDER BY i.created_at DESC LIMIT 100`,
        [userId]
      ),
      query(
        `SELECT cn.id, cn.zatca_credit_note_number AS credit_note_number, cn.amount_sar,
                cn.reason, cn.zatca_issued_at, i.zatca_invoice_number AS original_invoice_number
         FROM credit_notes cn JOIN invoices i ON i.id = cn.original_invoice_id
         WHERE cn.user_id = $1 ORDER BY cn.zatca_issued_at DESC LIMIT 50`,
        [userId]
      ),
      query(
        `SELECT id, payment_id, amount, kind, status, reason, initiated_by, created_at
         FROM refunds WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50`,
        [userId]
      ),
    ]);

    const lifetimeGross = pays
      .filter((p) => ["paid", "refunded", "partially_refunded"].includes(p.status))
      .reduce((s, p) => s + Number(p.amount), 0);
    const lifetimeRefunded = pays.reduce((s, p) => s + Number(p.refunded_amount || 0), 0);

    res.json({
      userId,
      currency: settings.currency,
      currentSubscription: subs[0] || null,
      subscriptions: subs,
      payments: pays,
      invoices: invs,
      creditNotes: notes,
      refunds: refs,
      totals: {
        lifetimeGross: Number(lifetimeGross.toFixed(2)),
        lifetimeRefunded: Number(lifetimeRefunded.toFixed(2)),
        lifetimeNet: Number((lifetimeGross - lifetimeRefunded).toFixed(2)),
      },
    });
  } catch (err) {
    return fail(res, err, "admin/billing:user-360", req);
  }
});

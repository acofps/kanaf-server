import { query } from "../db/pool.js";
import { renderMessage } from "./messages.js";
import { sendSystemEmail, logSystemMessage } from "./system-log.js";
import { notifyUser } from "./service.js";
import { documentReadySql, waitQoyod } from "../integrations/qoyod.js";

/* ============================================================
   بريد تأكيد الاشتراك مع الفاتورة — KANAF-ORD-0035/6

   متى يُرسل: بعد تثبيت معاملة المال، وبعد محاولة إصدار الفاتورة الضريبية، وحين
   تكون النتيجة subscription_activated وحدها، أي اشتراكاً جديداً. أما
   renewal_activated (تمديد اشتراك ساري) فلا يُرسل فيها هذا البريد.

   منع التكرار مرساته الدفعة:
   1) المعالج لا يعيد subscription_activated إلا مرة واحدة لكل دفعة. الحدث المكرر
      يجد الدفعة نهائية تحت القفل فيعود payment_already_recorded، فلا يصل إلى هنا.
   2) وفوق ذلك، يُحجز صفّ في subscription_confirmation_sends مفتاحه payment_id
      قبل الإرسال (INSERT … ON CONFLICT DO NOTHING). نداءان للدفعة نفسها، ولو
      متزامنين، يحجز أحدهما الصفّ والآخر لا يرسل.
      وإن تعذّر الحجز (الترحيل 029 غير مطبَّق مثلاً) فلا إرسال: الصمت أهون من التكرار.

   🔴 لا يرمي أبداً. يعمل خارج معاملة المال، فلا يقدر أن يُفشل التفعيل أو يُرجعه.
      أي خطأ يُسجَّل سطراً بلا نص ولا عنوان، ويعود { sent:false, reason }.
   🔴 رسالة خدمة: renderEmail بنوع service، فلا رابط إلغاء اشتراك.
   ============================================================ */

const KEY = "subscription_confirmed";
/* الفاتورة الضريبية تُرفق إن وُجد ملفها وكان دون هذا الحدّ؛ وإلا يُكتفى بالإحالة إلى التطبيق.
   الملف المولَّد اليوم بحدود عشرات الكيلوبايتات (يُقاس في test-64)؛ الحدّ حارس لا قيد عملي. */
export const MAX_ATTACHMENT_BYTES = 2 * 1024 * 1024;

export const INVOICE_NOTE = {
  attached: "فاتورتك الضريبية مرفقة بهذه الرسالة (PDF)، وتجدها أيضاً في التطبيق: «حسابي» ← «الفواتير».",
  in_app: "تجد فاتورتك الضريبية في التطبيق: «حسابي» ← «الفواتير».",
};

const riyadhDay = (d) => (d ? new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Riyadh", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(d)) : "—");
const money = (n, cur) => (String(cur || "SAR").toUpperCase() === "SAR" ? `${Number(n).toFixed(2)} ر.س` : `${Number(n).toFixed(2)} ${cur}`);

/* حتى تنتظره الاختبارات: الإرسال لا يُنتظر في مسار الدفع، فيبقى وعده هنا حتى يستقر. */
const inflight = new Set();
export function confirmationsSettled() { return Promise.allSettled([...inflight]); }

/** يُستدعى من settlePaymentEvent بلا await. لا يرمي، ولا يرفض وعده. */
export function queueSubscriptionConfirmation(result) {
  const p = sendSubscriptionConfirmation(result).catch(() => ({ sent: false, reason: "unexpected" }));
  inflight.add(p);
  p.finally(() => inflight.delete(p));
  return p;
}

/** ملف الفاتورة لإرفاقه: ينتظر تذكرة قيود إن كان الربط مفعّلاً. لا يرمي؛ null = يُحال إلى التطبيق. */
export async function invoicePdfForEmail(invoiceId) {
  try {
    await waitQoyod(invoiceId);
    const { rows: [i] } = await query(`SELECT i.pdf_data FROM invoices i WHERE i.id = $1 AND i.zatca_invoice_number IS NOT NULL AND ${documentReadySql("i.id")}`, [invoiceId]);
    return i?.pdf_data && i.pdf_data.length <= MAX_ATTACHMENT_BYTES ? i.pdf_data : null;
  } catch { return null; }
}

export async function sendSubscriptionConfirmation(result) {
  try {
    if (!result || result.outcome !== "subscription_activated" || !result.paymentId) return { sent: false, reason: "not_a_new_subscription" };
    if (result.invoiceId) await waitQoyod(result.invoiceId); // KANAF-ORD-0056: الملف المرفق نسخة قيود إن كان الربط مفعّلاً

    const { rows: [row] } = await query(
      `SELECT p.id AS payment_id, p.amount, p.currency, p.status AS payment_status,
              i.id AS invoice_id, i.zatca_invoice_number, CASE WHEN ${documentReadySql("i.id")} THEN i.pdf_data END AS pdf_data,
              u.id AS user_id, u.name, u.email, u.deleted_at,
              sp.name AS plan_name,
              COALESCE(ist.period_start, ss.current_period_start) AS period_start,
              COALESCE(ist.period_end, s.current_period_end) AS period_end
         FROM payments p
         JOIN invoices i ON i.id = p.invoice_id
         JOIN users u ON u.id = p.user_id
         LEFT JOIN subscription_plans sp ON sp.plan_key = i.plan_id
         LEFT JOIN subscriptions s ON s.id = $2
         LEFT JOIN subscription_state ss ON ss.subscription_id = s.id
         LEFT JOIN invoice_state ist ON ist.invoice_id = i.id
        WHERE p.id = $1`,
      [result.paymentId, result.subscriptionId || null]);
    if (!row) return { sent: false, reason: "payment_not_found" };
    if (row.deleted_at || !row.email) return { sent: false, reason: "no_recipient" };
    if (row.payment_status !== "paid") return { sent: false, reason: "payment_not_paid" };

    // الحجز قبل الإرسال — مرساة الدفعة.
    let claimed;
    try {
      ({ rows: claimed } = await query(
        `INSERT INTO subscription_confirmation_sends (payment_id, user_id) VALUES ($1, $2)
         ON CONFLICT (payment_id) DO NOTHING RETURNING payment_id`, [row.payment_id, row.user_id]));
    } catch (err) {
      console.error(`[subscription-confirmation] تعذّر حجز الإرسال (${err?.code || "error"}) — لم يُرسل شيء.`);
      return { sent: false, reason: "claim_failed" };
    }
    if (!claimed.length) return { sent: false, reason: "already_sent" };

    const pdf = row.pdf_data && row.zatca_invoice_number && row.pdf_data.length <= MAX_ATTACHMENT_BYTES ? row.pdf_data : null;
    const vars = {
      name: row.name || "",
      plan: row.plan_name || "",
      amount: money(row.amount, row.currency),
      start_date: riyadhDay(row.period_start),
      end_date: riyadhDay(row.period_end),
      invoice_number: row.zatca_invoice_number || "—",
      invoice_note: pdf ? INVOICE_NOTE.attached : INVOICE_NOTE.in_app,
    };
    const m = await renderMessage(KEY, vars);
    const out = { sent: false, attached: Boolean(pdf), attachmentBytes: pdf ? pdf.length : 0, channels: {} };
    for (const ch of m.channels) {
      try {
        if (ch === "email") {
          const extra = pdf
            ? { ...m.extra, attachments: [...(m.extra.attachments || []), { filename: `${row.zatca_invoice_number}.pdf`, content: pdf, contentType: "application/pdf" }] }
            : m.extra;
          const r = await sendSystemEmail(KEY, row.email, m.subject, m.text, extra);
          out.channels.email = r && r.dev ? "skipped" : "sent";
          out.sent = out.sent || !(r && r.dev);
        } else if (ch === "in_app") {
          await notifyUser(row.user_id, { title: m.subject, body: m.text, kind: "success", source: "billing", dedupKey: `${KEY}:${row.payment_id}` });
          await logSystemMessage({ userId: row.user_id, kind: KEY, channel: "in_app", status: "sent" });
          out.channels.in_app = "sent";
        }
      } catch (err) {
        // sendSystemEmail سجّلت الفشل بلا نص؛ هنا سطر بلا عنوان ولا نص.
        out.channels[ch] = "failed";
        console.error(`[subscription-confirmation] تعذّر الإرسال عبر ${ch}:`, err?.code || "error");
      }
    }
    try {
      await query(`UPDATE subscription_confirmation_sends SET status = $2, attached = $3, finished_at = now() WHERE payment_id = $1`,
        [row.payment_id, out.channels.email || (out.channels.in_app ? "sent" : "skipped"), out.attached]);
    } catch { /* حالة الحجز للعرض فقط */ }
    return out;
  } catch (err) {
    console.error("[subscription-confirmation] خطأ غير متوقع — التفعيل لم يتأثر:", err?.code || "error");
    return { sent: false, reason: "error" };
  }
}

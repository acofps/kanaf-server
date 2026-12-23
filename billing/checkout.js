import { query } from "../db/pool.js";
import { autorenewEnabled } from "./payment-methods.js";
import {
  CONSENT_VERSION, frozenRenewalAmount, grantConsent, revokeConsent,
} from "./autorenew.js";
import { getUserSubscription } from "./subscription.js";

/* ============================================================
   التجديد التلقائي عند الدفع — KANAF-ORD-0038 §2 و§3

   1) عند إنشاء فاتورة الدفع المضمَّن: يُبنى العرض الذي تراه صفحة الدفع قبل الضغط
      (نصّ الموافقة، و«تدفع اليوم»، و«يتجدد بـ») ويُحفظ في invoice_checkouts في معاملة الفاتورة.
   2) بعد تثبيت المال وحفظ البطاقة: تُنشأ الموافقة من ذلك الصفّ وحده — النصّ المعروض حرفاً
      والمبلغ المعروض — عبر grantConsent بتحقّقاتها كلها.

   ما يُعرض ومتى:
     • المفتاح AUTORENEW_ENABLED معطَّل ← لا عرض ولا حفظ بطاقة (لا وعد لا يُوفى، ولا بطاقة بلا غرض).
     • العضو مستحقّ الآن وتجديده التلقائي سارٍ على الباقة نفسها ← الدفعة تمديد، وموافقته باقية كما هي؛
       فلا عرض ولا حفظ بطاقة.
     • غير ذلك ← عرض كامل، وsave_card مفعَّل افتراضاً (§1-3). ويشمل مشتركاً سارياً بلا تجديد تلقائي يدفع
       من جديد (KANAF-ORD-0060، قرار المالك 23 ديسمبر 2026: كل اشتراك يتجدد تلقائياً من بطاقته).
   ============================================================ */

/* ============================================================
   🔴 ورقة الدفع وسجلّها — KANAF-ORD-0038-أ

   قرار المالك: لا فقرة موافقة في ورقة الدفع؛ التفاصيل في شروط الاستخدام. فما يُخزَّن في
   consent_text («النصّ الذي رآه العميل»، حجّة عند النزاع) صار سجلَّ ما ظهر في الورقة فعلاً،
   لا فقرةً لم تُعرض. ولكي يكون المخزَّن هو المعروض حرفاً، الخادم يملك نصوص الورقة كلها
   (العنوان، «تدفع اليوم»، «يتجدد بـ»، نصّ الزرّ) والتطبيق يعرضها كما تصله، ومنها يُبنى السجلّ.
   ============================================================ */
export const TERMS_URL = "https://tanfs.net/terms.html";
const sarText = (n) => `${Number(n).toFixed(2)} ريال`;

/** مدة التجديد من مدة الباقة (duration_days)، بأشهر تقويمية: 30→«كل شهر»، 182→«كل 6 أشهر»، 365→«كل سنة». */
export function renewalPeriodLabel(durationDays) {
  const d = Number(durationDays);
  if (!(d > 0)) return null;
  const months = Math.round(d / 30.4375);
  if (months >= 12 && months % 12 === 0) {
    const y = months / 12;
    return y === 1 ? "كل سنة" : y === 2 ? "كل سنتين" : y <= 10 ? `كل ${y} سنوات` : `كل ${y} سنة`;
  }
  if (months >= 1) return months === 1 ? "كل شهر" : months === 2 ? "كل شهرين" : months <= 10 ? `كل ${months} أشهر` : `كل ${months} شهراً`;
  return d === 1 ? "كل يوم" : d === 2 ? "كل يومين" : d <= 10 ? `كل ${d} أيام` : `كل ${d} يوماً`;
}

/** نصوص الورقة كما تُعرض، وسجلّها كما يُخزَّن. سطر في السجلّ لكل عنصر ظاهر، بقيمته حرفاً. */
export function checkoutScreen({ planName, dueTodaySar, renewalAmountSar, durationDays }) {
  const screen = {
    title: `الدفع — ${planName}`,
    dueToday: { label: "تدفع اليوم", value: sarText(dueTodaySar) },
    renews: { label: "يتجدد بـ", value: `${sarText(renewalAmountSar)} ${renewalPeriodLabel(durationDays)}` },
    payButton: `ادفع ${sarText(dueTodaySar)} وفعّل التجديد التلقائي`,
  };
  const record = [
    "سجلّ ورقة الدفع — ما ظهر فيها للعميل عن الباقة والمبلغ والتجديد قبل أن يضغط زرّ الدفع، بنصّه حرفاً:",
    `عنوان الورقة: ${screen.title}`,
    `${screen.dueToday.label}: ${screen.dueToday.value}`,
    `${screen.renews.label}: ${screen.renews.value}`,
    `الزرّ الذي ضغطه: ${screen.payButton}`,
    `مرجع التفاصيل: شروط الاستخدام المنشورة على ${TERMS_URL} — لم يُعرض نصّها ولا رابطها في ورقة الدفع.`,
  ].join("\n");
  return { screen, record };
}

/** العرض لدفعة جديدة، أو null. لا يكتب شيئاً. */
export async function checkoutAutorenewOffer(userId, plan, amountDueSar) {
  if (!autorenewEnabled()) return null;
  if (!(Number(plan.price_sar) > 0)) return null;
  const sub = await getUserSubscription(userId);
  if (sub && sub.entitled === true) {
    const { rows: [live] } = await query(
      `SELECT 1 FROM autorenew_consents WHERE user_id = $1 AND revoked_at IS NULL AND plan_key = $2`, [userId, plan.plan_key]);
    if (live) return null;
  }
  const renewalAmountSar = frozenRenewalAmount({ planPriceSar: plan.price_sar, amountPaidSar: amountDueSar });
  const { screen, record } = checkoutScreen({ planName: plan.name, dueTodaySar: amountDueSar, renewalAmountSar, durationDays: plan.duration_days });
  return { consentVersion: CONSENT_VERSION, renewalAmountSar, screen, consentText: record };
}

async function recordOutcome(invoiceId, outcome) {
  await query(`UPDATE invoice_checkouts SET autorenew_outcome = $2, autorenew_outcome_at = now() WHERE invoice_id = $1`,
    [invoiceId, String(outcome).slice(0, 120)]);
}

/**
 * بعد دفعة مثبَّتة (subscription_activated أو renewal_activated) وبعد محاولة حفظ البطاقة.
 * خارج معاملة المال، ولا يرمي أبداً: فشله لا يمسّ اشتراكاً ولا فاتورة. يعيد { consent, reason }
 * ويُسجَّل السبب على صفّ الفاتورة في invoice_checkouts (ومع نتيجة الحدث في webhook_events).
 */
export async function autoConsentAfterPayment(result, card) {
  try {
    const { rows: [inv] } = await query(
      `SELECT i.user_id, i.plan_id, ic.invoice_id AS has_checkout, ic.consent_version, ic.consent_text, ic.renewal_amount_sar
         FROM invoices i LEFT JOIN invoice_checkouts ic ON ic.invoice_id = i.id WHERE i.id = $1`, [result.invoiceId]);
    if (!inv) return { consent: false, reason: "invoice_not_found" };

    /* المبلغ مجمَّد على الموافقة لباقتها: دفعةٌ غيّرت باقة الاشتراك تُسقط موافقة الباقة السابقة
       (system/plan_changed) بدل أن تُجدِّد الباقة الجديدة بمبلغ القديمة. */
    const { rows: [live] } = await query(
      `SELECT subscription_id, plan_key FROM autorenew_consents WHERE user_id = $1 AND revoked_at IS NULL`, [inv.user_id]);
    if (live) {
      const sub = await getUserSubscription(inv.user_id);
      const why = !sub || sub.id !== live.subscription_id ? "subscription_replaced" : sub.plan_id !== live.plan_key ? "plan_changed" : null;
      if (why) await revokeConsent(inv.user_id, { by: "system", reason: why });
    }

    if (!inv.has_checkout) return { consent: false, reason: "no_checkout_offer" };
    let reason;
    if (!inv.consent_text) reason = "not_offered";
    else if (!["subscription_activated", "renewal_activated"].includes(result.outcome)) reason = `skipped:${result.outcome}`;
    else if (!card?.saved) reason = `card_not_saved:${card?.reason || "unknown"}`;
    else {
      const amount = Number(inv.renewal_amount_sar);
      const r = await grantConsent(inv.user_id, {
        consentVersion: inv.consent_version, amountSar: amount,
        shown: { text: inv.consent_text, amountSar: amount, planKey: inv.plan_id },
      });
      reason = r.status === 201 ? "consent_granted" : `consent_not_granted:${r.error}`;
    }
    await recordOutcome(result.invoiceId, reason);
    if (reason !== "consent_granted") console.log(`[autorenew] لا موافقة تلقائية للفاتورة ${String(result.invoiceId).slice(0, 8)}…: ${reason}`);
    return { consent: reason === "consent_granted", reason };
  } catch (err) {
    console.error("[autorenew] تعذّر إنشاء الموافقة بعد الدفع (الدفعة سليمة):", err?.code || err?.message || "error");
    try { await recordOutcome(result.invoiceId, "error"); } catch {}
    return { consent: false, reason: "error" };
  }
}

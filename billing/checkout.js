import { query } from "../db/pool.js";
import { autorenewEnabled } from "./payment-methods.js";
import {
  CONSENT_VERSION, consentText, money, frozenRenewalAmount, autorenewSettings, grantConsent, revokeConsent,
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
     • العضو مستحقّ الآن (اشتراك ساري) ← الدفعة ستكون تجديداً (renewal_activated)، ولا موافقة عند
       التجديد (§3-5)؛ فلا عرض ولا حفظ بطاقة. ومن له بطاقة بلا موافقة يفعّلها من «حسابي» (§3-6).
     • غير ذلك ← عرض كامل، وsave_card مفعَّل افتراضاً (§1-3).
   ============================================================ */

/** العرض لدفعة جديدة، أو null. لا يكتب شيئاً. */
export async function checkoutAutorenewOffer(userId, plan, amountDueSar) {
  if (!autorenewEnabled()) return null;
  if (!(Number(plan.price_sar) > 0)) return null;
  const sub = await getUserSubscription(userId);
  if (sub && sub.entitled === true) return null;
  const { noticeDays } = await autorenewSettings();
  const renewalAmountSar = frozenRenewalAmount({ planPriceSar: plan.price_sar, amountPaidSar: amountDueSar });
  return {
    consentVersion: CONSENT_VERSION,
    renewalAmountSar,
    consentText: consentText({ plan: plan.name, amount: money(renewalAmountSar), days: noticeDays }),
  };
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
    else if (result.outcome !== "subscription_activated") reason = `skipped:${result.outcome}`;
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

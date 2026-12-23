import { query, withTransaction } from "../db/pool.js";
import { fetchPayment } from "../payments/moyasar.js";
import { encryptSecret, decryptSecret, encryptionConfigured } from "../integrations/crypto.js";

/* ============================================================
   البطاقة المحفوظة — رمز المزوّد وحده (KANAF-ORD-0013 §7.1)

   لا رقم بطاقة ولا تاريخ انتهاء ولا CVV في أي مكان: المزوّد يحفظ البطاقة
   ويعطينا رمزاً (token) نخزّنه مشفّراً، ومعه العلامة وآخر أربعة أرقام للعرض.
   فكّ التشفير يجري في الخادم لحظة الخصم وحدها، ولا يُعاد الرمز في أي رد.
   ============================================================ */

export const autorenewEnabled = () => process.env.AUTORENEW_ENABLED === "1";

/** البطاقة الفعّالة للعرض: { id, brand, last4, created_at } أو null. */
export async function activeCard(userId, client) {
  const runner = client || { query };
  const { rows } = await runner.query(
    `SELECT id, card_brand AS brand, card_last4 AS last4, created_at FROM payment_methods WHERE user_id = $1 AND removed_at IS NULL`, [userId]);
  return rows[0] || null;
}

/** الرمز نفسه — للخصم وحده. */
export async function cardToken(paymentMethodId) {
  const { rows } = await query(
    `SELECT token_ciphertext AS ciphertext, token_iv AS iv, token_auth_tag AS auth_tag FROM payment_methods WHERE id = $1 AND removed_at IS NULL`,
    [paymentMethodId]);
  if (!rows[0]) return null;
  return decryptSecret(rows[0]);
}

/**
 * يحفظ بطاقة جديدة ويُخرج السابقة. استبدال البطاقة يُلغي موافقة التجديد القائمة
 * (revoked_by = system، card_replaced): الموافقة أُعطيت بنصّ يذكر البطاقة السابقة،
 * فلا تنتقل إلى بطاقة لم يوافق عليها العضو بنصّ. التطبيق يعرض الموافقة من جديد.
 */
export async function saveCard(userId, { provider, token, brand, last4 }) {
  if (!token || typeof token !== "string" || token.length > 300) return { saved: false, reason: "invalid_token" };
  if (!encryptionConfigured()) return { saved: false, reason: "encryption_not_configured" };
  const sealed = encryptSecret(token);
  return withTransaction(async (client) => {
    await client.query(`UPDATE payment_methods SET removed_at = now() WHERE user_id = $1 AND removed_at IS NULL`, [userId]);
    const revoked = await client.query(
      `UPDATE autorenew_consents SET revoked_at = now(), revoked_by = 'system', revoke_reason = 'card_replaced'
        WHERE user_id = $1 AND revoked_at IS NULL RETURNING id`, [userId]);
    if (revoked.rowCount) {
      /* KANAF-ORD-0038 §4: دورة «مُشعَرة» أو «تنتظر إعادة» على الموافقة المسحوبة تُلغى كما يُلغيها
         revokeConsent (revoked_by_system) — كانت تبقى noticed على موافقة مسحوبة: لا تُخصم ولا تُغلق، ويعود
         اختيار الخصوم إليها في كل مسح فتزاحم الدورات الحقيقية على حدّ العشرين. ولا تُحيا بعودة العضو. */
      await client.query(
        `UPDATE renewal_cycles SET status = 'cancelled', updated_at = now(), last_error = 'revoked_by_system'
          WHERE consent_id = ANY($1::uuid[]) AND status IN ('noticed', 'retry')`, [revoked.rows.map((r) => r.id)]);
      await setRenewalMode(client, userId, "manual");
    }
    const { rows } = await client.query(
      `INSERT INTO payment_methods (user_id, provider, token_ciphertext, token_iv, token_auth_tag, card_brand, card_last4)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [userId, provider, sealed.ciphertext, sealed.iv, sealed.authTag,
       brand ? String(brand).slice(0, 20) : null, /^\d{4}$/.test(String(last4 || "")) ? String(last4) : null]);
    return { saved: true, id: rows[0].id, consentRevoked: revoked.rowCount > 0 };
  });
}

export async function setRenewalMode(client, userId, mode) {
  await client.query(
    `UPDATE subscription_state SET renewal_mode = $2, updated_at = now()
      WHERE subscription_id = (SELECT id FROM subscriptions WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1)`,
    [userId, mode]);
}

async function asksToSaveCard(invoiceId) {
  const { rows: [c] } = await query(`SELECT save_card FROM invoice_checkouts WHERE invoice_id = $1`, [invoiceId]);
  return c?.save_card === true;
}

/**
 * بعد دفعة ناجحة مثبَّتة (خارج معاملة المال، ولا يرمي أبداً): إن حمل المزوّد رمزاً
 * للبطاقة — وذلك لا يحدث إلا إذا طلب التطبيق حفظها — يُحفظ. خلف المفتاح نفسه.
 */
export async function captureCardAfterPayment(invoiceId, providerPayment, provider = "moyasar") {
  try {
    if (!autorenewEnabled()) return { saved: false, reason: "autorenew_disabled" };
    const { rows } = await query(
      `SELECT i.user_id, EXISTS (SELECT 1 FROM renewal_attempts ra WHERE ra.invoice_id = i.id) AS is_renewal
         FROM invoices i WHERE i.id = $1 AND i.status = 'paid'`, [invoiceId]);
    if (!rows[0]) return { saved: false, reason: "invoice_not_paid" };
    /* KANAF-ORD-0060: إشعار دفعة التجديد يحمل رمز البطاقة نفسها. حفظه «بطاقة جديدة» يسحب الموافقة، فيتجدد
       الاشتراك مرة واحدة ثم يتوقف بصمت. دفعة التجديد لا تغيّر البطاقة أبداً. */
    if (rows[0].is_renewal) return { saved: false, reason: "renewal_payment" };
    let src = providerPayment?.source;
    if (!src?.token && providerPayment?.id && await asksToSaveCard(invoiceId)) src = (await fetchPayment(providerPayment.id).catch(() => null))?.source; // إشعار بلا رمز ← الدفعة نفسها
    const token = src?.token;
    if (!token) return { saved: false, reason: "no_token" };
    return await saveCard(rows[0].user_id, {
      provider, token, brand: src.company || src.brand || null, last4: src.number ? String(src.number).slice(-4) : null,
    });
  } catch (err) {
    console.error("[autorenew] تعذّر حفظ البطاقة بعد الدفع (الدفعة سليمة):", err?.code || err?.message || "error");
    return { saved: false, reason: "error" };
  }
}

import { query } from "../db/pool.js";
import { decryptSecret, encryptionConfigured } from "../integrations/crypto.js";

/* ============================================================
   المفتاح العام لميسر (pk_) — KANAF-ORD-0060

   يُقرأ من بيئة الخادم، وإلا مما حفظه المالك في اللوحة: «التكاملات ← الدفع — ميسر ← المفتاح العام».
   وجوده صالحاً هو ما يفتح الدفع بالبطاقة داخل الموقع (وحفظ البطاقة والتجديد التلقائي)؛ وبلاه يعود
   الدفع إلى صفحة ميسر المستضافة. لا نشر ولا متغيّر بيئة: يُفتح بحفظ المفتاح ويُغلق بحذفه.
   ليس سرّاً: يصل المتصفح في كل دفعة، ولا يُنشئ إلا دفعات.
   ============================================================ */
export async function publishableKey() {
  if (process.env.PAYMENT_PUBLISHABLE_KEY) return process.env.PAYMENT_PUBLISHABLE_KEY;
  if (!encryptionConfigured()) return "";
  const { rows: [r] } = await query(`SELECT ciphertext, iv, auth_tag FROM integration_credentials WHERE service = 'moyasar' AND key_name = 'publishable_key'`);
  return r ? decryptSecret(r) : "";
}

/** يُعاد سبب الرفض أو null: شكل المفتاح، ووضعه (test/live) مطابق للمفتاح السري العامل. */
export function publishableKeyProblem(pk, sk = process.env.PAYMENT_SECRET_KEY || "") {
  if (/^sk_/.test(pk)) return "publishable_key_is_secret";
  const mode = /^pk_(test|live)_[A-Za-z0-9]+$/.exec(pk)?.[1];
  if (!mode) return "publishable_key_invalid";
  const skMode = /^sk_(test|live)_/.exec(sk)?.[1];
  return skMode && skMode !== mode ? "publishable_key_mode_mismatch" : null;
}

/** هل يُدفع بالبطاقة داخل الموقع الآن؟ */
export async function embeddedCheckoutReady() {
  const pk = await publishableKey();
  return Boolean(pk) && !publishableKeyProblem(pk);
}

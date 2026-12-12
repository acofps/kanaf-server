import crypto from "crypto";
import bcrypt from "bcrypt";
import { query } from "../db/pool.js";

/* ---------------------------------------------------------
   Email verification codes, stored in Postgres.

   Replaces the in-memory Map that index.js used to keep. That Map
   had three failures, all of them silent: every Render redeploy wiped
   all pending codes; a second server instance would never see codes
   issued by the first; and the code sat in plaintext in process
   memory. The table fixes all three and adds the attempt counter the
   Map never had.
--------------------------------------------------------- */

const CODE_TTL_MINUTES = 10;
const MAX_ATTEMPTS = 5;
const RESEND_COOLDOWN_SECONDS = 60;
const MAX_SENDS_PER_HOUR = 5;
const BCRYPT_ROUNDS = 10; // lower than the password cost: this is checked on a hot path and dies in 10 minutes

/* KANAF-ORD-0048 §2 (A3/A4/A5) — «رمز طُعم» لبريد لا رمز حيّاً له. تجزئةُ سلسلة عشوائية من 64
   حرفاً ست عشرياً تُحسب مرة عند الإقلاع وبالكلفة نفسها؛ checkCode لا يقبل إلا أرقاماً 4–8،
   فلا يطابقها رمزٌ مُدخل أبداً — فلا يُثبت طُعمٌ بريداً ولا يعيد تعيين كلمة مرور. */
const DECOY_CODE_HASH = bcrypt.hashSync(crypto.randomBytes(32).toString("hex"), BCRYPT_ROUNDS);

export function normalizeEmail(email) {
  return String(email || "").trim().toLowerCase();
}

export function isPlausibleEmail(email) {
  // Deliberately loose. Strict regexes reject valid addresses far more
  // often than they catch invalid ones, and the real proof that an
  // address works is that a code sent to it comes back.
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email);
}

/**
 * SIX digits via crypto.randomInt, not four via Math.random.
 *
 * Math.random is not cryptographically secure — its output is
 * predictable from prior values, so codes were guessable rather than
 * merely brute-forceable. And 4 digits is 10,000 possibilities, which
 * with no attempt limit falls in seconds. 6 digits plus the 5-attempt
 * cap below leaves a 1-in-200,000 chance per issued code.
 */
function generateCode() {
  return String(crypto.randomInt(100000, 1000000));
}

/**
 * Rate check before sending. Returns { allowed } or
 * { allowed: false, reason, retryAfterSeconds }.
 *
 * This matters beyond abuse prevention: /api/send-code was previously
 * open with only the global 60-per-15-min per-IP limit, which is a
 * usable mail cannon pointed at arbitrary addresses. Every one of
 * those sends comes from the mail host (mail.tanfs.net since KANAF-ORD-0010), and Gmail attributes the
 * resulting spam complaints to the domain's reputation — a plausible
 * contributor to the junk-folder problem, not just a security issue.
 *
 * Scoped per purpose so a signup cooldown can't block a password
 * reset. Sharing one window would mean someone mid-signup who then
 * needs a reset gets silently refused, and it would make the reset
 * response depend on unrelated signup activity for the same address.
 */
export async function checkSendRate(email, purpose = "signup") {
  const normalized = normalizeEmail(email);

  const { rows } = await query(
    `SELECT
       max(created_at) AS last_sent,
       count(*) FILTER (WHERE created_at > now() - interval '1 hour')::int AS sent_last_hour
     FROM email_verification_codes
     WHERE LOWER(email) = $1 AND purpose = $2 AND NOT is_decoy`,
    [normalized, purpose]
  );

  const { last_sent: lastSent, sent_last_hour: sentLastHour } = rows[0];

  if (lastSent) {
    const elapsedSeconds = (Date.now() - new Date(lastSent).getTime()) / 1000;
    if (elapsedSeconds < RESEND_COOLDOWN_SECONDS) {
      return {
        allowed: false,
        reason: "cooldown",
        retryAfterSeconds: Math.ceil(RESEND_COOLDOWN_SECONDS - elapsedSeconds),
      };
    }
  }

  if (sentLastHour >= MAX_SENDS_PER_HOUR) {
    return { allowed: false, reason: "hourly_limit", retryAfterSeconds: 3600 };
  }

  return { allowed: true };
}

/**
 * Issues a code and returns the plaintext for the caller to email.
 * Any earlier live code for the address is consumed first, so only
 * the newest code ever works — otherwise requesting a resend would
 * widen the guessing surface instead of replacing it.
 */
export async function issueCode(email, purpose = "signup", claim = null, { consumed = false } = {}) {
  const normalized = normalizeEmail(email);
  const code = generateCode();
  const codeHash = await bcrypt.hash(code, BCRYPT_ROUNDS);
  const expiresAt = new Date(Date.now() + CODE_TTL_MINUTES * 60 * 1000);

  await query(
    `UPDATE email_verification_codes SET consumed_at = now()
     WHERE LOWER(email) = $1 AND purpose = $2 AND consumed_at IS NULL`,
    [normalized, purpose]
  );

  /* KANAF-ORD-0042 §1: رمز «التسجيل» يحمل كلمة المرور (مجزّأة) والاسم اللذين طُلب بهما —
     claim = { passwordHash, name }. ولا يُقبل إلا مع كلمة المرور نفسها (checkCode: confirm). */
  /* KANAF-ORD-0048 §2: consumed = سجلّ «إرسال» بلا رمز صالح — حين يُرسل إشعار بلا رمز (تسجيل
     ببريد مؤكَّد) أو لا يُرسل شيء (إعادة إرسال لبريد مؤكَّد أو غير مسجَّل). العمل نفسه (تجزئة
     وكتابة) والصف نفسه في حساب معدّل الإرسال، فلا يختلف الزمن ولا التهدئة عن رمز حقيقي. */
  await query(
    `INSERT INTO email_verification_codes (email, code_hash, purpose, expires_at, claim_password_hash, claim_name, consumed_at)
     VALUES ($1, $2, $3, $4, $5, $6, CASE WHEN $7::boolean THEN now() END)`,
    [normalized, codeHash, purpose, expiresAt.toISOString(), claim?.passwordHash || null, claim?.name || null, consumed]
  );

  return { code, expiresAt, ttlMinutes: CODE_TTL_MINUTES };
}

/**
 * Checks a submitted code. Returns { ok } or { ok: false, reason }
 * where reason is one of: expired, too_many_attempts, incorrect.
 * (KANAF-ORD-0048 §2: no_code is gone — an address with no live code
 * gets a decoy code below, so it answers exactly as one with a code.) A wrong guess increments the counter; hitting the cap
 * kills the code outright so the user must request a new one.
 * With `confirm`, a correct code also needs confirm(entry) to be true;
 * otherwise reason is password_mismatch and the code stays live.
 */
export async function checkCode(email, submittedCode, purpose = "signup", { confirm } = {}) {
  const normalized = normalizeEmail(email);

  if (!submittedCode || !/^\d{4,8}$/.test(String(submittedCode).trim())) {
    return { ok: false, reason: "incorrect" };
  }

  const { rows } = await query(
    `SELECT id, code_hash, attempts, expires_at, claim_password_hash, claim_name, is_decoy
     FROM email_verification_codes
     WHERE LOWER(email) = $1 AND purpose = $2 AND consumed_at IS NULL
     ORDER BY created_at DESC
     LIMIT 1`,
    [normalized, purpose]
  );

  /* KANAF-ORD-0048 §2 (A3/A4/A5): كان «لا رمز» يُجاب no_code فوراً، و«رمز خاطئ» incorrect مع
     attemptsLeft بعد مقارنة bcrypt — فرمز خاطئ بعد forgot-password يكشف أن البريد حساب مؤكَّد،
     وبعد resend-code أنه حساب غير مؤكَّد. الآن بريدٌ بلا رمز حيّ يُعطى طُعماً حيّاً بالمدة
     والمحاولات نفسها، فيمرّ بالمقارنة والعدّاد والانتهاء نفسها حرفاً وزمناً. */
  let entry = rows[0];
  if (!entry) {
    const { rows: decoy } = await query(
      `INSERT INTO email_verification_codes (email, code_hash, purpose, expires_at, is_decoy)
       VALUES ($1, $2, $3, now() + make_interval(mins => $4), true)
       RETURNING id, code_hash, attempts, expires_at, claim_password_hash, claim_name, is_decoy`,
      [normalized, DECOY_CODE_HASH, purpose, CODE_TTL_MINUTES]
    );
    entry = decoy[0];
  }

  if (new Date(entry.expires_at) < new Date()) {
    await query(`UPDATE email_verification_codes SET consumed_at = now() WHERE id = $1`, [entry.id]);
    return { ok: false, reason: "expired" };
  }

  if (entry.attempts >= MAX_ATTEMPTS) {
    await query(`UPDATE email_verification_codes SET consumed_at = now() WHERE id = $1`, [entry.id]);
    return { ok: false, reason: "too_many_attempts" };
  }

  // الطُّعم لا يطابق أصلاً (تجزئة سلسلة غير رقمية)؛ والشرط حارس ثانٍ لا يغيّر الزمن.
  const matches = (await bcrypt.compare(String(submittedCode).trim(), entry.code_hash)) && !entry.is_decoy;

  if (!matches) {
    const { rows: updated } = await query(
      `UPDATE email_verification_codes SET attempts = attempts + 1 WHERE id = $1 RETURNING attempts`,
      [entry.id]
    );
    const attempts = updated[0].attempts;
    if (attempts >= MAX_ATTEMPTS) {
      await query(`UPDATE email_verification_codes SET consumed_at = now() WHERE id = $1`, [entry.id]);
      return { ok: false, reason: "too_many_attempts" };
    }
    return { ok: false, reason: "incorrect", attemptsLeft: MAX_ATTEMPTS - attempts };
  }

  /* KANAF-ORD-0042 §1: رمز صحيح لا يكفي وحده حين يشترط المستدعي شرطاً ثانياً (كلمة المرور
     التي طُلب بها الرمز). يُسأل الشرط قبل الاستهلاك: إن لم يتحقق بقي الرمز حيّاً ولم تُحسب
     محاولة — فلا مساس بعدّاد المحاولات ولا بمدة الرمز. ولا يبلغ هذا الفرعَ إلا حاملُ الرمز. */
  if (confirm && !(await confirm(entry))) {
    return { ok: false, reason: "password_mismatch" };
  }

  await query(`UPDATE email_verification_codes SET consumed_at = now() WHERE id = $1`, [entry.id]);
  return { ok: true, entry };
}

export const CODE_CONSTANTS = {
  CODE_TTL_MINUTES,
  MAX_ATTEMPTS,
  RESEND_COOLDOWN_SECONDS,
  MAX_SENDS_PER_HOUR,
};

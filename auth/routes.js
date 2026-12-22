import express from "express";
import rateLimit from "express-rate-limit";
import { query, withTransaction } from "../db/pool.js";
import { sendSystemEmail, sendSystemMessageEmail } from "../notifications/system-log.js"; // §9: النص من سجلّ الرسائل
import {
  validatePassword, hashPassword, comparePassword,
  issueAccessToken, issueRefreshToken, rotateRefreshToken,
  revokeRefreshToken, revokeAllUserSessions, ACCESS_TOKEN_TTL,
} from "./tokens.js";
import {
  normalizeEmail, isPlausibleEmail, issueCode, checkCode,
  checkSendRate, CODE_CONSTANTS,
} from "./codes.js";
import { requireUserAuth } from "./middleware.js";
import { serverError } from "../ops/http-errors.js";
import { recordError } from "../ops/error-log.js";
import crypto from "crypto";

export const authRouter = express.Router();

/* ---------------------------------------------------------
   ACCOUNT-EXISTENCE PRIVACY

   When someone registers with an address that already has a verified
   account, this returns the SAME response as a fresh signup and mails
   the address a "you already have an account" note instead of a code.

   The reason is specific to what Kanaf is. On an ordinary service,
   leaking that an address is registered is a minor annoyance. Here,
   confirming that a given person has an account confirms that they
   use a mental-health app — which is exactly the kind of disclosure
   the privacy classification and the soft-delete policy exist to prevent.
   A registration form that answers "this email is taken" hands that
   out to anyone with an email address and a browser.

   The cost is real: a user who forgot they had an account sees a
   code screen and no code. It's mitigated by the email they receive
   and by putting a visible "already have an account? sign in" link on
   that screen — the app MUST include one.

   Flip this to true if you'd rather have the clearer error message.
--------------------------------------------------------- */
const REVEAL_EXISTING_ACCOUNTS = false;

const LOCKOUT_THRESHOLD = 8;
const LOCKOUT_MINUTES = 15;

/* ---------------------------------------------------------
   Tighter limit than the global 60-per-15-min in index.js. That
   global cap allows 60 signup attempts per IP per window, which is
   plenty for credential stuffing. Per-address limits live in
   codes.js; this is the per-IP layer on top.
--------------------------------------------------------- */
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: Number(process.env.AUTH_RATE_LIMIT_MAX || 20),
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "too_many_requests" },
});
authRouter.use(authLimiter);

function clientContext(req) {
  return { userAgent: req.headers["user-agent"] || null, ipAddress: req.ip || null };
}

function publicUser(row) {
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    emailVerified: Boolean(row.email_verified_at),
    confirmedAdult: row.confirmed_adult,
    remindersOn: row.reminders_on,
    darkMode: row.dark_mode,
    createdAt: row.created_at,
  };
}

async function issueSession(user, req) {
  const accessToken = issueAccessToken(user);
  const refreshToken = await issueRefreshToken(user.id, clientContext(req));
  return { accessToken, refreshToken, expiresIn: ACCESS_TOKEN_TTL };
}

/* KANAF-ORD-0013 §4.3: تغيير البريد من اللوحة يشترط تحقّقاً من البريد الجديد —
   بنفس الرمز ونفس الرسالة التي يصل بها التسجيل، لا نسخة ثانية. */
export async function sendVerificationEmail(email, name) {
  const cleanEmail = normalizeEmail(email);
  const { code, ttlMinutes } = await issueCode(cleanEmail, "signup");
  await sendSystemMessageEmail("email_verification", cleanEmail, { name: name || "", code, minutes: ttlMinutes });
}




/* =========================================================
   POST /api/auth/register
   { name, email, password, confirmedAdult, agreedPolicy }
   -> { ok: true, next: "verify" }

   This is the INSERT INTO users that did not exist anywhere in the
   repository — the reason the admin panel's user list was empty. The
   panel and the schema were always correct; nothing wrote a row.

   The account is created immediately with email_verified_at NULL, so
   it appears in the admin panel right away with a pending state,
   rather than materialising only after verification.
========================================================= */
authRouter.post("/register", async (req, res) => {
  try {
    const { name, email, password, confirmedAdult, agreedPolicy } = req.body || {};

    const cleanName = String(name || "").trim();
    const cleanEmail = normalizeEmail(email);

    if (!cleanName || cleanName.length < 2 || cleanName.length > 80) {
      return res.status(400).json({ error: "name_required" });
    }
    if (!isPlausibleEmail(cleanEmail)) {
      return res.status(400).json({ error: "invalid_email" });
    }
    if (confirmedAdult !== true) {
      return res.status(400).json({ error: "adult_confirmation_required" });
    }
    if (agreedPolicy !== true) {
      return res.status(400).json({ error: "policy_agreement_required" });
    }

    const passwordCheck = validatePassword(password);
    if (!passwordCheck.ok) return res.status(400).json({ ...passwordCheck, ok: undefined });

    const passwordHash = await hashPassword(password);

    // The whole decision happens inside one transaction with a row
    // lock, so two simultaneous registrations for the same address
    // can't both pass the "does it exist" check.
    const outcome = await withTransaction(async (client) => {
      const { rows } = await client.query(
        `SELECT id, email_verified_at FROM users
         WHERE LOWER(email) = $1 AND deleted_at IS NULL
         FOR UPDATE`,
        [cleanEmail]
      );
      const existing = rows[0];

      if (existing && existing.email_verified_at) {
        return { kind: "already_verified" };
      }

      if (existing) {
        // An unverified account is a claim on the address, not
        // ownership of it — nobody has proven they can read this
        // inbox. So a second registration still gets its own code
        // (whoever typo'd their password on the first attempt can
        // simply try again), but it no longer writes over the row.
        //
        // KANAF-ORD-0042 §1 (A1): this used to overwrite name and
        // password_hash here. Then the address owner, holding a code
        // that arrived after someone else's registration, verified an
        // account whose password the other person had chosen. Now the
        // new password travels WITH the code it was sent with
        // (issueCode claim below), and only becomes the account's
        // password when that code is presented together with it
        // (verify-email). The row is left as the first claim left it.
        return { kind: "created", userId: existing.id };
      }

      const { rows: inserted } = await client.query(
        `INSERT INTO users (name, email, password_hash, confirmed_adult, agreed_policy_at)
         VALUES ($1, $2, $3, true, now())
         RETURNING id`,
        [cleanName, cleanEmail, passwordHash]
      );
      return { kind: "created", userId: inserted[0].id };
    });

    if (outcome.kind === "already_verified") {
      if (REVEAL_EXISTING_ACCOUNTS) {
        return res.status(409).json({ error: "email_already_registered" });
      }
      /* KANAF-ORD-0048 §2 (A3): هذا الفرع يجب أن يكون نسخة من فرع الإنشاء أدناه في كل ما
         يُرى من الخارج — وكان يخالفه في ثلاث مقيسة على main (test-74):
           • التسجيل مرتين متتاليتين: البريد الجديد يأخذ 429 cooldown في الثانية، والمؤكَّد 201
             أبداً — لأن هذا الفرع لا يمرّ بمعدّل الإرسال ولا يسجّل إرسالاً.
           • الزمن: أسرع بـ ≈52ms (لا تجزئة رمز).
           • تعطّل البريد: الإنشاء يردّ 502، وهذا 201.
         الآن: معدّل الإرسال نفسه، وتسجيل الإرسال بالعمل نفسه (issueCode consumed — لا رمز
         صالح، فالإشعار لا يحمل رمزاً)، و502 نفسها إن تعذّر البريد. */
      const noticeRate = await checkSendRate(cleanEmail, "signup");
      if (!noticeRate.allowed) {
        return res.status(429).json({ error: noticeRate.reason, retryAfterSeconds: noticeRate.retryAfterSeconds });
      }
      await issueCode(cleanEmail, "signup", null, { consumed: true });
      try {
        await sendSystemMessageEmail("existing_account_notice", cleanEmail, { name: cleanName });
      } catch (err) {
        return serverError(res, err, "auth:register-notice-email", req, { status: 502, body: { error: "email_send_failed", next: "verify" } });
      }
      return res.status(201).json({ ok: true, next: "verify" });
    }

    // The send-rate check belongs HERE, not before the branch above.
    // Run earlier, it answered 429 for an address with recent codes
    // and 201 for an unknown one — which handed back exactly the
    // account-existence signal this endpoint's uniform response was
    // built to withhold. Caught by the duplicate-registration test.
    //
    // On this branch the address is new or unverified, so a cooldown
    // reveals only that an unverified signup is already in flight —
    // a state that expires in minutes and belongs to whoever is
    // asking anyway.
    const rate = await checkSendRate(cleanEmail, "signup");
    if (!rate.allowed) {
      return res.status(429).json({ error: rate.reason, retryAfterSeconds: rate.retryAfterSeconds });
    }

    const { code, ttlMinutes } = await issueCode(cleanEmail, "signup", { passwordHash, name: cleanName });

    try {
      await sendSystemMessageEmail("email_verification", cleanEmail, { name: cleanName, code, minutes: ttlMinutes });
    } catch (err) {
      // The row exists and the code is stored, so the account is
      // recoverable via resend — but say so plainly rather than
      // returning ok and leaving the user staring at an empty inbox.
      return serverError(res, err, "auth:register-email", req, { status: 502, body: { error: "email_send_failed", next: "verify" } });
    }

    res.status(201).json({ ok: true, next: "verify" });
  } catch (err) {
    if (err?.code === "23505") {
      // Lost the race against a concurrent insert on idx_users_email_lower.
      return res.status(201).json({ ok: true, next: "verify" });
    }
    return serverError(res, err, "auth/routes", req);
  }
});

/* =========================================================
   POST /api/auth/verify-email  { email, code, password }
   -> { ok: true, user, accessToken, refreshToken }

   Unlike the old /api/verify-code, which answered {verified:true}
   and issued nothing — leaving no way for any later request to prove
   the check happened — this returns a real session.

   KANAF-ORD-0042 §1 (A1): the code alone no longer verifies. It must
   come with the password it was requested with (the claim stored on
   the code by register/resend-code), and on success that password
   becomes the account's. So whoever owns the account after
   verification is whoever read the inbox AND chose the password that
   code was sent with — not whoever registered last. A code with no
   claim (issued before migration 031, by an old client's resend, or
   after an admin email change) is matched against the account's
   current password instead, and changes nothing but the verified flag.

   password_mismatch is reachable only with a correct code, i.e. only
   by someone reading the inbox, so it tells nothing to anyone else;
   the code stays live and no attempt is counted.
========================================================= */
authRouter.post("/verify-email", async (req, res) => {
  try {
    const cleanEmail = normalizeEmail(req.body?.email);
    if (!isPlausibleEmail(cleanEmail)) return res.status(400).json({ error: "invalid_email" });

    const password = req.body?.password;
    if (typeof password !== "string" || !password) return res.status(400).json({ error: "password_required" });

    let claim = null;
    const result = await checkCode(cleanEmail, req.body?.code, "signup", {
      confirm: async (entry) => {
        const { rows: found } = await query(
          `SELECT password_hash, email_verified_at FROM users
           WHERE LOWER(email) = $1 AND deleted_at IS NULL`,
          [cleanEmail]
        );
        const account = found[0];
        if (!account) return true; // answered below as account_not_found, as before
        // A verified account's password is never replaced through a signup code.
        const bound = !account.email_verified_at && entry.claim_password_hash
          ? { passwordHash: entry.claim_password_hash, name: entry.claim_name }
          : null;
        if (!(await comparePassword(password, bound ? bound.passwordHash : account.password_hash))) return false;
        claim = bound;
        return true;
      },
    });
    if (!result.ok) {
      return res.status(400).json({ error: result.reason, attemptsLeft: result.attemptsLeft });
    }

    const { rows } = await query(
      `UPDATE users
       SET password_hash = CASE WHEN email_verified_at IS NULL AND $2::text IS NOT NULL THEN $2 ELSE password_hash END,
           name          = CASE WHEN email_verified_at IS NULL AND $3::text IS NOT NULL THEN $3 ELSE name END,
           email_verified_at = COALESCE(email_verified_at, now()), updated_at = now()
       WHERE LOWER(email) = $1 AND deleted_at IS NULL
       RETURNING id, name, email, email_verified_at, confirmed_adult, reminders_on, dark_mode, created_at`,
      [cleanEmail, claim?.passwordHash || null, claim?.name || null]
    );

    const user = rows[0];
    if (!user) {
      // A valid code with no account behind it: the row was deleted
      // between issuing and verifying.
      return res.status(404).json({ error: "account_not_found" });
    }

    // Lockout state lives in its own table. This response carries a real session, so it
    // IS the member's first sign-in: stamp last_login_at as /login does (KANAF-ORD-0053 §3 —
    // members who verified and stayed signed in showed no last login at all).
    await query(
      `INSERT INTO user_auth_state (user_id, failed_login_count, locked_until, last_login_at)
       VALUES ($1, 0, NULL, now())
       ON CONFLICT (user_id) DO UPDATE
         SET failed_login_count = 0, locked_until = NULL, last_login_at = now(), updated_at = now()`,
      [user.id]
    );

    const session = await issueSession(user, req);
    res.json({ ok: true, user: publicUser(user), ...session });
  } catch (err) {
    return serverError(res, err, "auth/routes", req);
  }
});

/* =========================================================
   POST /api/auth/resend-code  { email, password? }
   Always answers ok — same existence-privacy reasoning as register.

   KANAF-ORD-0042 §1: with a password, the new code is bound to it,
   exactly as a registration's code is — so the address owner whose
   code was spent by someone else's registration gets a code that
   works with THEIR password. Binding whatever password the caller
   sends gives the caller nothing: the code goes to the inbox, and
   verification needs both. Without one (old clients), the code is
   unbound and verify-email matches the account's current password.
   The password is hashed before the account lookup, so the cost is
   paid on every branch alike and adds no timing difference.
========================================================= */
authRouter.post("/resend-code", async (req, res) => {
  try {
    const cleanEmail = normalizeEmail(req.body?.email);
    if (!isPlausibleEmail(cleanEmail)) return res.status(400).json({ error: "invalid_email" });

    const rate = await checkSendRate(cleanEmail, "signup");
    if (!rate.allowed) {
      return res.status(429).json({ error: rate.reason, retryAfterSeconds: rate.retryAfterSeconds });
    }

    const offered = req.body?.password;
    const claimHash = typeof offered === "string" && validatePassword(offered).ok ? await hashPassword(offered) : null;

    const { rows } = await query(
      `SELECT id, name, email_verified_at FROM users
       WHERE LOWER(email) = $1 AND deleted_at IS NULL`,
      [cleanEmail]
    );
    const user = rows[0];

    /* KANAF-ORD-0048 §2 (A4): كان البريد غير المؤكَّد وحده يمرّ بإصدار رمز وانتظار البريد (≈+365ms
       مقيسة مع SMTP بـ300ms) ويُسجَّل له إرسال (فإعادة الطلب فوراً 429 له وحده)، والمؤكَّد وغير
       المسجَّل يُجابان فوراً بلا شيء. الآن كل بريد يمرّ بالعمل نفسه: إصدار يُسجَّل في معدّل
       الإرسال — رمزٌ حيّ لغير المؤكَّد، وسجلّ مستهلَك لغيره — ثم الرد، ثم البريد بعد الرد لمن
       يستحقه وحده (كما يفعل forgot-password). ثمنه: تعطّل البريد هنا لا يُبلَّغ في الرد (502)،
       بل يُسجَّل في سجل الأخطاء؛ والمستخدم يعيد الطلب بعد دقيقة كما يفعل حين لا يصله الرمز. */
    const pending = Boolean(user && !user.email_verified_at);
    const { code, ttlMinutes } = await issueCode(cleanEmail, "signup", pending && claimHash ? { passwordHash: claimHash } : null, { consumed: !pending });

    res.json({ ok: true, cooldownSeconds: CODE_CONSTANTS.RESEND_COOLDOWN_SECONDS });

    if (pending) {
      sendSystemMessageEmail("email_verification", cleanEmail, { name: user.name, code, minutes: ttlMinutes }).catch((err) => {
        console.error("resend-code: email failed:", err.message);
        recordError(err, { location: "auth:resend-email", status: 502 });
      });
    }
  } catch (err) {
    return serverError(res, err, "auth/routes", req);
  }
});

/* =========================================================
   POST /api/auth/login  { email, password }
========================================================= */
authRouter.post("/login", async (req, res) => {
  try {
    const cleanEmail = normalizeEmail(req.body?.email);
    const password = req.body?.password;

    if (!isPlausibleEmail(cleanEmail) || !password) {
      return res.status(400).json({ error: "email_and_password_required" });
    }

    // LEFT JOIN, and COALESCE the counter: user_auth_state rows are
    // created lazily on the first failed attempt, so a missing row is
    // the normal case and means "clean slate", not an error.
    /* KANAF-ORD-0048 §2 (A5): تسعة إخفاقات لبريد مسجَّل كانت تنتهي بـ 429 account_locked، ولبريد
       غير مسجَّل 401 أبداً — فالقفل نفسه كان يكشف الوجود. الآن يُعدّ إخفاق البريد غير المسجَّل
       في login_unknown_email_state (مفتاحه sha256 للبريد، الترحيلة 034) بالقواعد نفسها، فيُقفل
       بالتوقيت نفسه وبالرد نفسه. استعلام واحد يقرأ الحالتين لكل بريد، فلا يختلف الزمن. */
    const emailHash = crypto.createHash("sha256").update(cleanEmail).digest("hex");
    const { rows } = await query(
      `SELECT u.id, u.name, u.email, u.password_hash, u.email_verified_at, u.confirmed_adult,
              u.reminders_on, u.dark_mode, u.created_at,
              COALESCE(s.failed_login_count, 0) AS failed_login_count,
              s.locked_until, s.suspended_at,
              COALESCE(x.failed_login_count, 0) AS unknown_failed_count,
              x.locked_until AS unknown_locked_until
       FROM (SELECT $2::text AS h) q
       LEFT JOIN users u ON LOWER(u.email) = $1 AND u.deleted_at IS NULL
       LEFT JOIN user_auth_state s ON s.user_id = u.id
       LEFT JOIN login_unknown_email_state x ON x.email_hash = q.h`,
      [cleanEmail, emailHash]
    );
    const row = rows[0];
    const user = row?.id ? row : null;
    const lockedUntil = user ? user.locked_until : row?.unknown_locked_until;

    if (lockedUntil && new Date(lockedUntil) > new Date()) {
      const seconds = Math.ceil((new Date(lockedUntil) - Date.now()) / 1000);
      return res.status(429).json({ error: "account_locked", retryAfterSeconds: seconds });
    }

    // Runs against a dummy hash when the account doesn't exist, so
    // response time doesn't distinguish the two cases.
    const matches = await comparePassword(password, user?.password_hash);

    if (!user || !matches) {
      const next = (user ? user.failed_login_count : row.unknown_failed_count) + 1;
      const lock = next >= LOCKOUT_THRESHOLD
        ? new Date(Date.now() + LOCKOUT_MINUTES * 60 * 1000).toISOString()
        : null;
      if (user) {
        await query(
          `INSERT INTO user_auth_state (user_id, failed_login_count, locked_until)
           VALUES ($1, $2, $3)
           ON CONFLICT (user_id) DO UPDATE
             SET failed_login_count = EXCLUDED.failed_login_count,
                 locked_until = COALESCE(EXCLUDED.locked_until, user_auth_state.locked_until),
                 updated_at = now()`,
          [user.id, next, lock]
        );
      } else {
        await query(
          `INSERT INTO login_unknown_email_state (email_hash, failed_login_count, locked_until)
           VALUES ($1, $2, $3)
           ON CONFLICT (email_hash) DO UPDATE
             SET failed_login_count = EXCLUDED.failed_login_count,
                 locked_until = COALESCE(EXCLUDED.locked_until, login_unknown_email_state.locked_until),
                 updated_at = now()`,
          [emailHash, next, lock]
        );
      }
      return res.status(401).json({ error: "invalid_credentials" });
    }

    if (!user.email_verified_at) {
      // Correct password, unproven address. Distinct from a bad
      // password so the app routes to the code screen — and it only
      // tells the caller something they just proved they know.
      return res.status(403).json({ error: "email_not_verified", next: "verify" });
    }

    // Checked AFTER the password, on purpose. Answering
    // "account_suspended" before verifying credentials would let
    // anyone probe which addresses have been suspended.
    if (user.suspended_at) {
      return res.status(403).json({ error: "account_suspended" });
    }

    await query(
      `INSERT INTO user_auth_state (user_id, failed_login_count, locked_until, last_login_at)
       VALUES ($1, 0, NULL, now())
       ON CONFLICT (user_id) DO UPDATE
         SET failed_login_count = 0, locked_until = NULL, last_login_at = now(), updated_at = now()`,
      [user.id]
    );

    const session = await issueSession(user, req);
    res.json({ ok: true, user: publicUser(user), ...session });
  } catch (err) {
    return serverError(res, err, "auth/routes", req);
  }
});

/* =========================================================
   POST /api/auth/refresh  { refreshToken }
   The presented token is revoked and replaced on every call.
========================================================= */
authRouter.post("/refresh", async (req, res) => {
  try {
    const rotated = await rotateRefreshToken(req.body?.refreshToken, clientContext(req));
    if (!rotated) return res.status(401).json({ error: "invalid_refresh_token" });

    const { rows } = await query(
      `SELECT u.id, u.name, u.email, u.email_verified_at, u.confirmed_adult,
              u.reminders_on, u.dark_mode, u.created_at, s.suspended_at
       FROM users u
       LEFT JOIN user_auth_state s ON s.user_id = u.id
       WHERE u.id = $1 AND u.deleted_at IS NULL`,
      [rotated.userId]
    );
    const user = rows[0];
    if (!user) return res.status(401).json({ error: "account_not_found" });
    // Suspension must close this door as well. Refresh tokens live 30
    // days, so a suspended account could otherwise keep minting fresh
    // access tokens for a month.
    if (user.suspended_at) return res.status(403).json({ error: "account_suspended" });

    res.json({
      ok: true,
      user: publicUser(user),
      accessToken: issueAccessToken(user),
      refreshToken: rotated.refreshToken,
      expiresIn: ACCESS_TOKEN_TTL,
    });
  } catch (err) {
    return serverError(res, err, "auth/routes", req);
  }
});

/* =========================================================
   POST /api/auth/logout  { refreshToken }
========================================================= */
authRouter.post("/logout", async (req, res) => {
  try {
    await revokeRefreshToken(req.body?.refreshToken);
    res.json({ ok: true });
  } catch (err) {
    return serverError(res, err, "auth/routes", req);
  }
});

/* =========================================================
   GET /api/auth/me — who the bearer token belongs to.
========================================================= */
authRouter.get("/me", requireUserAuth, async (req, res) => {
  try {
    const { rows } = await query(
      `SELECT id, name, email, email_verified_at, confirmed_adult, reminders_on, dark_mode, created_at
       FROM users WHERE id = $1 AND deleted_at IS NULL`,
      [req.userId]
    );
    if (!rows[0]) return res.status(401).json({ error: "account_not_found" });
    res.json({ user: publicUser(rows[0]) });
  } catch (err) {
    return serverError(res, err, "auth/routes", req);
  }
});

/* =========================================================
   POST /api/auth/forgot-password  { email }
   -> { ok: true }   ALWAYS, whatever happened.

   Note this returns 200 even when the per-address cooldown suppresses
   the send. A 429 here would depend on recent code activity for the
   address, which is the same enumeration signal the register route
   had to be restructured to remove — and the per-IP limiter above
   already covers the abuse case this would otherwise catch.

   Reset codes are issued only for VERIFIED accounts. Someone stuck on
   an unverified account isn't locked out: registering again with the
   same address (or resend-code with a password) mails a code bound to
   the new password, which becomes the account's on verification (see
   the register and verify-email routes — KANAF-ORD-0042 §1).
========================================================= */
authRouter.post("/forgot-password", async (req, res) => {
  const cleanEmail = normalizeEmail(req.body?.email);
  if (!isPlausibleEmail(cleanEmail)) return res.status(400).json({ error: "invalid_email" });

  // Answer first, work after. Every branch below returns the same
  // body, so there's nothing to wait for — and replying immediately
  // keeps a slow SMTP handshake from making "account exists" visible
  // in the response time.
  res.json({ ok: true });

  try {
    const { rows } = await query(
      `SELECT id, name, email_verified_at FROM users
       WHERE LOWER(email) = $1 AND deleted_at IS NULL`,
      [cleanEmail]
    );
    const user = rows[0];
    if (!user || !user.email_verified_at) return;

    const rate = await checkSendRate(cleanEmail, "password_reset");
    if (!rate.allowed) return;

    const { code, ttlMinutes } = await issueCode(cleanEmail, "password_reset");
    await sendSystemMessageEmail("password_reset", cleanEmail, { name: user.name, code, minutes: ttlMinutes });
  } catch (err) {
    console.error("forgot-password:", err.message);
  }
});

/* =========================================================
   POST /api/auth/reset-password  { email, code, newPassword }
   -> { ok: true, user, accessToken, refreshToken }

   Every existing session is revoked. A password reset is the standard
   response to "someone else may be in my account", so it has to
   actually evict them — leaving old refresh tokens alive would make
   the reset cosmetic for up to 30 days.
========================================================= */
authRouter.post("/reset-password", async (req, res) => {
  try {
    const cleanEmail = normalizeEmail(req.body?.email);
    if (!isPlausibleEmail(cleanEmail)) return res.status(400).json({ error: "invalid_email" });

    const check = validatePassword(req.body?.newPassword);
    if (!check.ok) return res.status(400).json({ ...check, ok: undefined });

    const result = await checkCode(cleanEmail, req.body?.code, "password_reset");
    if (!result.ok) {
      return res.status(400).json({ error: result.reason, attemptsLeft: result.attemptsLeft });
    }

    const passwordHash = await hashPassword(req.body.newPassword);
    const { rows } = await query(
      `UPDATE users
       SET password_hash = $1, updated_at = now()
       WHERE LOWER(email) = $2 AND deleted_at IS NULL AND email_verified_at IS NOT NULL
       RETURNING id, name, email, email_verified_at, confirmed_adult, reminders_on, dark_mode, created_at`,
      [passwordHash, cleanEmail]
    );

    const user = rows[0];
    if (!user) return res.status(404).json({ error: "account_not_found" });

    // Clearing the lockout here is what lets someone who forgot their
    // password and tripped the 8-attempt lock recover immediately,
    // instead of the lock turning into a punishment for forgetting.
    await query(
      `UPDATE user_auth_state
       SET failed_login_count = 0, locked_until = NULL, updated_at = now()
       WHERE user_id = $1`,
      [user.id]
    );

    await revokeAllUserSessions(user.id);

    const session = await issueSession(user, req);
    res.json({ ok: true, user: publicUser(user), ...session });
  } catch (err) {
    return serverError(res, err, "auth/routes", req);
  }
});

/* =========================================================
   POST /api/auth/change-password  { currentPassword, newPassword }
   Requires a valid access token. Every other session is revoked —
   the standard response to "my password may have been compromised"
   has to actually end the attacker's session.
========================================================= */
authRouter.post("/change-password", requireUserAuth, async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body || {};
    const check = validatePassword(newPassword);
    if (!check.ok) return res.status(400).json({ ...check, ok: undefined });

    const { rows } = await query(
      `SELECT id, password_hash FROM users WHERE id = $1 AND deleted_at IS NULL`,
      [req.userId]
    );
    const user = rows[0];
    if (!user) return res.status(401).json({ error: "account_not_found" });

    const matches = await comparePassword(currentPassword, user.password_hash);
    if (!matches) return res.status(401).json({ error: "invalid_credentials" });

    await query(
      `UPDATE users SET password_hash = $1, updated_at = now() WHERE id = $2`,
      [await hashPassword(newPassword), user.id]
    );
    await revokeAllUserSessions(user.id);

    const session = await issueSession({ id: user.id }, req);
    res.json({ ok: true, ...session });
  } catch (err) {
    return serverError(res, err, "auth/routes", req);
  }
});

import bcrypt from "bcrypt";
import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import { query } from "../db/pool.js";

const JWT_SECRET = process.env.ADMIN_JWT_SECRET;
const ACCESS_EXPIRES_IN = process.env.ADMIN_JWT_EXPIRES_IN || "15m";
const REFRESH_EXPIRES_IN = process.env.ADMIN_REFRESH_EXPIRES_IN || "7d";

if (!JWT_SECRET || JWT_SECRET === "change-this-to-a-long-random-string") {
  // Fail loudly at boot instead of silently signing tokens with a
  // guessable secret — this is exactly the class of mistake that
  // turned the old admin panel into a "type the password in devtools"
  // situation.
  console.error(
    "FATAL: ADMIN_JWT_SECRET is missing or still the placeholder value. " +
    "Generate a real one: openssl rand -hex 32 — and set it in .env before starting the server."
  );
  process.exit(1);
}

const BCRYPT_ROUNDS = 12;

export async function hashPassword(plaintext) {
  return bcrypt.hash(plaintext, BCRYPT_ROUNDS);
}

/**
 * Verifies email + password against admin_users. Returns the admin
 * row (without password_hash) on success, or null on any failure —
 * deliberately the same response shape whether the email doesn't
 * exist or the password is wrong, so the API never confirms which
 * admin emails are valid to someone probing it.
 */
/* ============================================================
   تهدئة لكل حساب — KANAF-ORD-0001 R15-23

   بعد THROTTLE_FREE_ATTEMPTS إخفاقات متتالية يُهدَّأ الحساب دقيقة،
   وتتضاعف المدة مع كل إخفاق بعدها حتى سقف ربع ساعة — **لا قفل دائم**،
   فلا يصير التخمين المتعمّد أداة لحجب المالك عن حسابه إلى أجل غير
   مسمّى. الدخول الناجح يصفّر العدّاد.

   والرد واحد في كل الحالات (بريد مجهول، كلمة خاطئة، حساب معطّل، حساب
   مُهدَّأ): invalid_credentials بنفس الزمن تقريباً — مقارنة bcrypt
   تجري دائماً (على تجزئة وهمية حين لا حساب)، فلا يكشف الزمن ولا الرد
   وجود بريد إدارة ولا حالة تهدئته. ثمن ذلك أن المسؤول المُهدَّأ لا
   يُقال له «انتظر»؛ رسالة اللوحة تذكر الاحتمالين معاً.
   ============================================================ */
const THROTTLE_FREE_ATTEMPTS = Number(process.env.ADMIN_LOGIN_FREE_ATTEMPTS || 5);
const THROTTLE_BASE_MS = 60 * 1000;
const THROTTLE_MAX_MS = 15 * 60 * 1000;
const DUMMY_ADMIN_HASH = bcrypt.hashSync("kanaf-dummy-" + Math.random(), BCRYPT_ROUNDS);

/* ============================================================
   KANAF-ORD-0049 (A6) — تهدئة على عنوان الطالب، وتجاوز تهدئة الحساب، واضمحلال

   العطل: تهدئة الحساب وحدها، والعدّاد لا يُصفَّر إلا بدخول ناجح، والتهدئة
   تُفحص قبل كلمة المرور — فمحاولة فاشلة كل ربع ساعة تُبقي المالك خارجاً أبداً.

   أ) عدّاد ثانٍ على عنوان الطالب بالقواعد نفسها (5، تضاعف، سقف 15 دقيقة).
      عنوان مُهدَّأ يُرفض مهما كانت كلمة المرور.
   ب) كلمة المرور الصحيحة تنجح رغم تهدئة الحساب ما دام عنوان الطالب **موثّقاً**
      وغير مُهدَّأ. وعند النجاح تُمحى الحالتان.
   ج) اضمحلال: آخر إخفاق أقدم من ADMIN_LOGIN_DECAY_MINUTES (30) ← العدّاد يبدأ
      من صفر قبل زيادته، للحساب وللعنوان.

   🔴 العنوان لا يُعتمد إلا إن كان مصدره موثّقاً (trustedAdminSourceIp): ترويسة
   CF-Connecting-IP حاضرة، قيمة واحدة، وتطابق req.ip. غير الموثّق (طلب وصل
   خارج كلاودفلير، أو ترويسة لا تطابق) لا يُقرأ له عدّاد ولا يُكتب، ولا يتخطّى
   تهدئة الحساب — يبقى عليه سلوك اليوم بالضبط. فلا يقدر أحد من طريق الالتفاف
   (*.onrender.com) أن يقفل عنوان المالك بعنوان مزوَّر في X-Forwarded-For.
   ⚠️ الحد الصادق: هذا يفترض أن CF-Connecting-IP لا تصل مزوَّرةً من طريق الالتفاف
   (أن يكتبها طرف كلاودفلير دائماً). طلب يزوّر الترويستين معاً بعنوان واحد لا يميّزه
   هذا الشرط — مقيس في test-77 (سطر MEASURE)، والعلامة الأوثق مقترحة في KANAF-DLV-0049.

   والرد واحد في كل الحالات (invalid_credentials)، ومقارنة bcrypt تجري دائماً،
   وإخفاق العنوان يُسجَّل سواء كان البريد معروفاً أم لا — فلا يكشف الرد ولا
   الزمن وجود بريد ولا تهدئة حساب ولا تهدئة عنوان.
   ============================================================ */
const DECAY_MINUTES = (() => {
  const v = Number(process.env.ADMIN_LOGIN_DECAY_MINUTES);
  return Number.isFinite(v) && v > 0 ? v : 30;
})();
const IP_KEY_SECRET = crypto.createHmac("sha256", JWT_SECRET).update("kanaf-admin-ip-throttle:v1").digest();

function normalizeIp(v) {
  if (typeof v !== "string") return null;
  const s = v.trim().toLowerCase();
  if (!s || s.includes(",") || s.length > 64) return null;
  return s.startsWith("::ffff:") && s.includes(".") ? s.slice(7) : s;
}

/** عنوان الطالب إن كان موثّق المصدر، وإلا null. لا يمسّ إعداد الوكلاء — يقرأ req.ip كما هو. */
export function trustedAdminSourceIp(req) {
  const cf = normalizeIp(req?.headers?.["cf-connecting-ip"]);
  const ip = normalizeIp(req?.ip);
  return cf && ip && cf === ip ? ip : null;
}

function ipKeyOf(ip) {
  return ip ? crypto.createHmac("sha256", IP_KEY_SECRET).update(ip).digest("hex") : null;
}

/* عدّاد بالاضمحلال: أقدم من DECAY ← يبدأ من 1. ثم القفل بالقواعد نفسها. */
async function recordFailure(table, keyCol, key) {
  const next = `CASE WHEN ${table}.last_failed_at IS NULL
                       OR ${table}.last_failed_at < now() - ($2 || ' minutes')::interval
                     THEN 1 ELSE ${table}.failed_count + 1 END`;
  const lockFor = (n) => `CASE WHEN ${n} >= ${THROTTLE_FREE_ATTEMPTS}
      THEN now() + (LEAST(${THROTTLE_BASE_MS}::bigint * power(2, LEAST(${n} - ${THROTTLE_FREE_ATTEMPTS}, 20))::bigint, ${THROTTLE_MAX_MS}::bigint) || ' milliseconds')::interval
      ELSE NULL END`;
  await query(
    `INSERT INTO ${table} (${keyCol}, failed_count, last_failed_at, updated_at, locked_until)
     VALUES ($1, 1, now(), now(), ${lockFor("1")})
     ON CONFLICT (${keyCol}) DO UPDATE
       SET failed_count = ${next},
           locked_until = ${lockFor(`(${next})`)},
           last_failed_at = now(), updated_at = now()`,
    [key, String(DECAY_MINUTES)]
  );
}

export async function verifyAdminCredentials(email, plaintextPassword, { sourceIp = null } = {}) {
  const ipKey = ipKeyOf(sourceIp);
  const { rows } = await query(
    `SELECT a.id, a.name, a.email, a.password_hash, a.role, a.active,
            (s.locked_until IS NOT NULL AND s.locked_until > now()) AS throttled,
            (i.locked_until IS NOT NULL AND i.locked_until > now()) AS ip_throttled
     FROM (SELECT $2::text AS k) q
     LEFT JOIN admin_users a ON LOWER(a.email) = LOWER($1)
     LEFT JOIN admin_auth_state s ON s.admin_user_id = a.id
     LEFT JOIN admin_ip_auth_state i ON i.ip_key = q.k
     LIMIT 1`,
    [email, ipKey]
  );
  const row = rows[0] || {};
  const admin = row.id ? row : null;
  // المقارنة تجري دائماً — زمن الرد لا يميّز بين الحالات.
  const matches = await bcrypt.compare(String(plaintextPassword || ""), admin?.password_hash || DUMMY_ADMIN_HASH).catch(() => false);

  // عنوان موثّق مُهدَّأ ← رفض مهما كانت كلمة المرور، ولا يُعدّ شيء (كما تُعامل تهدئة الحساب).
  if (ipKey && row.ip_throttled) return null;

  const ok = Boolean(admin && admin.active && matches);
  // تهدئة الحساب: تُتخطّى بكلمة مرور صحيحة من عنوان موثّق غير مُهدَّأ فقط (ب).
  if (ok && (!admin.throttled || ipKey)) {
    await query(`DELETE FROM admin_auth_state WHERE admin_user_id = $1`, [admin.id]);
    if (ipKey) await query(`DELETE FROM admin_ip_auth_state WHERE ip_key = $1`, [ipKey]);
    const { password_hash, throttled, ip_throttled, ...safeAdmin } = admin;
    return safeAdmin;
  }

  // إخفاق: العنوان الموثّق يُعدّ دائماً (بريد مجهول، حساب معطّل، كلمة خاطئة، حساب مُهدَّأ).
  if (ipKey && !ok) await recordFailure("admin_ip_auth_state", "ip_key", ipKey);
  // الحساب يُعدّ كما اليوم: حساب نشط غير مُهدَّأ وكلمة خاطئة.
  if (admin && admin.active && !admin.throttled && !matches) await recordFailure("admin_auth_state", "admin_user_id", admin.id);
  return null;
}

/* ============================================================
   عمر رمز الوصول الإداري — app_settings.admin_session_minutes
   KANAF-ORD-0001 R15-19

   كان الإعداد «للعرض فقط» والقيمة السارية من ADMIN_JWT_EXPIRES_IN.
   صار مربوطاً فعلاً: يحدّد مدة رمز الوصول **ومدة كوكيه** معاً عند كل
   إصدار (دخول أو تجديد)، بين 5 و60 دقيقة. الرموز القائمة تبقى بمدتها
   حتى تجديدها التالي (لا إبطال رجعي). القيمة في الذاكرة تُحدَّث كل
   دقيقة وفور حفظ الإعداد من اللوحة؛ تعذّر القراءة = متغيّر البيئة.
   رمز التجديد (ADMIN_REFRESH_EXPIRES_IN) لا يتأثر.
   ============================================================ */
const SESSION_MIN = 5, SESSION_MAX = 60;
let sessionMinutesOverride = null;
export async function refreshAdminSessionMinutes() {
  try {
    const { rows } = await query(`SELECT value FROM app_settings WHERE key = 'admin_session_minutes'`);
    const v = Number(rows[0]?.value);
    sessionMinutesOverride = Number.isInteger(v) && v >= SESSION_MIN && v <= SESSION_MAX ? v : null;
  } catch { /* يبقى آخر قيمة معروفة */ }
  return sessionMinutesOverride;
}
refreshAdminSessionMinutes();
const sessionTimer = setInterval(refreshAdminSessionMinutes, 60_000);
if (typeof sessionTimer.unref === "function") sessionTimer.unref();
function accessTtl() { return sessionMinutesOverride ? `${sessionMinutesOverride}m` : ACCESS_EXPIRES_IN; }

export function issueAccessToken(admin) {
  return jwt.sign(
    { sub: admin.id, role: admin.role, type: "access" },
    JWT_SECRET,
    { expiresIn: accessTtl() }
  );
}

export function issueRefreshToken(admin) {
  return jwt.sign(
    { sub: admin.id, type: "refresh" },
    JWT_SECRET,
    { expiresIn: REFRESH_EXPIRES_IN }
  );
}

export function verifyToken(token) {
  // Throws if invalid/expired — callers should try/catch this.
  return jwt.verify(token, JWT_SECRET);
}

export async function touchLastLogin(adminId) {
  await query(`UPDATE admin_users SET last_login_at = now() WHERE id = $1`, [adminId]);
}

/**
 * Converts a jsonwebtoken-style duration string ("15m", "7d", "30s")
 * to milliseconds, so ADMIN_JWT_EXPIRES_IN / ADMIN_REFRESH_EXPIRES_IN
 * stay the single source of truth for both the JWT's own expiry and
 * the cookie's maxAge — no duplicated duration in two formats.
 */
function durationToMs(str) {
  const match = /^(\d+)([smhd])$/.exec(str);
  if (!match) return 15 * 60 * 1000; // safe fallback: 15 minutes
  const [, n, unit] = match;
  const multipliers = { s: 1000, m: 60 * 1000, h: 60 * 60 * 1000, d: 24 * 60 * 60 * 1000 };
  return Number(n) * multipliers[unit];
}

const IS_PRODUCTION = process.env.NODE_ENV === "production";

const BASE_COOKIE_OPTS = {
  httpOnly: true, // the whole point — client-side JS (and therefore XSS) can never read this
  secure: IS_PRODUCTION, // require HTTPS in production; relaxed for local http:// dev
  // Strict blocks the cookie on cross-SITE requests only. Since the move to api.tanfs.net (2026-12-08)
  // every *.tanfs.net origin is the same site, so Strict alone no longer stops CSRF from a sibling
  // subdomain. The Origin check in admin/origin-guard.js (KANAF-ORD-0026 A-1) carries that now.
  sameSite: "strict",
};

/**
 * Sets both auth cookies on a login/refresh response. The refresh
 * cookie is scoped to only the refresh route's path — the browser
 * won't attach it to every other /admin/* request, shrinking its
 * exposure window even within this same origin.
 */
export function setAuthCookies(res, { accessToken, refreshToken }) {
  if (accessToken) {
    res.cookie("kanaf_admin_access", accessToken, {
      ...BASE_COOKIE_OPTS,
      maxAge: durationToMs(accessTtl()),
      path: "/admin",
    });
  }
  if (refreshToken) {
    res.cookie("kanaf_admin_refresh", refreshToken, {
      ...BASE_COOKIE_OPTS,
      maxAge: durationToMs(REFRESH_EXPIRES_IN),
      path: "/admin/auth/refresh",
    });
  }
}

export function clearAuthCookies(res) {
  res.clearCookie("kanaf_admin_access", { ...BASE_COOKIE_OPTS, path: "/admin" });
  res.clearCookie("kanaf_admin_refresh", { ...BASE_COOKIE_OPTS, path: "/admin/auth/refresh" });
}

import { query, withTransaction } from "../db/pool.js";
import { expectedUnavailable } from "../ops/http-errors.js";

/* ============================================================
   سقف اليوم لنداءات النموذج، والقاطع العام — KANAF-ORD-0050 §3

   نافذة ربع الساعة (guard.js) تمنع الاندفاع ولا تمنع الكلفة: 40 محادثة كل ربع
   ساعة ≈ 3,800 نداء في اليوم لمستخدم واحد. هنا سقفان فوقها:
     • لكل مستخدم في اليوم: CHAT_MAX_PER_DAY · PLAN_MAX_PER_DAY        ← 429
     • لكل المستخدمين معًا: إعداد اللوحة assistant_global_daily_cap    ← 503
       (يُقرأ في كل نداء فيسري فورًا؛ وASSISTANT_GLOBAL_MAX_PER_DAY بديله إن غاب الصفّ أو فسدت قيمته)
   سقف 0 يوقف النداءات كلها. وقيمة غير صالحة في متغيّر البيئة تعود للافتراضي (لا سقف مفتوحًا بخطأ كتابة).

   • العدّ في القاعدة (037): يصمد لإعادة التشغيل ولتعدّد النسخ.
   • يقع بعد كل البوابات وقبل نداء النموذج مباشرة، ويُحتسب النداء ولو فشل عند المزوّد —
     وإلا صار الفشل بابًا للتجاوز. والنداء المرفوض لا يُحتسب.
   • عطل في القاعدة هنا يمنع النداء (يُرمى للمسار): نداء بلا عدّ نزيف كلفة.
   • 🔴 مسار الأزمة لا يصل إلى هنا: crisisFirewall يردّ قبل المصادقة بلا نداء نموذج.
   ============================================================ */
const limit = (name, fallback) => {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  if (Number.isInteger(n) && n >= 0) return n;
  console.error(`[assistant] ${name} ليس عددًا صحيحًا غير سالب — استُعمل الافتراضي ${fallback}`);
  return fallback;
};
export const DAILY_LIMITS = {
  chat: limit("CHAT_MAX_PER_DAY", 100),
  plan: limit("PLAN_MAX_PER_DAY", 10),
  global: limit("ASSISTANT_GLOBAL_MAX_PER_DAY", 2000),
};

/* نصوص المالك حرفًا (KANAF-ORD-0050)، ويعرضها التطبيق كما تصل. */
export const USER_CAP_MESSAGE = "وصلت حدّ اليوم من محادثات سند. ترجع لك بكرة — وبقية أدوات تنفّس+ شغّالة الحين.";
export const GLOBAL_CAP_MESSAGE = "سند مزحوم الحين. جرّب بعد شوي — وأدواتك الثانية شغّالة.";

/** السقف العام الساري: إعداد اللوحة، وإلا متغيّر البيئة/الافتراضي. */
export async function getGlobalDailyCap(runner = { query }) {
  const { rows } = await runner.query(`SELECT value FROM app_settings WHERE key = 'assistant_global_daily_cap'`);
  const v = rows[0]?.value;
  return Number.isInteger(v) && v >= 0 ? v : DAILY_LIMITS.global;
}

/* الزمن من هنا وحده — يحقنه الاختبار عند حدّ منتصف الليل. */
export const clock = { now: () => new Date() };

/** اليوم التقويمي بتوقيت الرياض: YYYY-MM-DD. */
export function riyadhDay(d = clock.now()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Riyadh", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}
/* الرياض +03:00 ثابتة بلا توقيت صيفي. */
const secondsToRiyadhMidnight = (d) => 86400 - (Math.floor(d.getTime() / 1000) + 3 * 3600) % 86400;

const REFUSED = { user: Symbol("user"), global: Symbol("global") };

/**
 * يحجز نداءً واحدًا. يعيد null إن سُمح، وإلا "user" أو "global".
 * الزيادتان في معاملة واحدة: رفض إحداهما يُرجع الأخرى، فلا يُحتسب ما لم يقع.
 */
export async function takeDailyCall(userId, kind) {
  if (kind !== "chat" && kind !== "plan") throw new Error("assistant_kind_invalid");
  const day = riyadhDay();
  if (DAILY_LIMITS[kind] === 0) return "user";
  let globalCap;
  try {
    await withTransaction(async (client) => {
      const u = await client.query(
        `INSERT INTO assistant_daily_usage AS d (day, user_id, kind, calls) VALUES ($1, $2, $3, 1)
         ON CONFLICT (day, user_id, kind) DO UPDATE SET calls = d.calls + 1 WHERE d.calls < $4
         RETURNING calls`, [day, userId, kind, DAILY_LIMITS[kind]]);
      if (!u.rowCount) throw REFUSED.user;
      globalCap = await getGlobalDailyCap(client);
      if (globalCap === 0) throw REFUSED.global;
      const g = await client.query(
        `INSERT INTO assistant_daily_total AS t (day, calls) VALUES ($1, 1)
         ON CONFLICT (day) DO UPDATE SET calls = t.calls + 1 WHERE t.calls < $2
         RETURNING calls`, [day, globalCap]);
      if (!g.rowCount) throw REFUSED.global;
    });
    return null;
  } catch (e) {
    if (e === REFUSED.user) return "user";
    if (e !== REFUSED.global) throw e;
    const first = await query(
      `INSERT INTO assistant_daily_total AS t (day, calls, capped_at) VALUES ($1, 0, now())
       ON CONFLICT (day) DO UPDATE SET capped_at = now() WHERE t.capped_at IS NULL
       RETURNING calls`, [day]);
    if (first.rowCount) {
      console.error(`[assistant] القاطع العام: بلغت نداءات يوم ${day} السقف ${globalCap} (الإعدادات ← assistant_global_daily_cap) — تُرفض نداءات سند والخطة الجديدة إلى منتصف الليل بتوقيت الرياض`);
    }
    return "global";
  }
}

/** يحجز النداء أو يردّ بنفسه. يعيد true إن جاز نداء النموذج. */
export async function chargeDailyCall(req, res, kind) {
  const refused = await takeDailyCall(req.userId, kind);
  if (!refused) return true;
  if (refused === "user") {
    const wait = secondsToRiyadhMidnight(clock.now());
    res.setHeader("Retry-After", String(wait));
    res.status(429).json({ error: "assistant_daily_limit", message: USER_CAP_MESSAGE, retryAfterSeconds: wait });
  } else {
    expectedUnavailable(res, 503, { error: "assistant_busy", message: GLOBAL_CAP_MESSAGE }); // حالة معلنة لا عطب؛ والسجل كُتب مرة لليوم
  }
  return false;
}

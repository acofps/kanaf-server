-- ============================================================
-- 037 — عدّ يومي دائم لنداءات النموذج (KANAF-ORD-0050 §3)
--
-- كان الحدّ الوحيد نافذة ربع ساعة في ذاكرة النسخة (assistant/guard.js): بلا سقف يومي،
-- ولا سقف إجمالي، ويُصفَّر بإعادة التشغيل. هنا يُعدّ كل نداء في القاعدة قبل وقوعه.
--
--   assistant_daily_usage   نداءات كل مستخدم في اليوم، بحسب النوع (chat | plan).
--   assistant_daily_total   مجموع نداءات اليوم لكل المستخدمين — القاطع العام. صفّ واحد لليوم
--                           يُزاد ذرّيًا، فلا يتجاوز السقفَ نداءان متزامنان.
--     capped_at             لحظة أول رفض في اليوم؛ تضمن سطر سجلّ واحدًا في اليوم ولو أُعيد التشغيل.
--
-- day = اليوم التقويمي بتوقيت الرياض (لا UTC)، يحسبه الخادم.
-- أعداد فقط: لا نصّ رسالة ولا ردّ. ويُمحى مع الحساب (purgeDeletedAccount) ويُصدَّر لصاحبه.
-- إضافة فقط: جدولان جديدان. متكرّرة بأمان: IF NOT EXISTS.
-- ============================================================
CREATE TABLE IF NOT EXISTS assistant_daily_usage (
  day      DATE NOT NULL,
  user_id  UUID NOT NULL REFERENCES users(id),
  kind     TEXT NOT NULL CHECK (kind IN ('chat', 'plan')),
  calls    INTEGER NOT NULL CHECK (calls > 0),
  PRIMARY KEY (day, user_id, kind)
);
-- المحو والتصدير بالمستخدم.
CREATE INDEX IF NOT EXISTS idx_assistant_daily_usage_user ON assistant_daily_usage (user_id);

CREATE TABLE IF NOT EXISTS assistant_daily_total (
  day        DATE PRIMARY KEY,
  calls      INTEGER NOT NULL CHECK (calls >= 0),
  capped_at  TIMESTAMPTZ
);

-- ROLLBACK (يدوي):
--   DROP TABLE assistant_daily_usage; DROP TABLE assistant_daily_total;
-- (ويلزمه إرجاع assistant/ و index.js و userdata/account.js إلى ما قبل 037.)

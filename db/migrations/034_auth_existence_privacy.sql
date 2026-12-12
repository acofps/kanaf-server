-- ============================================================
-- 034 — إخفاء وجود الحساب على مسارات المصادقة العامة (KANAF-ORD-0048 §2 · A3/A4/A5)
--
-- القياس على main (test-74) أثبت أن مسارات عامة تكشف هل البريد مسجَّل بالرمز أو الشكل
-- أو الزمن. اثنان من الإصلاحات يحتاجان حالة في القاعدة:
--
-- 1) email_verification_codes.is_decoy
--    التحقق من رمز لبريد لا رمز حيّاً له كان يردّ no_code، ولبريد له رمز (حساب غير مؤكَّد
--    بعد resend-code، أو حساب مؤكَّد بعد forgot-password) يردّ incorrect + attemptsLeft.
--    الآن يُنشأ لمثله «رمز طُعم» حيّ بالمدة والمحاولات نفسها، فيمرّ بالمسار نفسه حرفاً.
--    تجزئة الطُّعم لسلسلة عشوائية طويلة لا لأرقام — فلا يطابقها أي رمز مُدخل أبداً
--    (checkCode يقبل أرقاماً 4–8 فقط)، فلا يُثبت طُعمٌ بريداً ولا يعيد تعيين كلمة مرور.
--    is_decoy يُخرجه من حساب معدّل الإرسال (checkSendRate) فلا يحجب إعادة إرسال حقيقية.
--    ويحذفه التنظيف القائم مع غيره (ops/internal.js: منتهٍ وأقدم من مدة الاحتفاظ).
--
-- 2) login_unknown_email_state
--    تسعة إخفاقات دخول لبريد مسجَّل تنتهي بـ 429 account_locked، ولبريد غير مسجَّل تبقى 401
--    إلى الأبد. الآن يُعدّ الإخفاق للبريد غير المسجَّل هنا بالقواعد نفسها (8 ثم 15 دقيقة)،
--    فيُقفل بالتوقيت نفسه. المفتاح sha256 للبريد بعد تطبيعه — لا يُخزَّن بريد من ليس عضواً.
--    حالة الأعضاء تبقى في user_auth_state كما هي (اللوحة تقرؤها وتفكّ قفلها).
--
-- إضافات فقط: عمود بقيمة افتراضية، وجدول جديد. لا يُمسّ صفّ قائم.
-- متكرّرة بأمان: IF NOT EXISTS.
-- ============================================================

ALTER TABLE email_verification_codes
  ADD COLUMN IF NOT EXISTS is_decoy BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS login_unknown_email_state (
  email_hash          TEXT PRIMARY KEY,          -- sha256(hex) للبريد بعد normalizeEmail
  failed_login_count  INT NOT NULL DEFAULT 0,
  locked_until        TIMESTAMPTZ,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ROLLBACK (يدوي):
--   DROP TABLE login_unknown_email_state;
--   ALTER TABLE email_verification_codes DROP COLUMN is_decoy;
-- (ويلزمه إرجاع auth/ و ops/internal.js إلى ما قبل 034.)

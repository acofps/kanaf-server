-- ============================================================
-- 031 — ربط رمز التحقق بكلمة المرور التي طُلب بها (KANAF-ORD-0042 §1 · A1)
--
-- كان التسجيل ببريد حسابٍ غير مؤكَّد يكتب password_hash فوق صاحبه، فيصل الضحيةَ رمزٌ
-- يؤكّد به حساباً كلمةُ مروره للمهاجم. الآن يحمل كل رمز «التسجيل» كلمةَ المرور (مجزّأةً)
-- والاسمَ اللذين طُلب بهما، ولا يُقبل الرمز إلا مع كلمة المرور نفسها، وعند قبوله تصير
-- هي كلمة مرور الحساب. فمالك الحساب بعد التأكيد هو من قرأ البريد **ومعه** كلمة المرور
-- التي أُرسل الرمز معها — لا من كتب آخر كلمة مرور.
--
-- إضافة عمودين يقبلان NULL إلى جدول قائم، لا غير. الرموز القائمة لحظة التطبيق تبقى NULL
-- وتُعامَل كما يُعامَل رمز لم يُطلب بكلمة مرور: يُطابَق على password_hash الحالي للحساب
-- (auth/routes.js: verify-email). لا يُمسّ صفّ، ولا جدول users.
-- متكرّرة بأمان: IF NOT EXISTS.
-- ============================================================

ALTER TABLE email_verification_codes ADD COLUMN IF NOT EXISTS claim_password_hash TEXT;  -- bcrypt، كما password_hash
ALTER TABLE email_verification_codes ADD COLUMN IF NOT EXISTS claim_name TEXT;

-- ROLLBACK (يدوي): ALTER TABLE email_verification_codes DROP COLUMN claim_password_hash, DROP COLUMN claim_name;
-- (ويلزمه إرجاع auth/ إلى ما قبل 031، وإلا فشل كل إصدار رمز.)

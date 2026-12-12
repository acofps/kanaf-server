-- ============================================================
-- 033 — حدّ صلاحية جلسات المشرف عند تغيير كلمة مروره (KANAF-ORD-0046 · R4، KANAF-SEC-0001)
--
-- رمز الدخول يحمل { sub, role, type } فقط، ورمز التجديد صالح 7 أيام. فكانت
-- إعادة تعيين كلمة مرور مشرف لا تُنهي جلساته: جلسة مسروقة تبقى عاملة أسبوعاً
-- بعد تغيير كلمة المرور.
--
-- sessions_valid_from: كل رمز (دخول أو تجديد) iat فيه أقدم من هذه اللحظة يُرفض
-- بـ 401 session_expired (admin/middleware.js: requireAdminAuth، و
-- admin/routes.js: POST /admin/auth/refresh). يُضبط = now() في الاستعلام نفسه
-- الذي يكتب password_hash، في كل موضع يكتبه.
--
-- 🔴 يبقى NULL للحسابات القائمة عمداً: NULL = لا حدّ، فلا تُقطع جلسة أحد لحظة
--    النشر. الحدّ يبدأ من أول تغيير كلمة مرور بعده.
--
-- إضافة عمود يقبل NULL إلى جدول قائم، لا غير. لا يُمسّ صفّ.
-- متكرّرة بأمان: IF NOT EXISTS.
-- ============================================================

ALTER TABLE admin_users
  ADD COLUMN IF NOT EXISTS sessions_valid_from TIMESTAMPTZ;

-- ROLLBACK (يدوي): ALTER TABLE admin_users DROP COLUMN sessions_valid_from;
-- (ويلزمه إرجاع admin/ و db/seed_first_admin.js و index.js إلى ما قبل 033، وإلا
--  فشلت قراءة المشرف في كل طلب إداري وكل كتابة لكلمة مروره.)

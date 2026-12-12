-- ============================================================
-- 035 — تهدئة دخول الإدارة على عنوان الطالب (KANAF-ORD-0049 · A6)
--
-- تهدئة الحساب وحدها (013) كانت تسمح لمهاجم بإبقاء المالك خارج لوحته بمحاولة
-- فاشلة كل ربع ساعة. الآن تُعدّ الإخفاقات أيضاً على عنوان الطالب — بالقواعد
-- نفسها (5 إخفاقات، تضاعف، سقف 15 دقيقة، اضمحلال بعد ADMIN_LOGIN_DECAY_MINUTES)
-- — وكلمة المرور الصحيحة من عنوان غير مُهدَّأ تنجح رغم تهدئة الحساب.
--
-- لا يُقيَّد على عنوان إلا إن كان مصدره موثّقاً (CF-Connecting-IP حاضرة وتطابق
-- req.ip)؛ انظر admin/auth.js trustedAdminSourceIp.
--
-- 🔴 العنوان بيانات شخصية: لا يُخزَّن هنا. المفتاح HMAC-SHA256 للعنوان بمفتاح
-- مشتق من ADMIN_JWT_SECRET، فلا يُستعاد العنوان من الجدول وحده (مساحة IPv4
-- صغيرة، وتجزئة بلا مفتاح كانت تُعكس بالتجريب). لا يظهر في أي رد ولا سجل.
-- صف يُكتب عند الإخفاق فقط، ويُحذف عند الدخول الناجح من العنوان نفسه،
-- وما اضمحلّ ولم يعد مقفلاً يحذفه التنظيف (ops/internal.js).
--
-- إضافة فقط: جدول جديد بلا مفتاح أجنبي. متكرّرة بأمان.
-- ============================================================
CREATE TABLE IF NOT EXISTS admin_ip_auth_state (
  ip_key          TEXT PRIMARY KEY,           -- HMAC-SHA256(hex) لعنوان الطالب الموثّق
  failed_count    INTEGER NOT NULL DEFAULT 0,
  locked_until    TIMESTAMPTZ,
  last_failed_at  TIMESTAMPTZ,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS admin_ip_auth_state_last_failed_idx ON admin_ip_auth_state (last_failed_at);

-- ROLLBACK (يدوي):
--   DROP TABLE admin_ip_auth_state;
-- (ويلزمه إرجاع admin/auth.js و admin/routes.js و ops/internal.js إلى ما قبل 035.)

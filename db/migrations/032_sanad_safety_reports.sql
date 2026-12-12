-- ============================================================
-- 032 — بلاغات «إجابة غير مناسبة أو غير آمنة» من سند (KANAF-ORD-0042 §2 · AP-3)
--
-- كان الزرّ في التطبيق يغيّر حالة محلية ويعرض «تم إرسال ملاحظتك» ولا يصل الخادمَ شيء.
-- هذا الجدول يحفظ البلاغ، واللوحة تعرضه للمالك (admin/sanad-reports.js).
--
-- قرار الخصوصية — ما يُحفظ بالضبط:
--   • reply_text  جواب سند المبلَّغ عنه وحده (ضروري لمراجعته). حدّه 4000 حرف.
--   • user_id     لمحو البلاغ مع الحساب (purgeDeletedAccount)، وتصديره لصاحبه، وحدّ المعدّل.
--                 لا يُعرض في اللوحة: المراجع يحكم على الجواب، لا على صاحبه.
--   • reply_sha256 لمنع تكرار البلاغ نفسه من المستخدم نفسه (ضغطتان، أو إعادة محاولة بعد
--                 انقطاع ردٍّ نجح) — صفّ واحد.
--   🔴 لا يُحفظ نصّ رسالة المستخدم ولا أي جزء من المحادثة غير الجواب نفسه.
--
-- جدول جديد يملكه دور التطبيق؛ لا تعديل على جدول قائم. متكرّرة بأمان: IF NOT EXISTS.
-- ============================================================

CREATE TABLE IF NOT EXISTS sanad_safety_reports (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       UUID NOT NULL REFERENCES users(id),
  reply_text    TEXT NOT NULL CHECK (char_length(reply_text) BETWEEN 1 AND 4000),
  reply_sha256  TEXT NOT NULL CHECK (reply_sha256 ~ '^[0-9a-f]{64}$'),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  reviewed_at   TIMESTAMPTZ,
  reviewed_by   UUID,                 -- admin_users.id، بلا مفتاح خارجي (دور التشغيل لا يملك REFERENCES عليه)
  UNIQUE (user_id, reply_sha256)
);

-- ما لم يُراجَع أولاً، الأحدث أولاً — وهو ما تعدّه الشارة في القائمة الجانبية.
CREATE INDEX IF NOT EXISTS idx_sanad_reports_open ON sanad_safety_reports (created_at DESC) WHERE reviewed_at IS NULL;
-- حدّ المعدّل لكل مستخدم يعدّ بلاغات آخر 24 ساعة.
CREATE INDEX IF NOT EXISTS idx_sanad_reports_user_time ON sanad_safety_reports (user_id, created_at DESC);

-- ROLLBACK (يدوي): DROP TABLE sanad_safety_reports;

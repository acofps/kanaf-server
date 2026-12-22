-- ============================================================
-- 041 — الردّ على رسائل التواصل من اللوحة (KANAF-ORD-0053)
--
-- صفحة «الرسائل» تعرض ما وصل من نموذج «تواصل معنا»، والردّ كان يُكتب خارجها فلا يبقى له أثر معها.
-- هذا الجدول يحفظ كل ردّ خرج من الصفحة: نصّه، ومن كتبه، وهل خرج البريد فعلاً.
--
-- delivery: pending قبل الإرسال ← sent بعده، أو failed إن رفضه خادم البريد (فيبقى نصّه ليُعاد).
-- بلا مفتاح خارجي على contact_messages ولا admin_users: قد لا يملك دور التشغيل REFERENCES عليهما
-- (انظر 032). ومحو الحساب يحذف رسائله وردودها صراحةً (purgeDeletedAccount).
-- متكرّرة بأمان: IF NOT EXISTS.
-- ============================================================

CREATE TABLE IF NOT EXISTS contact_message_replies (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  message_id     UUID NOT NULL,
  admin_user_id  UUID NOT NULL,
  body           TEXT NOT NULL CHECK (char_length(body) BETWEEN 1 AND 5000),
  delivery       TEXT NOT NULL DEFAULT 'pending' CHECK (delivery IN ('pending', 'sent', 'failed')),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at        TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_contact_replies_message ON contact_message_replies (message_id, created_at);

-- ROLLBACK (يدوي): DROP TABLE contact_message_replies;

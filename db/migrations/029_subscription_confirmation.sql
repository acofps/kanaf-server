-- ============================================================
-- KANAF-ORD-0035/6 — بريد تأكيد الاشتراك مع الفاتورة
--
-- 1) توسيع قيد نوع سجلّ رسائل النظام بنوع واحد: subscription_confirmed.
-- 2) جدول حجز الإرسال: صفّ واحد لكل دفعة (payment_id مفتاح أساسي) — مرساة منع
--    التكرار. يُكتب قبل الإرسال، فنداءان للدفعة نفسها لا يُرسلان مرتين.
--    لا نص ولا عنوان ولا بريد هنا: معرّفات وحالة ووقت فقط.
--
-- قبل تطبيقه: التفعيل والفاتورة يعملان كما هما، والبريد وحده لا يُرسل
-- (الحجز يفشل فيُمتنع عن الإرسال — الصمت أهون من التكرار).
-- متكرّر بأمان.
-- ============================================================
ALTER TABLE system_message_log DROP CONSTRAINT IF EXISTS system_message_log_kind_check;
ALTER TABLE system_message_log ADD CONSTRAINT system_message_log_kind_check
  CHECK (kind IN ('email_verification', 'password_reset', 'existing_account_notice', 'daily_reminder',
                  'renewal_notice', 'renewal_succeeded', 'renewal_failed', 'renewal_stopped',
                  'password_set_by_support', 'subscription_confirmed'));

CREATE TABLE IF NOT EXISTS subscription_confirmation_sends (
  payment_id   UUID PRIMARY KEY REFERENCES payments(id) ON DELETE CASCADE,
  user_id      UUID,
  status       TEXT NOT NULL DEFAULT 'claimed' CHECK (status IN ('claimed', 'sent', 'skipped', 'failed')),
  attached     BOOLEAN,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at  TIMESTAMPTZ
);

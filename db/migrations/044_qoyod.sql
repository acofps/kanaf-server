-- ============================================================
-- 044 — ربط الفواتير بقيود (KANAF-ORD-0056)
--
-- قيود يُصدر الفاتورة الضريبية المبسطة ويبلّغ بها هيئة الزكاة والضريبة والجمارك.
-- qoyod_settings  : صف واحد — التفعيل، ومعرّفات العميل العام والمنتج والمستودع وحساب التحصيل في قيود.
-- qoyod_documents : وثيقة واحدة لكل فاتورة صدرت بعد التفعيل. المرجع في قيود هو رقم الفاتورة نفسه،
--                   فيُبحث به قبل أي إنشاء ولا تتكرر فاتورة. الإشعار الدائن يُسجَّل «يدوياً».
-- لا بيانات عملاء هنا ولا في ما يُرسل إلى قيود. بلا مفاتيح أجنبية إلى invoices (قيد الملكية، انظر 004).
-- ============================================================
CREATE TABLE IF NOT EXISTS qoyod_settings (
  singleton     BOOLEAN PRIMARY KEY DEFAULT true CHECK (singleton),
  enabled       BOOLEAN NOT NULL DEFAULT false,
  contact_id    BIGINT,
  product_id    BIGINT,
  inventory_id  BIGINT,
  account_id    BIGINT,
  account_name  TEXT,
  activated_at  TIMESTAMPTZ,
  updated_by    UUID,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO qoyod_settings (singleton) VALUES (true) ON CONFLICT (singleton) DO NOTHING;

CREATE TABLE IF NOT EXISTS qoyod_documents (
  document_id     UUID PRIMARY KEY,
  kind            TEXT NOT NULL CHECK (kind IN ('invoice', 'credit_note')),
  reference       TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'synced', 'failed', 'manual')),
  qoyod_id        BIGINT,
  attempts        INTEGER NOT NULL DEFAULT 0,
  last_error      TEXT,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_qoyod_documents_due ON qoyod_documents (next_attempt_at) WHERE status IN ('pending', 'processing');

-- ROLLBACK: DROP TABLE IF EXISTS qoyod_documents; DROP TABLE IF EXISTS qoyod_settings;

-- ============================================================
-- 030 — الدفع بالنموذج المضمَّن وعرض التجديد عند الدفع (KANAF-ORD-0038 §1 و§3)
--
-- صفّ واحد لكل فاتورة أُنشئت للدفع بالنموذج المضمَّن، يُكتب في معاملة الفاتورة نفسها
-- (كـinvoice_payment_expectations). يحفظ ما عُرض على العميل في صفحة الدفع لحظة إنشائها:
--   • amount_due_sar       «تدفع اليوم»
--   • renewal_amount_sar   «يتجدد بـ» — المبلغ المجمَّد (billing/autorenew.js: frozenRenewalAmount)
--   • consent_version / consent_text  سطر الموافقة بنصّه الحرفي كما عُرض قبل الضغط
--   • save_card            هل طُلب من المزوّد حفظ البطاقة في هذه الدفعة
-- والموافقة التلقائية بعد الدفعة الأولى تُنشأ من هذا الصف وحده — فما يُخزَّن هو ما رآه العميل.
-- autorenew_outcome يسجّل ما حدث بعد الدفع (موافقة أُنشئت، أو سبب عدم إنشائها).
--
-- 🔴 لا بيانات بطاقة هنا ولا في أي جدول: البطاقة تُرسل من المتصفح إلى المزوّد مباشرة.
-- جدول جديد يملكه دور التطبيق. لا تعديل على جدول قائم، ولا على الفواتير ولا ترقيمها.
-- ============================================================

CREATE TABLE IF NOT EXISTS invoice_checkouts (
  invoice_id          UUID PRIMARY KEY REFERENCES invoices(id) ON DELETE CASCADE,
  mode                TEXT NOT NULL CHECK (mode IN ('embedded')),
  amount_due_sar      NUMERIC(12, 2) NOT NULL CHECK (amount_due_sar > 0),
  save_card           BOOLEAN NOT NULL,
  renewal_amount_sar  NUMERIC(12, 2) CHECK (renewal_amount_sar IS NULL OR renewal_amount_sar > 0),
  consent_version     TEXT,
  consent_text        TEXT CHECK (consent_text IS NULL OR char_length(consent_text) BETWEEN 20 AND 2000),
  autorenew_outcome   TEXT CHECK (autorenew_outcome IS NULL OR char_length(autorenew_outcome) <= 120),
  autorenew_outcome_at TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- العرض كلّه أو لا شيء منه: لا نصّ بلا مبلغ، ولا حفظ بطاقة بلا نصّ موافقة معروض.
  CHECK ((renewal_amount_sar IS NULL) = (consent_text IS NULL) AND (consent_text IS NULL) = (consent_version IS NULL)),
  CHECK (save_card = (consent_text IS NOT NULL))
);

-- ROLLBACK (يدوي): DROP TABLE invoice_checkouts;
-- الفواتير التي أُنشئت عبره تبقى فواتير عادية (pending/paid) بلا أثر عليها.

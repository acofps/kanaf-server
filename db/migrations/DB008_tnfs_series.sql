-- ============================================================
-- DB008 — تسلسل فواتير مستقل لتنفس بحرية (KANAF-ORD-0057، طلب المالك 23 ديسمبر 2026)
--
-- حساب قيود واحد تصدر منه فواتير الأكاديمية بسلسلتها (AC0000…). فواتير تنفس بحرية سلسلة أخرى:
-- TNFS-INV-000001 وما بعدها، وإشعاراتها الدائنة TNFS-CN-000001 وما بعدها.
--
-- لا أثر إن كانت البادئة مضبوطة من قبل (ops/tnfs-numbering.sql)، ولا على قاعدة لم تُصدر INV-KANAF.
-- الوثائق الصادرة لا تُمسّ. ولا يُعاد العدّ إلى 1 إن صدرت وثيقة TNFS.
-- ============================================================
DO $s$
BEGIN
  IF EXISTS (SELECT 1 FROM billing_settings WHERE invoice_number_prefix <> 'TNFS-INV')
     AND EXISTS (SELECT 1 FROM invoices WHERE zatca_invoice_number LIKE 'INV-%') THEN
    UPDATE billing_settings SET invoice_number_prefix = 'TNFS-INV', credit_note_number_prefix = 'TNFS-CN', document_number_token = NULL, updated_at = now();
    IF NOT EXISTS (SELECT 1 FROM invoices WHERE zatca_invoice_number LIKE 'TNFS-%') THEN
      PERFORM setval('kanaf_invoice_number_seq', 1, false);
    END IF;
  END IF;
END
$s$;

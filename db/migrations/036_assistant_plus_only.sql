-- ============================================================
-- 036 — سند والخطة الأسبوعية لمشتركي تنفس+ وحدهم (KANAF-ORD-0050 §2)
--
-- قرار المالك 2026-12-22، نقضًا لـD-02 السابق (all_verified = أي حساب موثّق، الترحيل 012).
-- يضبط القيمة إلى "plus_only". والإعداد يبقى قابلًا للتغيير من اللوحة كما هو:
-- الترحيل يُطبَّق مرة واحدة (schema_migrations) فلا ينقض ما يغيّره المالك بعده.
--
-- 🔴 مسار الأزمة لا يمرّ بهذا الإعداد: crisisFirewall قبل المصادقة وقبل هذه البوابة.
-- لا تغيير في المخطط. متكرّرة بأمان: النتيجة نفسها مهما أُعيدت.
-- ============================================================
INSERT INTO app_settings (key, value, category, description) VALUES
  ('assistant_access_policy', '"plus_only"'::jsonb, 'general',
   'من يصل إلى سند والخطة الأسبوعية: plus_only (مشترك تنفس+ مستحق) أو all_verified (أي حساب موثّق)')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now();

-- ROLLBACK (يدوي، أو من صفحة الإعدادات في اللوحة):
--   UPDATE app_settings SET value = '"all_verified"'::jsonb, updated_at = now() WHERE key = 'assistant_access_policy';

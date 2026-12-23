-- 045 — حساب مستقل لدفعات مدى في قيود (KANAF-ORD-0058)
-- حساب المالك في قيود يفصل «مدى - ميسر» عن «ماستر / فيزا - ميسر». account_id يبقى لما عدا مدى؛ والفارغ هنا = حساب واحد للكل.
ALTER TABLE qoyod_settings ADD COLUMN IF NOT EXISTS mada_account_id BIGINT;
ALTER TABLE qoyod_settings ADD COLUMN IF NOT EXISTS mada_account_name TEXT;
-- ROLLBACK: ALTER TABLE qoyod_settings DROP COLUMN mada_account_id, DROP COLUMN mada_account_name;

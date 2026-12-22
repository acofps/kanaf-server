-- ============================================================
-- 040 — سعر الباقة الشهرية: 1.00 ← 29.00 ريال (طلب المالك 2026-12-22)
--
-- كان 1.00 سعر تجربة دفع بقي ظاهراً للعموم. يُصحَّح وحده إن بقي 1.00 بالضبط: لو غيّره المالك من
-- صفحة الباقات قبل التطبيق فقيمته هي الباقية. الفواتير الصادرة والاشتراكات القائمة لا تُمسّ.
-- السجلّ: يُكتب سطر plan_price_changed باسم المالك، كما يكتبه تغيير السعر من اللوحة.
-- متكرّرة بأمان.
-- ============================================================
WITH changed AS (
  UPDATE subscription_plans SET price_sar = 29.00, updated_at = now()
   WHERE plan_key = 'monthly' AND price_sar = 1.00
  RETURNING plan_key
)
INSERT INTO admin_action_log (admin_user_id, action, entity, entity_id, old_value, new_value, reason, metadata)
SELECT o.id, 'plan_price_changed', 'plan', c.plan_key,
       '{"price_sar": "1.00"}'::jsonb, '{"price_sar": "29.00"}'::jsonb,
       'طلب المالك في محادثة 2026-12-22: إعادة سعر الباقة الشهرية من سعر التجربة',
       '{"source": "migration 040"}'::jsonb
  FROM changed c
 CROSS JOIN (SELECT id FROM admin_users WHERE role = 'owner' ORDER BY created_at LIMIT 1) o;

-- ROLLBACK: من صفحة الباقات في اللوحة.

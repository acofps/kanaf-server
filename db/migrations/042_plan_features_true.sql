-- ============================================================
-- 042 — «أرشيف البوصلة» ميزة لكل مشترك لا لباقة 6 أشهر وحدها (KANAF-ORD-0053)
--
-- التطبيق يفتح أرشيف البوصلة لكل صاحب استحقاق أياً كانت باقته، وصفحة الباقات تعرضه ميزةً لباقة 6 أشهر
-- فيُفهم أن الشهرية بلا أرشيف. يُنقل السطر إلى الشهرية (والأطول منها تقول «كل مميزات الباقة الشهرية»).
-- يُمسّ السطر المطابق وحده، ومرة واحدة: إن كانت الشهرية تذكر الأرشيف أصلاً فلا تغيير. لا سعر ولا مدة تتغيّر.
-- ============================================================
UPDATE subscription_plans m
   SET features = m.features || (SELECT x FROM subscription_plans s, unnest(s.features) x
                                  WHERE s.plan_key = '6_months' AND x LIKE 'أرشيف بوصلة%' LIMIT 1),
       updated_at = now()
 WHERE m.plan_key = 'monthly'
   AND NOT EXISTS (SELECT 1 FROM unnest(m.features) x WHERE x LIKE 'أرشيف بوصلة%')
   AND EXISTS (SELECT 1 FROM subscription_plans s, unnest(s.features) x WHERE s.plan_key = '6_months' AND x LIKE 'أرشيف بوصلة%');

UPDATE subscription_plans
   SET features = ARRAY(SELECT x FROM unnest(features) WITH ORDINALITY t(x, i) WHERE x NOT LIKE 'أرشيف بوصلة%' ORDER BY i), updated_at = now()
 WHERE plan_key = '6_months' AND EXISTS (SELECT 1 FROM unnest(features) x WHERE x LIKE 'أرشيف بوصلة%');

-- ROLLBACK: من صفحة الباقات في اللوحة.

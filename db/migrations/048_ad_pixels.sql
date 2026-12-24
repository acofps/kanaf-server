-- ============================================================
-- 048 — بكسلات منصات الإعلان (KANAF-ORD-0062، طلب المالك 24 ديسمبر 2026)
--
-- معرّفات معلنة لا أسرار. ولا يعمل بكسل إلا بموافقة الزائر. وحدث الاشتراك مطفأ حتى يشغّله المالك: المادة 26 من نظام
-- حماية البيانات الشخصية تستثني البيانات الحساسة (ومنها الخدمات الصحية والنفسية للفرد) من المعالجة التسويقية.
-- ============================================================
CREATE TABLE IF NOT EXISTS ad_pixels (
  platform        text PRIMARY KEY CHECK (platform IN ('google','x','snapchat','meta','tiktok')),
  pixel_id        text NOT NULL,
  signup_event    text,
  purchase_event  text,
  enabled         boolean NOT NULL DEFAULT true,
  updated_by      uuid REFERENCES admin_users(id) ON DELETE SET NULL,
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS ad_pixel_settings (
  id               smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  purchase_enabled boolean NOT NULL DEFAULT false,
  updated_at       timestamptz NOT NULL DEFAULT now()
);
INSERT INTO ad_pixel_settings DEFAULT VALUES ON CONFLICT DO NOTHING;

-- سياسة الخصوصية: بند القياس الإعلاني، وتدقيق جملة «لا نستخدمها في إعلانات» لتبقى صادقة. لا يُمسّ غيرهما ولا يتكرر.
WITH changed AS (
  UPDATE app_settings SET updated_at = now(), value = to_jsonb(replace(replace(replace(value #>> '{}',
    E'\n\nوقد نكشف بيانات إذا ألزمنا', E'\n\nوإن وافقت على قياس الإعلانات، وصل إلى منصات الإعلان ما ورد في بنده أعلاه وحده.\n\nوقد نكشف بيانات إذا ألزمنا'),
    '- لا نبيع بياناتك، ولا نؤجّرها، ولا نستخدمها في إعلانات.',
    '- لا نبيع بياناتك، ولا نؤجّرها، ولا نستخدم ما تكتبه ولا بيانات حسابك في إعلانات.'),
    E'\n\n## ما لا نجمعه',
    E'\n- قياس الإعلانات (بموافقتك وحدها): إن وافقت، تعلم منصات الإعلان التي نعلن فيها (Google وX وSnapchat وMeta وTikTok) أن متصفحك زار الموقع أو أنشأ حساباً أو اشترك وبكم، مع ما يصل أي موقع عادةً كنوع المتصفح وعنوان الشبكة، وتُعالج ذلك خارج المملكة. لا نرسل اسمك ولا بريدك ولا ما تكتبه ولا الأقسام التي تفتحها. وتسحب موافقتك متى شئت من أسفل صفحة سياسة الخصوصية على الموقع.\n\n## ما لا نجمعه'))
   WHERE key = 'privacy_text' AND value #>> '{}' LIKE '%- لا نبيع بياناتك، ولا نؤجّرها، ولا نستخدمها في إعلانات.%'
     AND value #>> '{}' LIKE E'%\n\n## ما لا نجمعه%' AND value #>> '{}' NOT LIKE '%- قياس الإعلانات (بموافقتك وحدها):%'
  RETURNING 1)
UPDATE app_settings SET value = to_jsonb(to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')), updated_at = now()
 WHERE key = 'privacy_text_updated_at' AND EXISTS (SELECT 1 FROM changed);

-- ROLLBACK: DROP TABLE ad_pixels, ad_pixel_settings; والنص من «الإعدادات ← واجهة الموقع».

-- ============================================================
-- 047 — إحصاءات زوار الموقع (KANAF-ORD-0061، طلب المالك 24 ديسمبر 2026)
--
-- بلا هوية بالتصميم: vid رقم عشوائي يصنعه متصفّح الزائر ويبدّله كل يوم، فلا يُعرف الزائر نفسه بين يومين،
-- ولا عمود هنا لحساب ولا بريد ولا عنوان IP. والصفحة قسم عام (الأدوات، سند…) لا شاشة بعينها.
-- تُحذف الصفوف بعد 180 يوماً (visits/visits.js).
-- ============================================================
CREATE TABLE IF NOT EXISTS site_visitors (
  day             date        NOT NULL,
  vid             text        NOT NULL CHECK (vid ~ '^[a-f0-9]{32}$'),
  first_seen      timestamptz NOT NULL DEFAULT now(),
  last_seen       timestamptz NOT NULL DEFAULT now(),
  active_seconds  integer     NOT NULL DEFAULT 0,
  page            text        NOT NULL,
  device          text        NOT NULL,
  os              text        NOT NULL,
  opened          text        NOT NULL,
  country         text        NOT NULL,
  source          text        NOT NULL,
  PRIMARY KEY (day, vid)
);
CREATE INDEX IF NOT EXISTS site_visitors_last_seen_idx ON site_visitors (last_seen);

-- من كان حاضراً في كل ساعة (الزائر مرة واحدة في الساعة)، وكم مرة فُتح كل قسم.
CREATE TABLE IF NOT EXISTS site_visit_hours (
  day date NOT NULL, hour smallint NOT NULL CHECK (hour BETWEEN 0 AND 23), visitors integer NOT NULL DEFAULT 0,
  PRIMARY KEY (day, hour)
);
CREATE TABLE IF NOT EXISTS site_page_views (
  day date NOT NULL, page text NOT NULL, views integer NOT NULL DEFAULT 0,
  PRIMARY KEY (day, page)
);

-- سياسة الخصوصية تقول ما نفعله: سطر واحد يُضاف بعد «بيانات تقنية»، ولا يُمسّ غيره، ولا يُضاف مرتين.
WITH changed AS (
  UPDATE app_settings SET updated_at = now(), value = to_jsonb(replace(value #>> '{}',
    '- بيانات تقنية: سجلّات تشغيل محدودة للأمان ومعالجة الأعطال.',
    '- بيانات تقنية: سجلّات تشغيل محدودة للأمان ومعالجة الأعطال.' || E'\n' ||
    '- إحصاءات زيارات الموقع: القسم المفتوح، ومدة التصفح، ونوع الجهاز ونظامه، والدولة، والجهة التي وصلت منها. تُجمع برقم عشوائي يتغيّر كل يوم، بلا اسمك ولا بريدك ولا عنوان IP، ولا تُربط بحسابك، وتُحذف بعد ستة أشهر.'))
   WHERE key = 'privacy_text' AND value #>> '{}' LIKE '%- بيانات تقنية: سجلّات تشغيل محدودة للأمان ومعالجة الأعطال.%'
     AND value #>> '{}' NOT LIKE '%- إحصاءات زيارات الموقع:%'
  RETURNING 1)
UPDATE app_settings SET value = to_jsonb(to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')), updated_at = now()
 WHERE key = 'privacy_text_updated_at' AND EXISTS (SELECT 1 FROM changed);

-- ROLLBACK: DROP TABLE site_visitors, site_visit_hours, site_page_views; والسطر من «الإعدادات ← واجهة الموقع».

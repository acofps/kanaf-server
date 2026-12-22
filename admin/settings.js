import express from "express";
import { query, withTransaction } from "../db/pool.js";
import {
  requireAdminAuth, requirePermission, requireAnyPermission, requireReasonAndLog,
  logAdminAction, fail, httpError,
} from "./middleware.js";
import { getBillingSettings } from "../billing/config.js";
import { refreshAdminSessionMinutes } from "./auth.js";
import { SITE_FRONT_OWN_KEYS } from "./site-front.js";

export const adminSettingsRouter = express.Router();

/* KANAF-ORD-0022: مفاتيح «واجهة الموقع» تُحرَّر من صفحتها وحدها (admin/site-front.js)،
   بحدودها هي (نصّ حتى 60000 حرف). فلا تظهر في قائمة إعدادات التشغيل العامة، وإلا عُرضت
   هنا بلا مسار تعديل عام. ويُستثنى منها رابطا المتجرين: إعدادان قائمان في السجلّ أدناه
   يقرؤهما تذييل البريد، ويقرؤهما الموقع الآن أيضاً. */
const SITE_FRONT_ONLY_KEYS = SITE_FRONT_OWN_KEYS;

/* ============================================================
   الإعدادات — البند 6 من المرحلة 5

   نصّ البند: «راجع صفحة Settings وحدد ما هو UI-only وما هو مربوط
   فعلياً… اجعل لكل Setting مصدر حقيقة واحد ولا تكرر القيم في عدة
   ملفات».

   ------------------------------------------------------------
   ما كانت عليه الحال
   ------------------------------------------------------------
   لا توجد «صفحة إعدادات» في اللوحة أصلاً. الإعدادات موزّعة على
   ثلاثة جداول وشاشتين وواجهة غائبة:

     billing_settings   نسبة الضريبة · العملة · المنطقة الزمنية
                        المحاسبية · بادئات أرقام الوثائق
                        → **بلا أي شاشة**. المسار موجود ومختبَر منذ
                          المرحلة 3، ولا زر يناديه. تغيير نسبة
                          الضريبة كان يحتاج نداءً مباشراً.

     tax_settings       الاسم النظامي · الرقم الضريبي · العنوان
                        → داخل صفحة «الباقات»، وهو موضع غريب:
                          البيانات الضريبية ليست باقة.

     app_settings       أُنشئ في الترحيل 008 — **بلا قارئ ولا كاتب**.

   ------------------------------------------------------------
   السجلّ أدناه هو الإجابة
   ------------------------------------------------------------
   لكل إعداد سطر يعلن: أين يسكن، ومن يقدر يعدّله، و**من يقرؤه
   فعلاً** في الكود. وحقل `wired` يقول الحقيقة بلا تجميل: مربوط
   بسلوك حقيقي، أم معروض ولا يؤثر بعد.

   وهذا الحقل ليس زينة توثيقية. الإعداد الذي يظهر في شاشة ولا يقرؤه
   أحد أخطر من الإعداد الغائب: المسؤول يغيّره، ويرى «حُفظ»، ويبني
   على أنه سرى. وهو نفس نمط العطب الذي كلّف هذا المشروع مرتين —
   البث الذي يعيد dev-mock ويُحسب نجاحاً، والوثيقة التي وصفت
   استعلاماً بغير ما يفعل.

   فالمكتوب هنا يُقرأ من الكود لا من الذاكرة، ويُعرض في الشاشة
   بشارة صريحة، ويولَّد منه 05_SETTINGS_AUDIT.md.
   ============================================================ */

/* ------------------------------------------------------------
   سجلّ الإعدادات

   source      الجدول الذي يملك القيمة — مصدر الحقيقة الوحيد
   readBy      الملفات التي تقرؤه فعلاً (فارغة = غير مربوط)
   wired       هل يغيّر تغييرُه سلوكاً حقيقياً اليوم؟
   editPerm    صلاحية التعديل
   ------------------------------------------------------------ */
export const SETTINGS_REGISTRY = [
  /* ---------- الإعداد المالي ---------- */
  {
    key: "vat_rate", label: "نسبة ضريبة القيمة المضافة",
    source: "billing_settings", editPerm: "billing_settings:edit", wired: true,
    // KANAF-ORD-0001 G2: القرّاء الفعليون (docs-check C6). webhook.js/refund.js
    // يقرآن الإعداد المالي لكن لا يستعملان النسبة؛ splitVat يُستدعى في pdf.js.
    readBy: ["billing/config.js", "invoicing/pdf.js"],
    note: "تُفكَّك مرة واحدة بـsplitVat، ونفس القيمة تدخل TLV الخاص بـQR ونص الوثيقة. الفواتير الصادرة لا تتأثر — نسبتها مجمّدة في invoice_state وقت إصدارها.",
  },
  {
    key: "prices_include_vat", label: "الأسعار شاملة الضريبة",
    source: "billing_settings", editPerm: "billing_settings:edit", wired: true,
    readBy: ["billing/config.js", "invoicing/generate.js"],
    note: "يحدّد هل يُشتق المبلغ قبل الضريبة بالقسمة أم تُضاف الضريبة فوقه.",
  },
  {
    key: "currency", label: "العملة",
    source: "billing_settings", editPerm: "billing_settings:edit", wired: true,
    readBy: ["billing/config.js", "payments/moyasar.js", "payments/routes.js"],
    note: "عملة واحدة في النظام كله — لا تحويل، فالمبالغ تُجمع مباشرة.",
  },
  {
    key: "reporting_timezone", label: "المنطقة الزمنية المحاسبية",
    source: "billing_settings", editPerm: "billing_settings:edit", wired: true,
    readBy: ["admin/billing.js", "admin/routes.js", "admin/exports.js"],
    note: "كل حدود التقارير محسوبة بها لا بتوقيت الخادم (UTC على Render). خطأ هنا ينسب مبيعات ثلاث ساعات لليوم الخطأ.",
  },
  {
    key: "invoice_number_prefix", label: "بادئة رقم الفاتورة",
    source: "billing_settings", editPerm: "billing_settings:edit", wired: true,
    readBy: ["invoicing/generate.js"],
    note: "تغييرها لا يمسّ الفواتير الصادرة — رقمها محفوظ كاملاً.",
  },
  {
    key: "credit_note_number_prefix", label: "بادئة رقم الإشعار الدائن",
    source: "billing_settings", editPerm: "billing_settings:edit", wired: true,
    // كان ["payments/refund.js"]؛ الترقيم الفعلي في generateAndStoreCreditNote (docs-check C6)
    readBy: ["billing/config.js", "invoicing/generate.js"],
  },

  /* ---------- البيانات الضريبية ---------- */
  {
    key: "legal_name", label: "الاسم النظامي للبائع",
    source: "tax_settings", editPerm: "tax_settings:edit", wired: true,
    readBy: ["invoicing/zatca.js", "invoicing/template.js"],
    note: "يدخل **حرفياً** في رمز QR للفاتورة. أي اختلاف عن شهادة التسجيل الضريبي عيب نظامي في كل فاتورة تصدر بعده.",
  },
  {
    key: "vat_number", label: "الرقم الضريبي",
    source: "tax_settings", editPerm: "tax_settings:edit", wired: true,
    readBy: ["invoicing/zatca.js", "invoicing/template.js"],
    note: "خمسة عشر رقماً. يدخل في TLV الخاص بـQR.",
  },
  {
    key: "address", label: "عنوان البائع",
    source: "tax_settings", editPerm: "tax_settings:edit", wired: true,
    readBy: ["invoicing/template.js"],
  },

  /* ---------- إعدادات التشغيل ----------

     تحديث 10 أغسطس 2026 (المرحلة 6، بعد النشر والتحقق اليدوي):
     كان الأربعة كلها `wired: false` لأن الخادم كان يقدّمها
     و**تطبيق المستخدم لا يقرؤها**. ونُشرت نسخة التطبيق التي
     تقرؤها، وشوهد أثرها على الشاشة، فقُلب الاثنان اللذان ثبت
     أثرهما ولا غير:

       support_email          → true  (ظهر أسفل نموذج «تواصل معنا»)
       support_hours          → true  (ظهر معه في نفس السطر)
       app_public_name        → false (لا قارئ له بعد)
       marketing_email_footer → false (لا قارئ له بعد)

     القلب تمّ بعد المشاهدة لا معها ولا قبلها. والإعداد الذي يظهر
     في شاشة ويقول «حُفظ» ولا يؤثر أخطر من الإعداد الغائب: المسؤول
     يبني على أنه سرى. ------------------------- */
  {
    key: "support_email", label: "بريد الدعم المعروض",
    source: "app_settings", editPerm: "app_settings:edit", wired: true,
    readBy: ["index.js (/api/support-info)"],
    note: "لنموذج «تواصل معنا» في التطبيق ولفوتر موقع tanfs.net معاً: هو نفسه «بريد التواصل» في صفحة «واجهة الموقع» (KANAF-ORD-0022 ملحق §2-2)، فتعديله من أيّ الصفحتين يغيّره في الموضعين. شوهد في التطبيق بعد نشر 10 أغسطس 2026.",
  },
  {
    key: "support_hours", label: "أوقات عمل الدعم",
    source: "app_settings", editPerm: "app_settings:edit", wired: true,
    readBy: ["index.js (/api/support-info)"],
    note: "يظهر أسفل نموذج «تواصل معنا» في التطبيق. شوهد على الشاشة بعد نشر 10 أغسطس 2026.",
  },
  {
    key: "app_public_name", label: "الاسم التجاري المعروض",
    source: "app_settings", editPerm: "app_settings:edit", wired: false,
    readBy: ["index.js (/api/support-info) — يُرسَل ولا يقرؤه التطبيق"],
    note: "KANAF-ORD-0001 R15-19: غير مربوط عمداً. التطبيق لا يقرأ appName، والاسم مكتوب حرفياً في نصوص التطبيق والرسائل والفواتير. ربطه = قرار منتج بتغيير الاسم المعروض في كل تلك المواضع (لا يمسّ الاسم النظامي للبائع ولا معرّفات الترحيلات). حتى ذلك: تعديله لا يغيّر شيئاً.",
  },
  {
    key: "marketing_email_footer", label: "تذييل رسائل البث",
    source: "app_settings", editPerm: "app_settings:edit", wired: true,
    readBy: ["notifications/service.js (deliverEmail)"],
    note: "KANAF-ORD-0001 R15-19: يُلحق بنص رسائل البث البريدية (النصية وHTML مهرَّباً) فوق رابط إلغاء الاشتراك. القيمة الفارغة = بلا تذييل. لا يمسّ رسائل التحقق والاستعادة.",
  },
  /* ---------- إعدادات المرحلة 6 ----------

     كُتبت هذه الخمسة `wired: false` يوم بنائها لأن نسخة التطبيق
     التي تقرؤها لم تكن منشورة بعد. ونُشرت في 10 أغسطس 2026،
     فقُلب أربعة منها إلى true بعد مشاهدة أثر كل واحد على الشاشة:

       whatsapp_enabled         → true (الزر ظهر عند رفعه)
       whatsapp_number          → true (الرابط فتح المحادثة الصحيحة)
       social_x_handle          → true (@KANAFme في «تواصل معنا»)
       social_instagram_handle  → true (كسابقه)
       daily_reminder_time      → **باقٍ false — انظر سببه أدناه**

     الخامس ليس متأخراً عن النشر: **لا قارئ له في المنتج كله.**
     (تحديث KANAF-ORD-0001 R15-19: صار له قارئ — PATCH /api/me/preferences
     في userdata/routes.js — فهو الآن wired: true؛ انظر مدخله أدناه.
     ما يلي يبقى سجلاً لسبب إبقائه false حينها.)

     وهذا ليس تشدداً: البند 6 من المرحلة 5 كُتب بعد أن بُذرت أربعة
     إعدادات قبل أن يقرأها كود. الإعداد الذي يظهر في شاشة ويقول
     «حُفظ» ولا يؤثر أخطر من الإعداد الغائب — المسؤول يبني على
     أنه سرى.
     ------------------------------------------------- */
  {
    key: "whatsapp_enabled", label: "إظهار زر واتساب العائم",
    source: "app_settings", editPerm: "app_settings:edit", wired: true,
    readBy: ["index.js (/api/support-info)"],
    note: "الزر لا يظهر إلا إذا كان هذا مرفوعاً **و** الرقم مضبوطاً. رفعه برقم فارغ لا يُظهر شيئاً — والخادم يفرض ذلك، لا الواجهة.",
  },
  {
    key: "whatsapp_number", label: "رقم واتساب الرسمي",
    source: "app_settings", editPerm: "app_settings:edit", wired: true,
    readBy: ["index.js (/api/support-info)"],
    note: "يُخزَّن أرقاماً مجرّدة بصيغة E.164 بلا + ولا أصفار (مثال: 9665XXXXXXXX)، ويُطبَّع عند الحفظ فما تكتبه بأي صورة يستقر بصورة واحدة. الرابط يُبنى في الخادم لا في التطبيق. لمسحه أرسل القيمة null.",
  },
  {
    key: "social_x_handle", label: "حساب X",
    source: "app_settings", editPerm: "app_settings:edit", wired: true,
    readBy: ["index.js (/api/support-info)"],
    note: "لنموذج «تواصل معنا» في التطبيق — لا لموقع tanfs.net (رابطه الكامل في «واجهة الموقع»). المعرّف وحده، وقائمة محارف بيضاء تمنع أن يتحوّل الإعداد إلى رابط لموقع آخر. كان مكتوباً في التطبيق بالاسم القديم للمشروع (@marsah_app) فكان تغييره يحتاج بناءً ورفعاً.",
  },
  {
    key: "social_instagram_handle", label: "حساب إنستقرام",
    source: "app_settings", editPerm: "app_settings:edit", wired: true,
    readBy: ["index.js (/api/support-info)"],
    note: "لنموذج «تواصل معنا» في التطبيق — لا لموقع tanfs.net (رابطه الكامل في «واجهة الموقع»). كسابقه: المعرّف وحده. كان @marsah.app في الكود.",
  },
  /* KANAF-ORD-0008 §9.2 — روابط تذييل البريد. فارغة حتى يضبطها المالك؛ والزر مخفيّ ما دامت فارغة. */
  {
    key: "social_tiktok_handle", label: "حساب تيك توك",
    source: "app_settings", editPerm: "app_settings:edit", wired: true,
    readBy: ["notifications/email-template.js (تذييل البريد)"],
    note: "المعرّف وحده بالقائمة البيضاء نفسها لحسابي X وإنستقرام. فارغ = لا يظهر في التذييل. لمسحه أرسل null.",
  },
  {
    key: "app_store_url", label: "رابط App Store",
    source: "app_settings", editPerm: "app_settings:edit", wired: true,
    readBy: ["notifications/email-template.js (تذييل البريد)"],
    note: "https://apps.apple.com/… فقط — أي نطاق آخر يُرفض. فارغ = الزر مخفيّ في البريد.",
  },
  {
    key: "google_play_url", label: "رابط Google Play",
    source: "app_settings", editPerm: "app_settings:edit", wired: true,
    readBy: ["notifications/email-template.js (تذييل البريد)"],
    note: "https://play.google.com/… فقط — أي نطاق آخر يُرفض. فارغ = الزر مخفيّ في البريد.",
  },
  {
    key: "daily_reminder_time", label: "الوقت الافتراضي لتذكير التسجيل اليومي",
    source: "app_settings", editPerm: "app_settings:edit", wired: true,
    readBy: ["userdata/routes.js (PATCH /api/me/preferences)"],
    note: "KANAF-ORD-0001 R15-19: الوقت الافتراضي لمن يفعّل التذكير **أول مرة** بلا وقت محدد. لا يغيّر وقت أي مستخدم له صف جدولة محفوظ (لا تُلغى تفضيلات قائمة). التطبيق لا يعرض هذه القيمة؛ يعرض وقت المستخدم المحفوظ.",
  },

  {
    key: "assistant_access_policy", label: "من يصل إلى سند والخطة الأسبوعية",
    source: "app_settings", editPerm: "app_settings:edit", wired: true,
    readBy: ["assistant/guard.js (/api/chat و /api/plan)"],
    note: "plus_only = مشترك تنفس+ مستحق فقط؛ غيره يأخذ 402 (قرار المالك 2026-12-22، KANAF-ORD-0050). all_verified = أي حساب موثّق — يفتح كلفة النموذج لغير المشتركين. مسار الأمان العام لا يمر بهذا الإعداد إطلاقاً.",
  },

  {
    key: "assistant_global_daily_cap", label: "الحد اليومي لطلبات سند — لجميع المشتركين معاً",
    source: "app_settings", editPerm: "app_settings:edit", wired: true,
    readBy: ["assistant/daily-cap.js (/api/chat و /api/plan)"],
    note: "مجموع محادثات سند والخطط الأسبوعية في اليوم لكل المشتركين، من 0 إلى 100000. يسري فور الحفظ. إذا بلغه المجموع توقف سند عن الجميع إلى منتصف الليل بتوقيت الرياض. 0 = إيقاف سند كلياً. رفعه يرفع أقصى فاتورة يومية ممكنة للنموذج. مسار الأمان لا يتأثر بهذا الحد إطلاقاً.",
  },

  {
    key: "admin_session_minutes", label: "عمر جلسة الإدارة (بالدقائق)",
    source: "app_settings", editPerm: "app_settings:edit", wired: true,
    readBy: ["admin/auth.js (issueAccessToken + كوكي الوصول)"],
    note: "KANAF-ORD-0001 R15-19: مدة رمز الوصول الإداري وكوكيه عند كل دخول أو تجديد، من 5 إلى 60 دقيقة. الرموز القائمة تبقى بمدتها حتى تجديدها. رمز التجديد لا يتأثر. قيمة خارج الحد مرفوضة؛ تعذّر القراءة = ADMIN_JWT_EXPIRES_IN.",
  },
  /* ---------- التجديد التلقائي (KANAF-ORD-0013 §7) — يُقرأ في كل مسح؛ والميزة كلها خلف AUTORENEW_ENABLED ---------- */
  {
    key: "autorenew_notice_days", label: "مهلة إشعار التجديد التلقائي (أيام)",
    source: "app_settings", editPerm: "app_settings:edit", wired: true,
    readBy: ["billing/autorenew.js (autorenewSettings)"],
    note: "§7.3: كم يوماً قبل الخصم يصل الإشعار، من 1 إلى 14. يدخل نصّ الموافقة الجديدة؛ الموافقات المحفوظة تبقى بنصّها. الخصم لا يقع قبل مرور المهلة كاملة على الإشعار المسلَّم.",
  },
  {
    key: "autorenew_max_attempts", label: "حدّ محاولات الخصم لكل تجديد",
    source: "app_settings", editPerm: "app_settings:edit", wired: true,
    readBy: ["billing/autorenew.js (autorenewSettings)"],
    note: "§7.6: من 1 إلى 5. بعد آخر محاولة فاشلة يتوقف التجديد التلقائي ويُبلَّغ العضو، ويبقى اشتراكه إلى نهاية فترته.",
  },
  {
    key: "autorenew_retry_hours", label: "الفاصل بين محاولات الخصم (ساعات)",
    source: "app_settings", editPerm: "app_settings:edit", wired: true,
    readBy: ["billing/autorenew.js (autorenewSettings)"],
    note: "§7.6: من 6 إلى 72 ساعة بين محاولة فاشلة والتي تليها.",
  },
];

const REGISTRY_BY_KEY = Object.fromEntries(SETTINGS_REGISTRY.map((s) => [s.key, s]));

/* ------------------------------------------------------------
   مدقّقات القيم — لكل مفتاح يحتاج شكلاً بعينه

   المسار العام يقبل أي JSON، وهذا يكفي لنص معروض. ولا يكفي لرقم
   يُبنى منه رابط، ولا لوقت يُقارَن به عمود TIME، ولا لمعرّف حساب
   يُلصق في عنوان URL.

   والمدقّق **يطبّع** لا يرفض فقط: المسؤول يلصق الرقم كما نسخه —
   بمسافات أو بـ+ أو بصفرين بادئين — فيستقر في الجدول بصورة واحدة.
   ترك التطبيع للقارئ كان يعني أن نفس الرقم يبدو أربعة أرقام في
   أربعة أماكن.

   ⚠️ ويعمل قبل الفحوص العامة أدناه، فما يخرج منه هو ما يُفحَص
   طوله ويُكتب.
   ------------------------------------------------------------ */
const APP_SETTING_VALIDATORS = {
  autorenew_notice_days: (v) => (Number.isInteger(v) && v >= 1 && v <= 14 ? { value: v } : { error: "autorenew_notice_days_1_to_14" }),
  autorenew_max_attempts: (v) => (Number.isInteger(v) && v >= 1 && v <= 5 ? { value: v } : { error: "autorenew_max_attempts_1_to_5" }),
  autorenew_retry_hours: (v) => (Number.isInteger(v) && v >= 6 && v <= 72 ? { value: v } : { error: "autorenew_retry_hours_6_to_72" }),
  admin_session_minutes: (v) =>
    Number.isInteger(v) && v >= 5 && v <= 60 ? { value: v } : { error: "session_minutes_must_be_5_to_60" },

  assistant_access_policy: (v) =>
    v === "all_verified" || v === "plus_only" ? { value: v } : { error: "invalid_assistant_policy" },

  assistant_global_daily_cap: (v) =>
    Number.isInteger(v) && v >= 0 && v <= 100000 ? { value: v } : { error: "assistant_global_cap_0_to_100000" },

  whatsapp_enabled: (v) =>
    typeof v === "boolean" ? { value: v } : { error: "value_must_be_boolean" },

  whatsapp_number: (v) => {
    // null يمسح الرقم — وهو الطريق الوحيد لإخفاء الزر بلا إطفاء
    // المفتاح، ولإفراغ إعداد لا يقبل النص الفارغ.
    if (v === null) return { value: null };
    if (typeof v !== "string") return { error: "value_must_be_string_or_null" };
    const digits = v.replace(/\D/g, "").replace(/^0+/, "");
    // E.164: رمز الدولة والرقم معاً بين ثمانٍ وخمس عشرة خانة.
    if (digits.length < 8 || digits.length > 15) return { error: "invalid_whatsapp_number" };
    return { value: digits };
  },

  social_x_handle: (v) => normalizeHandle(v),
  social_instagram_handle: (v) => normalizeHandle(v),
  social_tiktok_handle: (v) => (v === null ? { value: null } : normalizeHandle(v)),
  app_store_url: (v) => storeUrl(v, "apps.apple.com"),
  google_play_url: (v) => storeUrl(v, "play.google.com"),

  daily_reminder_time: (v) => {
    if (typeof v !== "string" || !/^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(v.trim())) {
      return { error: "invalid_time_format" };
    }
    return { value: v.trim() };
  },
};

/* رابط متجر رسمي وحده: https والمضيف بعينه — فلا يصير الإعداد رابطاً لموقع آخر في بريد العملاء. */
function storeUrl(v, host) {
  if (v === null) return { value: null };
  if (typeof v !== "string") return { error: "value_must_be_string_or_null" };
  let u;
  try { u = new URL(v.trim()); } catch { return { error: "invalid_url" }; }
  if (u.protocol !== "https:" || u.hostname !== host) return { error: `url_must_be_https_${host}` };
  return { value: u.toString() };
}

function normalizeHandle(v) {
  if (typeof v !== "string") return { error: "value_must_be_string" };
  const handle = v.trim().replace(/^@+/, "");
  /* نفس القائمة البيضاء المستعملة في بناء الرابط في index.js.
     بدونها تقدر قيمة مثل "x.com/other" أو "../evil" أن تصنع رابطاً
     لموقع آخر يظهر للمستخدم داخل تطبيق تنفس بحرية. */
  if (!/^[A-Za-z0-9._]{1,30}$/.test(handle)) return { error: "invalid_handle" };
  return { value: `@${handle}` };
}

/* مفاتيح app_settings القابلة للتعديل — قائمة بيضاء مشتقّة من
   السجلّ. بدونها يقدر مسؤول أن يكتب مفتاحاً مخترَعاً في الجدول،
   فيمتلئ بقيم لا يقرؤها أحد ولا أحد يعرف من أين جاءت. */
const EDITABLE_APP_KEYS = new Set(
  SETTINGS_REGISTRY.filter((s) => s.source === "app_settings").map((s) => s.key)
);

/* ------------------------------------------------------------
   قارئ app_settings — يستعمله الخادم لا اللوحة وحدها.

   بلا تخزين مؤقت، للسبب نفسه المكتوب في billing/config.js: المشروع
   بلا Cache Layer، وإدخال واحدة لصفوف قليلة تُدخل مشكلة إبطال أخطر
   من الاستعلام نفسه.
   ------------------------------------------------------------ */
export async function getAppSettings(keys = null) {
  const { rows } = keys
    ? await query(`SELECT key, value FROM app_settings WHERE key = ANY($1)`, [keys])
    : await query(`SELECT key, value FROM app_settings`);
  return Object.fromEntries(rows.map((r) => [r.key, r.value]));
}

export async function getAppSetting(key, fallback = null) {
  const { rows } = await query(`SELECT value FROM app_settings WHERE key = $1`, [key]);
  return rows[0] ? rows[0].value : fallback;
}

/* ============================================================
   نظرة موحّدة على كل الإعدادات

   ثلاثة جداول في رد واحد، وكل قسم يظهر فقط لمن يملك صلاحية قراءته.
   ============================================================ */

adminSettingsRouter.get(
  "/settings/overview",
  requireAdminAuth,
  // يكفي أن يملك القارئ صلاحية قراءة قسم واحد؛ الأقسام تُرشَّح أدناه.
  // (R15-24: صريحة بدل دالة مجهولة حتى تراها مصفوفة الصلاحيات المولّدة)
  requireAnyPermission("billing_settings:view", "tax_settings:view", "app_settings:view"),
  async (req, res) => {
    try {
      const sections = {};

      if (req.admin.can("billing_settings:view")) {
        const b = await getBillingSettings();
        sections.billing = {
          canEdit: req.admin.can("billing_settings:edit"),
          values: {
            vat_rate: b.vatRate,
            prices_include_vat: b.pricesIncludeVat,
            currency: b.currency,
            reporting_timezone: b.reportingTimezone,
            invoice_number_prefix: b.invoiceNumberPrefix,
            credit_note_number_prefix: b.creditNoteNumberPrefix,
          },
        };
      }

      if (req.admin.can("tax_settings:view")) {
        const { rows } = await query(
          `SELECT legal_name, vat_number, address, updated_at FROM tax_settings LIMIT 1`
        );
        sections.tax = {
          canEdit: req.admin.can("tax_settings:edit"),
          values: rows[0] || { legal_name: null, vat_number: null, address: null },
        };
      }

      if (req.admin.can("app_settings:view")) {
        const { rows } = await query(
          `SELECT key, value, category, description, updated_at FROM app_settings
            WHERE NOT (key = ANY($1)) ORDER BY category, key`, [SITE_FRONT_ONLY_KEYS]
        );
        sections.app = {
          canEdit: req.admin.can("app_settings:edit"),
          values: rows,
        };
      }

      /* السجلّ يُرسَل مع القيم لا منفصلاً عنها: الشاشة ترسم شارة
         «لا يؤثر بعد» من `wired`، ولا تحمل قائمتها الخاصة التي
         تتقادم. نفس مبدأ إرسال الصلاحيات في /auth/me. */
      res.json({
        sections,
        registry: SETTINGS_REGISTRY.filter((s) => {
          const viewPerm = s.editPerm.replace(":edit", ":view");
          return req.admin.can(viewPerm);
        }),
      });
    } catch (err) { fail(res, err, "admin/settings:overview", req); }
  }
);

/* ============================================================
   إعدادات التشغيل — قراءة وكتابة
   ============================================================ */

adminSettingsRouter.get(
  "/app-settings",
  requireAdminAuth, requirePermission("app_settings:view"),
  async (req, res) => {
    try {
      const { rows } = await query(
        `SELECT s.key, s.value, s.category, s.description, s.updated_at,
                au.name AS updated_by_name
           FROM app_settings s
           LEFT JOIN admin_users au ON au.id = s.updated_by
          WHERE NOT (s.key = ANY($1))
          ORDER BY s.category, s.key`, [SITE_FRONT_ONLY_KEYS]
      );
      res.json({
        settings: rows.map((r) => ({
          ...r,
          wired: REGISTRY_BY_KEY[r.key]?.wired ?? false,
          note: REGISTRY_BY_KEY[r.key]?.note || null,
          label: REGISTRY_BY_KEY[r.key]?.label || r.key,
        })),
      });
    } catch (err) { fail(res, err, "admin/settings:app-list", req); }
  }
);

/**
 * PUT /admin/app-settings/:key  { value, reason }
 *
 * القيمة JSONB، فيمكن أن تكون نصاً أو رقماً أو منطقياً. ولا تُقبل
 * إلا لمفتاح في السجلّ: الجدول لا يصير مقلباً لمفاتيح مخترَعة.
 *
 * ------------------------------------------------------------
 * ملاحظة على السجلّين — سلوك مقصود لاحظه الاختبار
 * ------------------------------------------------------------
 * requireReasonAndLog تكتب في admin_access_log **قبل** المعالج، فكل
 * محاولة تُسجَّل ولو رُفضت بعدها (مفتاح مجهول، قيمة فارغة). بينما
 * admin_action_log لا يُكتب فيه إلا بعد نجاح التعديل فعلاً.
 *
 * فثلاث محاولات على هذا المسار تعطي ثلاثة صفوف في سجل الوصول وصفاً
 * واحداً في سجل الإجراءات. وهذا هو المطلوب بالضبط: الأول يجيب «من
 * حاول ولماذا»، والثاني يجيب «ما الذي تغيّر فعلاً». وخلطهما كان
 * سيجعل السجل يدّعي تغييراً لم يقع، أو يُسقط محاولة وقعت.
 */
adminSettingsRouter.put(
  "/app-settings/:key",
  requireAdminAuth,
  requirePermission("app_settings:edit"),
  requireReasonAndLog("update_app_setting", { resolveTargetUserId: () => null }),
  async (req, res) => {
    const key = String(req.params.key || "");
    const reason = String(req.body?.reason || req.query?.reason || "").trim();
    try {
      if (!EDITABLE_APP_KEYS.has(key)) throw httpError(404, "unknown_setting");
      if (req.body?.value === undefined) throw httpError(400, "value_required");

      /* التدقيق والتطبيع قبل أي شيء آخر: ما يُكتب في الجدول هو
         الصورة الموحّدة لا ما وصل حرفياً. */
      let value = req.body.value;
      const validate = APP_SETTING_VALIDATORS[key];
      if (validate) {
        const result = validate(value);
        if (result.error) throw httpError(400, result.error);
        value = result.value;
      }
      // النص الفارغ ليس قيمة صالحة لإعداد معروض للمستخدم — يترك
      // شاشة فيها فراغ بلا أن يقول أحد إن الإعداد ناقص.
      /* استثناء صريح (KANAF-ORD-0002 B-11): تذييل البث التسويقي اختياري — الفارغ = بلا تذييل
         (كما يقول سجل الإعدادات أعلاه). رابط إلغاء الاشتراك لا يمر من هنا: deliverEmail يلحقه
         دائماً مستقلاً عن التذييل، فمسح التذييل لا يمس الالتزام. */
      if (key === "marketing_email_footer" && (value === null || (typeof value === "string" && !value.trim()))) value = null;
      /* إعداد بلا مدقق خاص (support_email، support_hours، app_public_name، التذييل) نصي دائماً:
         كان null أو رقم أو كائن يُقبل ويُكتب كما هو فيُعرض للمستخدم «null» (KANAF-ORD-0002، تحصين مدخل). */
      else if (!validate && typeof value !== "string") throw httpError(400, "value_must_be_string");
      if (typeof value === "string" && !value.trim()) throw httpError(400, "value_cannot_be_empty");
      // حدّ طول معقول: هذه إعدادات عرض لا مقالات.
      if (typeof value === "string" && value.length > 500) throw httpError(400, "value_too_long");

      /* القيمة «قبل» تُقرأ تحت قفل الصف في نفس معاملة التحديث
         (KANAF-ORD-0001 R15-22): بدونها كان حفظان متزامنان يسجّلان
         نفس القيمة القديمة، فيكذب سطر التدقيق على أحدهما. */
      const { before, rows } = await withTransaction(async (client) => {
        const { rows: b } = await client.query(`SELECT value FROM app_settings WHERE key = $1 FOR UPDATE`, [key]);
        if (!b[0]) throw httpError(404, "unknown_setting");
        const { rows: r } = await client.query(
          `UPDATE app_settings SET value = $2::jsonb, updated_by = $3, updated_at = now()
            WHERE key = $1
            RETURNING key, value, category, description, updated_at`,
          [key, JSON.stringify(value), req.admin.id]
        );
        return { before: b, rows: r };
      });

      if (key === "admin_session_minutes") await refreshAdminSessionMinutes();
      await logAdminAction({
        adminUserId: req.admin.id, action: "app_setting_updated",
        entity: "app_setting", entityId: key,
        oldValue: { value: before[0].value }, newValue: { value: rows[0].value },
        reason, ipAddress: req.ip,
      });

      res.json({
        setting: {
          ...rows[0],
          wired: REGISTRY_BY_KEY[key]?.wired ?? false,
          note: REGISTRY_BY_KEY[key]?.note || null,
          label: REGISTRY_BY_KEY[key]?.label || key,
        },
      });
    } catch (err) { fail(res, err, "admin/settings:app-update", req); }
  }
);


/* ============================================================
   GET /admin/diagnostics/client-ip — KANAF-ORD-0001 R15-07 (للمالك)

   يجيب عن سؤال واحد بدليل لا بتخمين: كم وكيلاً بين العميل والخادم؟
   يعرض لطلب المالك نفسه: req.ip بالإعداد الحالي، وعدد عناوين
   X-Forwarded-For، والعنوان الذي يُختار لو كان عدد الوكلاء الموثوقين
   0..3، ووجود ترويسة CF-Connecting-IP وهل تطابق أحدها. لا يعرض كوكي
   ولا رمزاً ولا ترويسة مصادقة، ولا يكتب شيئاً.
   الاستعمال: افتحه من شبكتين (جوال وواي فاي) بعد نشر مأذون؛ العدد
   الصحيح هو الذي يعطي عنوانك الحقيقي في الحالتين.
   ============================================================ */
adminSettingsRouter.get(
  "/diagnostics/client-ip",
  requireAdminAuth, requirePermission("system:diagnostics"),
  (req, res) => {
    const xff = String(req.headers["x-forwarded-for"] || "").split(",").map((s) => s.trim()).filter(Boolean);
    const chain = [...xff, req.socket.remoteAddress];
    const pick = (hops) => chain[Math.max(0, chain.length - 1 - hops)];
    const cf = req.headers["cf-connecting-ip"] || null;
    res.setHeader("Cache-Control", "no-store");
    res.json({
      trustProxySetting: req.app.settings["trust proxy"],
      reqIp: req.ip,
      forwardedForCount: xff.length,
      candidateByHops: { 0: pick(0), 1: pick(1), 2: pick(2), 3: pick(3) },
      cfConnectingIpPresent: Boolean(cf),
      cfConnectingIpMatchesHops: cf ? [0, 1, 2, 3].filter((h) => pick(h) === cf) : [],
      note: "الرقم الصحيح لـTRUST_PROXY_HOPS هو الذي يعطي عنوانك الحقيقي من شبكتين مختلفتين.",
    });
  }
);

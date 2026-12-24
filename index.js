import { startQoyodSweep } from "./integrations/qoyod.js";
import { startAutorenewSweep } from "./billing/autorenew.js";
import { publicPixelsRouter, pixelsAdminRouter } from "./marketing/pixels.js";
import { publicVisitRouter, visitsAdminRouter, startVisitsPurge } from "./visits/visits.js";
import "dotenv/config";
import express from "express";
import crypto from "node:crypto";
import cors from "cors";
import cookieParser from "cookie-parser";
import rateLimit from "express-rate-limit";
import Anthropic from "@anthropic-ai/sdk";
import { adminRouter } from "./admin/routes.js";
import { EMAIL_RE } from "./mail/address.js";
import { userEditRouter } from "./admin/user-edit.js";
import { ADMIN_MIN_PASSWORD_LENGTH } from "./admin/password-rule.js";
import { subscribersRouter } from "./admin/subscribers.js";
import { recordError } from "./ops/error-log.js";
import { systemErrorsRouter } from "./admin/system-errors.js";
import { sanadReportsAdminRouter } from "./admin/sanad-reports.js"; // KANAF-ORD-0042 §2
import { sanadReportsRouter } from "./userdata/sanad-reports.js"; // KANAF-ORD-0042 §2
import { membersRouter } from "./admin/members.js";
import { messageCatalogRouter } from "./admin/message-catalog.js";
import { adminAutorenewRouter } from "./admin/autorenew.js";
import { autoReasonMiddleware } from "./admin/auto-reason.js";
import { autorenewRouter } from "./billing/autorenew-routes.js";
import { paymentsRouter } from "./payments/routes.js";
import { authRouter } from "./auth/routes.js";
import { verifyAccessToken } from "./auth/tokens.js";
import { sendEmail, verifySmtpConnection } from "./mail/send.js";
import { query, withTransaction } from "./db/pool.js";
import { runMigrations, migrationStatus, migrateOnBoot } from "./db/migrate.js";
import { verifyUnsubscribeToken } from "./notifications/unsubscribe.js";
import { hashPassword } from "./admin/auth.js";
import { verifyRenderer, closeBrowser } from "./invoicing/render.js";
/* ---------------------------------------------------------
   المرحلة 4 — المحتوى والإشعارات والبيانات التشغيلية للمستخدم.
--------------------------------------------------------- */
import { contentRouter } from "./content/routes.js";
import { userDataRouter, pushPublicKeyRouter } from "./userdata/routes.js";
import { adminContentRouter } from "./admin/content.js";
import { adminNotificationsRouter } from "./admin/notifications.js";
import { sentMessagesRouter } from "./admin/sent-messages.js";
import { cartsRouter } from "./admin/carts.js";
import { discountsRouter } from "./admin/discounts.js";
import { integrationsRouter } from "./admin/integrations.js";
/* ---------------------------------------------------------
   المرحلة 5 — الأدوار والصلاحيات والتقارير والإعدادات.
--------------------------------------------------------- */
import { adminAccountsRouter } from "./admin/accounts.js";
import { adminExportsRouter } from "./admin/exports.js";
import { adminSettingsRouter, getAppSettings } from "./admin/settings.js";
import { publicSiteFrontRouter, adminSiteFrontRouter } from "./admin/site-front.js";
import { createAdminOriginGuard } from "./admin/origin-guard.js";
import { sweepMiddleware } from "./notifications/scheduler.js";
import { requireVerifiedUser } from "./auth/middleware.js";
import { userAccountRouter } from "./userdata/account.js";
import { assistantGate } from "./assistant/guard.js";
import { chargeDailyCall } from "./assistant/daily-cap.js";
import { internalRouter } from "./ops/internal.js";
import path from "path";
import { fileURLToPath } from "url";
import { serverError, record5xxNet } from "./ops/http-errors.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const app = express();
/* KANAF-ORD-0015 §2.2.3: شبكة أمان — أي ردّ ≥500 لم يمرّ بـserverError يُسجَّل بموضعه. أول وسيط عمداً. */
app.use(record5xxNet);
// Render (and most PaaS hosts) terminates TLS and proxies requests
// through their own edge — exactly one hop. Trusting that specific
// hop (not an arbitrary number) lets express-rate-limit correctly
// read the real client IP from X-Forwarded-For instead of either
// rate-limiting everyone as a single client, or trusting a
// spoofable header from an untrusted number of hops.
/* KANAF-ORD-0001 R15-07: عدد الوكلاء الموثوقين صار متغيّر بيئة
   TRUST_PROXY_HOPS، والافتراضي 1 — نفس سلوك الإنتاج حرفياً. لا يُغيَّر
   قبل قياس سلسلة الوكلاء الفعلية عبر GET /admin/diagnostics/client-ip
   (للمالك) من شبكتين مختلفتين: رقم أكبر من عدد الوكلاء الفعلي يجعل
   X-Forwarded-For الذي يرسله العميل نفسه «عنوانه» — أي قابلاً للتزوير. */
const TRUST_PROXY_HOPS = process.env.TRUST_PROXY_HOPS === undefined ? 1 : Number(process.env.TRUST_PROXY_HOPS);
if (!Number.isInteger(TRUST_PROXY_HOPS) || TRUST_PROXY_HOPS < 0 || TRUST_PROXY_HOPS > 4) {
  console.error("FATAL: TRUST_PROXY_HOPS يجب أن يكون عدداً صحيحاً من 0 إلى 4.");
  process.exit(1);
}
app.set("trust proxy", TRUST_PROXY_HOPS);
app.use(express.json({ limit: "200kb" }));
app.use(cookieParser());

/* ---------------------------------------------------------
   CORS — only your real domain(s) may call this API.
   credentials: true is required for the admin panel's httpOnly
   cookies to actually be sent/received on cross-origin requests
   (e.g. admin frontend on admin.yourdomain.com calling this API on
   a different subdomain). Per the fetch/CORS spec, a wildcard "*"
   origin is not permitted together with credentials — this is why
   ALLOWED_ORIGINS must be a real, explicit list before you deploy.
--------------------------------------------------------- */
const allowedOrigins = (process.env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
/* ---------------------------------------------------------
   ⚠️ الإقلاع يُرفض في الإنتاج حين تكون القائمة فارغة.

   كان تحذيراً في السجل فقط، والسلوك عندها: يعكس **أي** أصل مع
   credentials: true — أي أن أي موقع في العالم يقدر ينادي واجهة
   الإدارة بكوكي المسؤول من متصفّحه.

   وتحذير في سجل نشر يمرّ فيه مئة سطر ليس حماية. الخادم يرفض
   الإقلاع بدلها، كما يفعل تماماً حين يتساوى سرّا JWT أو يقصران —
   وهو نمط مستقر في هذا المشروع: الخطأ الذي يفتح باباً يُوقف
   النشر، لا يُكتب في سطر.
--------------------------------------------------------- */
if (allowedOrigins.length === 0) {
  if (process.env.NODE_ENV === "production") {
    console.error(
      "FATAL: ALLOWED_ORIGINS فارغة في الإنتاج — CORS كان سيعكس أي أصل مع كوكي الإدارة. " +
      "اضبطها على النطاقات الحقيقية قبل النشر."
    );
    process.exit(1);
  }
  console.warn(
    "WARNING: ALLOWED_ORIGINS فارغة — CORS يعكس أي أصل. مقبول للتطوير المحلي وحده."
  );
}
/* ---------------------------------------------------------
   ⚠️ الطلب من أصل الخادم نفسه مسموح دائماً — وهذا إصلاح لعطب
   حقيقي كُشف بمتصفّح آلي قبل النشر لا بعده.

   Vite يضيف `crossorigin` على وسمي الحزمة في index.html:

     <script type="module" crossorigin src="/assets/index-....js">
     <link rel="stylesheet" crossorigin href="/assets/index-....css">

   والوسم يجعل المتصفّح يرسل ترويسة Origin **حتى لطلب من نفس
   الأصل**. والشرط السابق كان يقارنها بـALLOWED_ORIGINS وحدها، فأصل
   الخادم نفسه — إن لم يكن مكتوباً في القائمة — يُرفض، فيسقط ملفا
   اللوحة بـ500 وتظهر **شاشة بيضاء** بلا رسالة مفهومة.

   الإنتاج ينجو اليوم بالمصادفة وحدها: kanaf-server.onrender.com
   مكتوب في القائمة. حذفه، أو تغيير اسم الخدمة على Render، أو نقل
   اللوحة إلى نطاق آخر — كل واحد منها كان سيقتل اللوحة بالكامل
   بعطب يستحيل تشخيصه من الأعراض.

   وتغيير ثانٍ: الأصل غير المسموح يُردّ الآن بحجب CORS نظيف (بلا
   ترويسات) بدل رمي استثناء يتحول إلى 500 internal_error. الرفض
   يجب أن يبدو رفضاً لا عطباً في الخادم.
--------------------------------------------------------- */
app.use(
  cors((req, cb) => {
    /* KANAF-ORD-0022 ب-3: نقطتا واجهة الموقع العامتان لهما CORS خاص بهما (أصلا tanfs.net
       وحدهما، بلا credentials) في admin/site-front.js. فيتنحّى هذا عنهما تماماً، وإلا
       عكس هنا كل أصل في ALLOWED_ORIGINS ومعه credentials. */
    if (req.path.startsWith("/api/public/")) return cb(null, { origin: false });
    /* KANAF-ORD-0026 أ-1: مسارات /admin خارج CORS بـcredentials. اللوحة تُخدَم من أصل الخادم
       نفسه وتنادي "/admin" نسبياً (admin-src/src/api.js: BASE = "/admin" على window.location.origin)،
       والطلب من الأصل نفسه لا يحتاج ترويسات CORS أصلاً. ولا عميل آخر ينادي /admin من أصل آخر.
       فعكسُ ALLOWED_ORIGINS هنا مع credentials لا يخدم أحداً، ويسمح لنصّ على app.tanfs.net — وهو
       الموقع نفسه بعد النقل، فكوكي Strict يُرسَل — أن **يقرأ** ردود /admin بكوكي مدير مسجّل. */
    if (req.path === "/admin" || req.path.startsWith("/admin/")) return cb(null, { origin: false });
    const origin = req.headers.origin;
    const selfOrigin = `${req.protocol}://${req.get("host")}`;
    const ok =
      !origin ||
      origin === selfOrigin ||
      allowedOrigins.length === 0 ||
      allowedOrigins.includes(origin);
    cb(null, { origin: ok, credentials: true });
  })
);

/* KANAF-ORD-0026 أ-1: حارس أصل الإدارة على الطرق المغيّرة للحالة — admin/origin-guard.js.
   CORS أعلاه يمنع القراءة من أصل آخر، وهذا يمنع الكتابة: نموذج HTML أو fetch بـno-cors من نطاق
   فرعي تحت tanfs.net يصل إلى الخادم بكوكي Strict ولا يحتاج CORS ليُنفَّذ. */
app.use("/admin", createAdminOriginGuard());

/* ---------------------------------------------------------
   Rate limiting — basic abuse protection
--------------------------------------------------------- */
app.use(
  "/api/",
  rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 60,
    standardHeaders: true,
    legacyHeaders: false,
    /* ---------------------------------------------------------
       الـwebhook مستثنى — وهذا إصلاح لعطب حقيقي لا رفاهية.

       كل أحداث Moyasar تصل من عدد صغير من عناوين IP الخاصة بهم،
       فهي عملياً "عميل واحد" أمام المحدِّد. حدّ 60 طلباً لكل ربع
       ساعة يعني أن دفعة نشاط عادية — أو عاصفة إعادة محاولات بعد
       انقطاع قصير — تجعل الخادم يرد 429 على أحداث دفع حقيقية.

       والأثر ليس تأخيراً: الحدث المرفوض بـ429 قد تُستنفد محاولات
       تسليمه، فيدفع العميل ولا يُفعَّل اشتراكه أبداً، ولا شيء في
       النظام يعرف أن ذلك حدث.

       الاستبدال ليس فتحاً للباب: المسار محمي بتحقق السر قبل أي
       كتابة، وبقيد فريد يمنع تكرار الأحداث.
    --------------------------------------------------------- */
    /* ------------------------------------------------------------
       الاستثناءات — أُعيد النظر فيها في المرحلة 4.

       الحد 60 طلباً لكل ربع ساعة كُتب حين كان تحت /api/ ثلاثة
       مسارات فقط. المرحلة 4 أدخلت تحته **مستوى بيانات التطبيق
       كاملاً**: الكتالوج، وكل /api/me/*، ومسار الأمان. إقلاع واحد
       للتطبيق يستهلك خمسة طلبات، وجلسة استخدام عادية تتجاوز
       الستين بسهولة. والأخطر: العنوان الواحد قد يخدم حياً كاملاً
       خلف CGNAT، فيُخنق كل مستخدميه معاً.

       والأسوأ من ذلك كله أن المحدِّد يسبق crisisFirewall — أي أن
       مستخدماً في أزمة على عنوان مزدحم كان يستقبل «طلبات كثيرة»
       بدل مسار الأمان. وهذا كسر مباشر لالتزام لا يُكسر.

       المستثنى هنا لا يعني بلا حماية:
         • /api/crisis-signal و /api/chat و /api/plan — مسار الأمان
           ومحادثته. /api/chat و /api/plan محميان بالمصادقة بعد
           جدار الأمان، فالتكلفة لا تُستهلك بلا حساب.
         • /api/me/* — كلها خلف requireVerifiedUser، فالحد الطبيعي
           هو الحساب الموثَّق لا العنوان.
         • /api/content/catalog — قراءة عامة بلا بيانات شخصية.
         • webhook الدفع — أحداث Moyasar تصل من عناوين قليلة فتبدو
           «عميلاً واحداً»؛ رفضها بـ429 يعني دفعة بلا تفعيل.

       الباقي (التسجيل، الدخول، إعادة التعيين، التواصل) يظل تحت
       الحد الأصلي، وهو ما يستحق التحديد فعلاً.
    ------------------------------------------------------------ */
    skip: (req) => {
      const u = req.originalUrl;
      return (
        u.startsWith("/api/payments/webhook") ||
        u.startsWith("/api/crisis-signal") ||
        u.startsWith("/api/chat") ||
        u.startsWith("/api/plan") ||
        u.startsWith("/api/me/") ||
        u.startsWith("/api/content/") ||
        /* بيانات معلنة ثابتة يقرؤها التطبيق عند كل إقلاع: قائمة
           الدول وبيانات الدعم. إبقاؤها تحت حدّ 60 المشترك — ومفتاحه
           عنوان Cloudflare واحد لمستخدمين لا علاقة بينهم (12.26) —
           كان يعني أن إقلاع التطبيق نفسه قد يُرفض. ولا بيانات
           شخصية فيهما، وكلاهما قراءة واحدة من جدول صغير. */
        u.startsWith("/api/countries") ||
        u.startsWith("/api/support-info") ||
        /* KANAF-ORD-0022 ب-3: نقطتا واجهة الموقع لهما محدِّدهما المستقل (120 في الدقيقة لكل
           عنوان، admin/site-front.js). عدّهما هنا كان سيجعل زوار الصفحات العامة يستنزفون رصيد
           الدخول والتسجيل لكل من يشاركهم العنوان. */
        u.startsWith("/api/public/")
      );
    },
  })
);

/* ---------------------------------------------------------
   حدّ منفصل وأوسع لمستوى بيانات التطبيق.

   ليس بلا حد — لكنه حد يناسب تطبيقاً يزامن بياناته، لا مسار
   تسجيل. مفتاحه معرّف المستخدم حين يكون الطلب موثَّقاً، فمستخدمو
   عنوان مشترك لا يخنق بعضهم بعضاً.
--------------------------------------------------------- */
app.use(
  ["/api/me", "/api/content"],
  rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 600,
    standardHeaders: true,
    legacyHeaders: false,
    /* KANAF-ORD-0040: كان المفتاح أول 20 حرفاً من الرمز — وهي ترويسة JWT الثابتة لكل
       المستخدمين، فصاروا سلة واحدة يملؤها مجهول برمز مزوَّر. المفتاح الآن معرّف المستخدم من
       رمز موثَّق التوقيع والصلاحية؛ وما سواه (لا رمز، مزوَّر، منتهٍ) يُعدّ على العنوان. */
    keyGenerator: (req) => {
      const h = req.headers.authorization || "";
      if (h.startsWith("Bearer ")) {
        try { return `u:${verifyAccessToken(h.slice(7)).sub}`; } catch { /* يُعدّ على العنوان */ }
      }
      return req.ip;
    },
  })
);

/* ---------------------------------------------------------
   مسح الإشعارات المجدولة المستحقّة.

   يُوضع بعد المحدِّد وقبل المسارات، ويستدعي next() فوراً ثم يعمل
   على الهامش — لا طلب ينتظره ولا طلب يفشل بسببه.

   هذا هو كامل "بنية الجدولة" في المشروع: لا Cron ولا Queue ولا
   Background Job. التفاصيل والحد الصادق لهذه الآلية موثّقان في
   notifications/scheduler.js وفي 04_NOTIFICATION_FLOW.md.
--------------------------------------------------------- */
/* ---------------------------------------------------------
   رؤوس الأمان — البند 9

   لم يكن في المشروع أي رأس أمان. واللوحة تُخدَم من **نفس أصل**
   الواجهة البرمجية عمداً (كوكي SameSite=Strict لا يُرسل عبر
   المواقع)، فأي تنفيذ نص في صفحة اللوحة يقدر ينادي كل مسار إداري
   بكوكي المسؤول تلقائياً — httpOnly يمنع **قراءة** الرمز ولا يمنع
   **استعماله** من نفس الصفحة.

   لذلك سياسة المحتوى هنا ليست تشديداً نظرياً: هي الطبقة التي تمنع
   تحميل نص من مصدر خارجي أصلاً.

   بلا helmet: القاعدة ألا تُضاف طبقة إلا لحاجة لا تُنفَّذ بالبنية
   الحالية، وهذه ستة رؤوس ثابتة.

   ملاحظتان على القيم:
     • style-src يسمح بـ'unsafe-inline' اضطراراً — اللوحة مبنية
       بـReact وتستعمل style={{...}} في كل مكون، وهي سمات نمط
       يحجبها CSP بدونها. النص (script) لا يُسمح له بذلك، وهو
       المهم: XSS يحتاج تنفيذ نص لا لون خلفية.
     • frame-ancestors 'none' يمنع وضع اللوحة داخل إطار — أي
       clickjacking على أزرار مثل «استرداد» أو «تعليق حساب».
--------------------------------------------------------- */
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

app.use((req, res, next) => {
  res.setHeader("Content-Security-Policy", CSP);
  // يمنع المتصفّح من تخمين نوع المحتوى — رفع ملف نصّي يُقرأ HTML
  // هو أحد أقدم طرق XSS.
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  // لا يُسرَّب مسار كامل فيه معرّفات إلى موقع خارجي عند الخروج منه.
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=()");
  if (req.path.startsWith("/admin")) res.setHeader("X-Robots-Tag", "noindex, nofollow");
  next();
});

/* ---------------------------------------------------------
   حدّ الطلبات على المسارات الإدارية.

   كان /admin/* بلا حدّ إطلاقاً عدا مسار الدخول. والمسارات الإدارية
   ليست خفيفة: تقرير التكامل والمؤشرات المالية والتصدير كلها
   استعلامات تجميع على جداول كاملة، وطلبها في حلقة — بخطأ في
   الواجهة أو بقصد — يخنق قاعدة بيانات تخدم مستخدمين حقيقيين.

   الحد واسع عمداً (300 كل ربع ساعة): اللوحة تنادي عدة مسارات في
   كل شاشة، والغرض منع الحلقة لا إزعاج المسؤول. ومفتاحه بصمة كوكي
   الجلسة حين توجد، فمسؤولان خلف نفس العنوان لا يخنق أحدهما الآخر.
--------------------------------------------------------- */
app.use(
  "/admin",
  rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 300,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => {
      const c = req.cookies?.kanaf_admin_access;
      // بصمة قصيرة لا الرمز نفسه — لا يُخزَّن سرّ في ذاكرة المحدِّد.
      return c ? `a:${c.slice(-24)}` : req.ip;
    },
    // مسار الدخول له محدِّده الأضيق في admin/routes.js، ومسارا قبول
    // الدعوة لهما محدِّدهما في admin/accounts.js.
    skip: (req) => req.path.startsWith("/auth/login") || req.path.startsWith("/setup/"),
  })
);

app.use(sweepMiddleware);

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const MODEL = "claude-sonnet-5";

/* ---------------------------------------------------------
   Server-side crisis check — defense in depth. The frontend
   already checks this before sending; we check again here so
   the safeguard cannot be bypassed by calling the API directly.
--------------------------------------------------------- */
const CRISIS_PATTERNS = [
  "انتحار", "اقتل نفسي", "بقتل نفسي", "اذي نفسي", "أؤذي نفسي", "ابي اموت",
  "أبغى أموت", "مافي داعي أعيش", "أفضل أموت", "ماعاد أقدر أكمل", "خلاص تعبت من الحياة",
  "suicide", "kill myself", "end my life", "self harm", "self-harm", "hurt myself",
  "i want to die", "don't want to live", "no reason to live",
];
/* ⚠️ التطبيع ليس تجميلاً — هذه دالة في مسار الأمان.

   كانت `text.toLowerCase()` مباشرة. ورسالة Anthropic قد يكون
   محتواها **مصفوفة كتل** لا نصاً (`[{type:"text",text:"..."}]`)،
   وهو شكل صحيح تماماً قد يتبناه التطبيق أي يوم. عندها ترمي الدالة
   TypeError، فيرد المسار 500 — أي أن **فحص إشارة الخطر يُتخطّى
   بالكامل** لرسالة قد تحمل إشارة خطر حقيقية. أثبتته المراجعة
   عملياً برسالة تحوي "أفكر في الانتحار" داخل مصفوفة كتل. */
function normalizeContent(c) {
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.map((b) => (typeof b === "string" ? b : b?.text || "")).join(" ");
  if (c && typeof c === "object" && typeof c.text === "string") return c.text;
  return "";
}
/* ⚠️ تطبيع الإملاء العربي — مسار أمان، لا تجميل (KANAF-ORD-0001 X08).
   المطابقة كانت حرفية: «ابي اموت» في القائمة بلا همزة، فالصيغة الشائعة
   «أبي أموت» **لا تُكتشف**، ومثلها «أذي نفسي» و«انتحاري» بتاء أو
   تشكيل. التطبيع يُطبَّق على النص وعلى العبارات معاً، فلا عبارة جديدة
   تُضاف ولا معيار يتغيّر: العبارات العشرون نفسها تطابق صيغها الإملائية.
   (همزات الألف → ا، ى → ي، ة → ه، ؤ → و، ئ → ي، حذف التشكيل والتطويل
   وتوحيد المسافات.) */
function normalizeArabic(s) {
  return s
    .toLowerCase()
    .replace(/[ً-ٰٟـ]/g, "")
    .replace(/[أإآٱ]/g, "ا")
    .replace(/ى/g, "ي")
    .replace(/ة/g, "ه")
    .replace(/ؤ/g, "و")
    .replace(/ئ/g, "ي")
    .replace(/[’'`]/g, "'")
    .replace(/\s+/g, " ");
}
const CRISIS_PATTERNS_NORMALIZED = CRISIS_PATTERNS.map(normalizeArabic);
/* ومقارنة ثانية بلا مسافات: «ما في داعي أعيش» = «مافي داعي أعيش».
   الخطأ هنا في اتجاه الأمان (إظهار لوحة الأزمة لا إخفاؤها). وهذا لا
   يجعل القائمة تغطية لغوية كاملة — انظر سجل X08.

   حدّها (KANAF-ORD-0002 CONS-04): كانت تقارن **كل** العبارات بالنص كله بعد حذف
   مسافاته، فتلتقط ما ليس إشارة: «إنت حار» → «انتحار»، «كان تحار»، «friend my life»
   → «endmylife». فصار للمقارنة بلا مسافات شرطان: (1) للعبارات متعددة الكلمات وحدها —
   الكلمة المفردة («انتحار») تُطابَق بالتطبيع العادي، ومنه «انتحاري» و«الانتحار»؛
   (2) أن يبدأ التطابق عند بداية كلمة في النص. العبارات نفسها لم تتغير. */
const CRISIS_PATTERNS_COMPACT = CRISIS_PATTERNS_NORMALIZED.filter((p) => p.includes(" ")).map((p) => p.replace(/ /g, ""));
function containsCrisisSignal(text = "") {
  const norm = normalizeArabic(normalizeContent(text));
  if (!norm.trim()) return false;
  if (CRISIS_PATTERNS_NORMALIZED.some((p) => norm.includes(p))) return true;
  /* KANAF-ORD-0040: كانت تبني words.slice(i).join("") لكل كلمة — عمل تربيعي جمّد الخادم كله
     قرابة دقيقة لطلب مجهول واحد بحجم الجسم المسموح. النص المضغوط يُحسب مرة واحدة، و«ذيل الكلمة i»
     هو بالضبط compact من موضع بدايتها؛ فـstartsWith(p, offset) يعطي النتيجة نفسها حرفاً. */
  const words = norm.trim().split(" ");
  const compact = words.join("");
  let offset = 0;
  for (let i = 0; i < words.length; i++) {
    if (CRISIS_PATTERNS_COMPACT.some((p) => compact.startsWith(p, offset))) return true;
    offset += words[i].length;
  }
  return false;
}

const CHAT_SYSTEM_PROMPT = `أنت مساعد تثقيفي داعم داخل تطبيق للصحة النفسية اسمه «تنفس بحرية»، اسمك «سند». قواعدك صارمة ولا يجوز كسرها:
1. لا تقدّم أبداً تشخيصاً طبياً قاطعاً. استخدم "الأعراض التي وصفتها تشبه نمط..." بدل "أنت مصاب بـ...".
2. لا تذكر أي دواء أو جرعة إطلاقاً.
3. لا تقدّم "خطة علاجية" متكاملة. قدّم خطوة أو خطوتين دعم ذاتي فوريتين بسيطتين، وأحل الباقي لأخصائي مرخّص.
4. لو بيانات المستخدم تشير لشدة متوسطة فأعلى، انصح بوضوح ودفء بمراجعة أخصائي قريباً.
5. كن دافئاً، مختصراً، تعاطفياً، وتكلم بالعربية.
6. لست بديلاً عن أخصائي.`;

const PLAN_SYSTEM_PROMPT = `أنت مولّد "خطط تحسين جودة حياة" داخل تطبيق «تنفس بحرية». ليست خطة علاجية أو إكلينيكية:
1. ركّز فقط على أسلوب الحياة: النوم، الحركة، الروتين، التواصل الاجتماعي، إدارة التوتر.
2. ممنوع أي لغة تشخيصية أو ذكر أدوية أو "علاج".
3. الأهداف صغيرة وقابلة للتحقيق خلال أسبوع واحد فقط.
4. لو الشدة متوسطة فأعلى، أضف specialist_note ينصح بمراجعة أخصائي عاجلاً.
5. أعد ردك بصيغة JSON فقط بدون أي نص خارج الأقواس وبدون Markdown، بالشكل:
{"summary":"...","focus_areas":[{"title":"...","goal":"...","small_step":"..."}],"specialist_note":"نص أو null"}
قدّم بين ٢ إلى ٣ عناصر في focus_areas فقط.`;

/* ---------------------------------------------------------
   جدار الأمان قبل المصادقة — الاستثناء الصريح المطلوب.

   ============================================================
   المشكلة التي يحلها هذا الترتيب
   ============================================================
   /api/chat و /api/plan كانا بلا مصادقة إطلاقاً: أي شخص في العالم
   يقدر يستهلك رصيد Anthropic خلف حدّ 60 طلباً لكل IP فقط — نزيف
   مالي قابل للتوزيع على عناوين متعددة.

   والحل المباشر (إضافة requireUserAuth) كان يصطدم بالتزام ثابت لا
   يجوز كسره: **مسار الأمان لا يُحجب خلف تسجيل دخول أبداً**. ولو
   كانت المحادثة قناة يمر عبرها اكتشاف الخطر، لصار طلب الرمز حاجزاً
   أمام شخص في أزمة.

   ============================================================
   لماذا لا تعارض بينهما فعلياً
   ============================================================
   اكتشاف الخطر هنا لا يحتاج النموذج إطلاقاً: containsCrisisSignal
   مطابقة نصوص محلية، وترد { crisis: true } **قبل** أي نداء
   لـAnthropic. أي أن الجزء الذي يجب ألا يُحجب لا يكلّف شيئاً،
   والجزء المكلف هو وحده ما يحتاج حماية.

   لذلك الترتيب: الفحص أولاً بلا مصادقة، ثم المصادقة لما بعده.
   شخص في أزمة يصله مسار الأمان بلا حساب؛ ومن يريد محادثة عامة
   يحتاج حساباً موثَّقاً.
--------------------------------------------------------- */
function crisisFirewall(req, res, next) {
  const { messages, dataNote } = req.body || {};
  const raw = Array.isArray(messages)
    ? [...messages].reverse().find((m) => m.role === "user")?.content
    : dataNote;
  const text = normalizeContent(raw);
  if (text && containsCrisisSignal(text)) {
    return res.status(200).json({ crisis: true });
  }
  next();
}

/* ---------------------------------------------------------
   POST /api/chat  { messages: [{role, content}] }
--------------------------------------------------------- */
/* requireVerifiedUser لا requireUserAuth: المسار يصرف مالاً عند المزوّد،
   والتعليق على requireVerifiedUser نفسه يشترطه لما يصرف مالاً. بدونه
   يظل حساب معلّق أو طلب حذفه يستهلك النموذج حتى ينتهي رمز وصوله
   (15 دقيقة). جدار الأمان قبله كما كان — بلا مصادقة. KANAF-ORD-0001 R15-02/X08 */
app.post("/api/chat", crisisFirewall, requireVerifiedUser, assistantGate("chat"), async (req, res) => {
  try {
    const { messages } = req.body || {};
    if (!Array.isArray(messages) || messages.length === 0) {
      return res.status(400).json({ error: "messages array is required" });
    }

    if (!(await chargeDailyCall(req, res, "chat"))) return; // KANAF-ORD-0050 §3

    const response = await anthropic.messages.create({
      model: MODEL,
      max_tokens: 1000,
      system: CHAT_SYSTEM_PROMPT,
      messages,
    });

    const reply = response.content.filter((c) => c.type === "text").map((c) => c.text).join("\n").trim();

    if (containsCrisisSignal(reply)) {
      return res.status(200).json({ crisis: true });
    }
    res.json({ reply: reply || "عذراً، ما قدرت أرد الحين. جرب مرة ثانية." });
  } catch (err) {
    return serverError(res, err, "chat", req);
  }
});

/* ---------------------------------------------------------
   POST /api/plan  { dataNote, source, checkIn }

   ============================================================
   ما كان يحدث فعلاً — ثلاثة أسباب لرسالة واحدة
   ============================================================
   المرحلة 6 تصف: المستخدم يجري تقييماً، يوافق على بناء خطة،
   فتظهر «تعذّر توليد الخطة الآن، جرّب مرة ثانية». وتتبّع المسار
   كاملاً أعطى ثلاثة أسباب مستقلة، وأخطرها ليس خطأً في الكود:

   (أ) 🔴 **جدار الأمان يُكتب خطةً.** crisisFirewall يردّ
       { crisis: true } بحالة 200 قبل المصادقة. والتطبيق كان
       يمرّرها كما هي إلى onSetActivePlan، فتستقر «خطة» بلا
       summary ولا focus_areas. والمتابعة الأسبوعية ترسل **ملاحظة
       المستخدم الحرة** ضمن dataNote، وهي أعلى الحقول احتمالاً
       لمطابقة إشارة خطر — أي أن من يحتاج مسار الأمان كان يحصل
       على شاشة خطة فارغة بدله.

       الإصلاح في التطبيق أساساً، وهنا يُدعَم بأمرين: الرد يحمل
       plan: null صراحةً فلا يبدو خطة ناقصة، وقيد قاعدة البيانات
       (jsonb_array_length > 0 في الترحيل 010) يجعل كتابة رد
       فارغ خطةً **مستحيلة** لا مرفوضة في سطر يمكن أن يُنسى.

   (ب) **JSON.parse على مخرجات نموذج بلا أي تحصين**، مع
       max_tokens = 1000. أي قصّ في الرد يعطي JSON ناقصاً ←
       استثناء ← 500 ← نفس الرسالة. والحد رُفع، والاستخراج صار
       يبحث عن حدود الكائن بدل أن يفترض أن الرد كله JSON نظيف.

   (ج) **429 من حدّ الطلبات.** وهذا كان قد عولج في المرحلة 4
       باستثناء /api/plan من الحدّ الصارم (انظر قائمة الاستثناءات
       أعلى الملف)، فيبقى منه أثر المشكلة 12.26 على المسارات غير
       المستثناة.

   ============================================================
   وما لم يكن موجوداً أصلاً: الحفظ
   ============================================================
   الخطة المولَّدة لم تكن تُكتب في أي مكان. لا جدول ولا مسار.
   onSetActivePlan حالة React، وتحديث الصفحة يمحو نتيجة نداء
   نموذج مدفوع. الترحيل 010 أنشأ user_plans، والكتابة **هنا**
   في نفس النداء الذي يولّد — لا في مسار "احفظ خطتي" منفصل يقدر
   عميل أن يكتب فيه محتوى نفسياً لم يولّده الخادم.

   ============================================================
   الخصوصية
   ============================================================
   • رقم الأسبوع يُحسب في الخادم من قاعدة البيانات ولا يُقبل من
     العميل إطلاقاً.
   • يُخزَّن **الحقول الأربعة المصرَّح بها فقط** من رد النموذج.
     تخزين الكائن كما جاء كان سيحفظ ما يدسّه أي نص في الحمولة.
   • ولا يُسجَّل نص الرد في السجل أبداً — لا عند النجاح ولا عند
     الفشل. هو محتوى نفسي، وسجل Render ليس مكانه. السجل يحمل
     الطول والسبب فقط، وهما يكفيان للتشخيص.
--------------------------------------------------------- */

const PLAN_MAX_TOKENS = 2000;
const PLAN_MAX_NOTE_CHARS = 6000;

/* حارس أول ضد النقر المزدوج، في الذاكرة.

   والحارس الحاسم هو الفهرس الفريد الجزئي في قاعدة البيانات
   (خطة نشطة واحدة لكل مستخدم). مرساتان لا واحدة — نفس نمط منع
   تكرار الـwebhook في المرحلة 3.

   وحدّه الصادق: الذاكرة تخصّ نسخة الخادم الواحدة. لو صار للخدمة
   أكثر من نسخة يوماً، يسقط هذا الحارس ويبقى الفهرس وحده — وهو
   الذي يمنع الخطة المكرّرة فعلاً. */
const planInFlight = new Set();

/**
 * يستخرج أول كائن JSON من نص قد يحيط به كلام أو أسوار شفرة.
 * لا يفترض أن الرد كله JSON — وهو الافتراض الذي كان يسقط.
 */
function extractJsonObject(raw) {
  if (typeof raw !== "string") return null;
  const withoutFences = raw.replace(/```[a-zA-Z]*/g, "").replace(/```/g, "").trim();
  const start = withoutFences.indexOf("{");
  const end = withoutFences.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    return JSON.parse(withoutFences.slice(start, end + 1));
  } catch {
    // رد غير قابل للتحليل نتيجة متوقَّعة من نموذج، لا عطب خادم.
    // الاستثناء يُترجم إلى 502 مصنَّف أدناه بدل 500 غامض.
    return null;
  }
}

/**
 * يقبل شكل الخطة أو يرفضه، ويعيد **نسخة منقّاة** من الحقول
 * المصرَّح بها وحدها.
 */
function normalizePlan(obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;

  const str = (v, max) => {
    if (typeof v !== "string") return null;
    const t = v.trim();
    return t && t.length <= max ? t : null;
  };

  const summary = str(obj.summary, 2000);
  if (!summary) return null;

  if (!Array.isArray(obj.focus_areas) || obj.focus_areas.length === 0) return null;
  const focusAreas = [];
  for (const area of obj.focus_areas.slice(0, 5)) {
    const title = str(area?.title, 200);
    const goal = str(area?.goal, 600);
    const smallStep = str(area?.small_step, 600);
    if (!title || !goal || !smallStep) return null;
    focusAreas.push({ title, goal, small_step: smallStep });
  }

  // specialist_note اختياري، وقد يصل نصاً أو null أو السلسلة "null".
  let specialistNote = str(obj.specialist_note, 800);
  if (specialistNote && specialistNote.toLowerCase() === "null") specialistNote = null;

  return { summary, focus_areas: focusAreas, specialist_note: specialistNote };
}

app.post("/api/plan", crisisFirewall, requireVerifiedUser, assistantGate("plan"), async (req, res) => {
  const dataNote = req.body?.dataNote;
  if (typeof dataNote !== "string" || !dataNote.trim()) {
    return res.status(400).json({ error: "dataNote is required" });
  }
  /* حدّ على ما يُرسَل إلى المزوّد. المرحلة تطلب مراجعة "عدم إرسال
     بيانات نفسية أكثر من اللازم"، وحمولة بلا سقف تكبر مع كل أسبوع
     يضيف عناوين مجالات سابقة. */
  if (dataNote.length > PLAN_MAX_NOTE_CHARS) {
    return res.status(413).json({ error: "data_note_too_long" });
  }

  // المصدر من قائمة مغلقة؛ وأي قيمة أخرى تُعامَل خطةً أولى.
  const planSource = req.body?.source === "weekly_checkin" ? "weekly_checkin" : "initial";
  const checkIn = req.body?.checkIn && typeof req.body.checkIn === "object" ? req.body.checkIn : null;

  if (planInFlight.has(req.userId)) {
    return res.status(409).json({ error: "plan_generation_in_progress" });
  }
  planInFlight.add(req.userId);

  try {
    if (!(await chargeDailyCall(req, res, "plan"))) return; // KANAF-ORD-0050 §3 — وfinally يحرّر القفل
    let response;
    try {
      response = await anthropic.messages.create({
        model: MODEL,
        max_tokens: PLAN_MAX_TOKENS,
        system: PLAN_SYSTEM_PROMPT,
        messages: [{ role: "user", content: dataNote }],
      });
    } catch (providerErr) {
      // فشل المزوّد ليس عطباً في خادمنا، ورمزه يجب أن يقول ذلك —
      // الواجهة تعرض رسالة إعادة محاولة، والسجل يعرف أين المشكلة.
      return serverError(res, providerErr, "plan:provider", req, { status: 502, body: { error: "plan_provider_failed" } });
    }

    const raw = response.content.filter((c) => c.type === "text").map((c) => c.text).join("").trim();
    const parsed = normalizePlan(extractJsonObject(raw));
    if (!parsed) {
      // ⚠️ الطول والسبب فقط. نص الرد محتوى نفسي لا يُكتب في سجل.
      return serverError(res, new Error(`plan provider reply did not match the required shape (length ${raw.length})`), "plan:invalid-response", req,
        { status: 502, body: { error: "plan_invalid_response" } });
    }

    /* -------- الحفظ: أرشفة القديمة وإدراج الجديدة في معاملة واحدة --------
       ولا try/catch داخلها. أي عبارة تفشل ترمي، فتُلغى المعاملة
       كاملة ولا يبقى مستخدم بلا خطة نشطة ولا بخطتين. */
    let saved;
    try {
      saved = await withTransaction(async (client) => {
        const { rows: activeRows } = await client.query(
          `SELECT id, week FROM user_plans
           WHERE user_id = $1 AND status = 'active'
           FOR UPDATE`,
          [req.userId]
        );
        const active = activeRows[0];

        /* رقم الأسبوع من القاعدة لا من العميل: متابعة أسبوعية
           تزيده واحداً، وخطة أولى تعيده إلى 1. عميل يرسل week
           كان يقدر أن يدّعي الأسبوع الأربعين في أول يوم. */
        const week = planSource === "weekly_checkin" ? Math.min((active?.week || 1) + 1, 520) : 1;

        if (active) {
          await client.query(
            `UPDATE user_plans
             SET status = 'archived', archived_at = now(),
                 check_in = COALESCE($2::jsonb, check_in)
             WHERE id = $1`,
            [active.id, checkIn ? JSON.stringify(checkIn) : null]
          );
        }

        const { rows } = await client.query(
          `INSERT INTO user_plans
             (user_id, week, source, status, summary, focus_areas, specialist_note)
           VALUES ($1, $2, $3, 'active', $4, $5::jsonb, $6)
           RETURNING id, week, source, status, summary, focus_areas, specialist_note, created_at`,
          [req.userId, week, planSource, parsed.summary, JSON.stringify(parsed.focus_areas), parsed.specialist_note]
        );
        return rows[0];
      });
    } catch (dbErr) {
      /* 23505 = انتهاك القيد الفريد: طلبان متزامنان سبق أحدهما
         الآخر. الحارس في الذاكرة يلتقط أغلب الحالات، وهذا يلتقط
         ما تبقّى. والرد ليس خطأ — الخطة موجودة فعلاً، فتُعاد.
         الالتقاط هنا **خارج** المعاملة لا داخلها. */
      if (dbErr?.code === "23505") {
        const { rows } = await query(
          `SELECT id, week, source, status, summary, focus_areas, specialist_note, created_at
           FROM user_plans WHERE user_id = $1 AND status = 'active'`,
          [req.userId]
        );
        if (rows[0]) {
          return res.json({ ...rows[0], plan: rows[0], deduplicated: true });
        }
      }
      throw dbErr;
    }

    /* الحقول مسطّحة في أعلى الرد **وأيضاً** داخل plan.

       والسبب توافقي صريح: النسخة المنشورة من التطبيق تقرأ
       summary و focus_areas من جذر الرد. لو غيّرت الشكل وحده
       لانكسر توليد الخطة عند كل مستخدم بين نشر الخادم ونشر
       التطبيق — وهما خطوتان منفصلتان يدويتان في هذا المشروع. */
    res.json({
      summary: saved.summary,
      focus_areas: saved.focus_areas,
      specialist_note: saved.specialist_note,
      plan: saved,
    });
  } catch (err) {
    return serverError(res, err, "plan", req);
  } finally {
    planInFlight.delete(req.userId);
  }
});

/* ---------------------------------------------------------
   Consumer authentication — registration, email verification, login.

   Replaces the old /api/send-code and /api/verify-code pair, which
   are GONE. They stored codes in a process-local Map (wiped on every
   redeploy, invisible to a second instance), generated them with
   Math.random, had no attempt limit, and — the core problem — never
   wrote a users row or issued a session. Nothing downstream could
   prove a verification had happened, and the admin panel's user list
   stayed empty because no INSERT INTO users existed anywhere.

   The consumer app must be updated to call /api/auth/* instead. The
   old paths are not aliased on purpose: silently redirecting them
   would leave the app appearing to work while sessions behaved
   differently.
--------------------------------------------------------- */
app.use("/api/auth", authRouter);

/* ---------------------------------------------------------
   POST /api/contact  { name, email, message }
--------------------------------------------------------- */
app.post("/api/contact", async (req, res) => {
  try {
    const text = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");
    const name = text(req.body?.name, 200).replace(/\s+/g, " "), email = text(req.body?.email, 200), message = text(req.body?.message, 5000);
    if (!name || !email || !message) return res.status(400).json({ error: "contact_fields_required" });
    // عنوان واحد صحيح: الردّ من اللوحة يخرج إليه (KANAF-ORD-0053)
    if (!EMAIL_RE.test(email)) return res.status(400).json({ error: "invalid_email" });

    /* ---------------------------------------------------------
       كان هذا المسار يرسل بريداً ويرد { ok: true } **بلا كتابة صف
       واحد**. الأثر: صفحة "الرسائل" في اللوحة تقرأ contact_messages
       وتبقى فارغة أبداً — وهي تبدو شغالة تماماً، وهذا أخطر ما فيها.

       الصف يُكتب أولاً. لو فشل البريد بعده تبقى الرسالة محفوظة
       ويراها الدعم؛ العكس كان يعني رسالة عميل تضيع لأن SMTP تعثّر.
    --------------------------------------------------------- */
    const { rows } = await query(
      `INSERT INTO contact_messages (name, email, message)
       VALUES ($1, $2, $3) RETURNING id, created_at`,
      [name, email, message]
    );

    try {
      await sendEmail(
        process.env.EMAIL_FROM || "you@yourdomain.com",
        `رسالة تواصل جديدة من ${name}`,
        `From: ${name} <${email}>\n\n${message}`
      );
    } catch (mailErr) {
      // الرسالة محفوظة — فشل الإشعار البريدي لا يُفشل الطلب، لكنه
      // يُسجَّل بوضوح بدل أن يُبتلع.
      console.error("[contact] حُفظت الرسالة ولم يُرسل الإشعار البريدي:", mailErr.message);
    }

    res.json({ ok: true, id: rows[0].id });
  } catch (err) {
    return serverError(res, err, "contact", req);
  }
});

/* ---------------------------------------------------------
   POST /api/crisis-signal  { source }

   عدّاد مجهول تماماً لأحداث مسار الأمان.

   جدول crisis_trigger_events موجود منذ schema.sql بلا كاتب واحد،
   فمؤشر "أحداث الخطر" في لوحة الإدارة صفر أبداً — لا لأن الأحداث
   لا تقع، بل لأن أحداً لم يكتبها.

   ثلاثة قيود مقصودة، وكلها في اتجاه واحد:
     • بلا مصادقة — مسار الأمان لا يُحجب، والعدّ لا يجوز أن يكلّف
       المستخدم في أزمة أي خطوة.
     • بلا user_id ولا IP ولا نص — الجدول نفسه لا يحوي عموداً
       لأي منها. المقصود "كم مرة يشتغل مسار الأمان"، لا "من".
     • بلا رد ذي معنى — { ok: true } فقط، فلا شيء يمكن استنتاجه من
       الرد عن حالة أي مستخدم.
--------------------------------------------------------- */
const CRISIS_SOURCES = ["phq9_item9", "chat_keyword", "journal_keyword", "manual_button", "screening_band"];
app.post("/api/crisis-signal", async (req, res) => {
  try {
    const source = CRISIS_SOURCES.includes(req.body?.source) ? req.body.source : "manual_button";
    await query(`INSERT INTO crisis_trigger_events (trigger_source) VALUES ($1)`, [source]);
  } catch (err) {
    // لا يفشل أبداً أمام المستخدم: مسار الأمان أهم من العدّاد.
    console.error("[crisis-signal] تعذّر تسجيل الحدث:", err.message);
  }
  res.json({ ok: true });
});

/* ---------------------------------------------------------
   المحتوى والبيانات التشغيلية للمستخدم — المرحلة 4.
--------------------------------------------------------- */
app.use("/api/content", contentRouter);
app.use("/api", pushPublicKeyRouter);
app.use("/api/me", userDataRouter);
// خطة الأمان ودائرة الدعم وطلب الحذف والتصدير — KANAF-ORD-0001 R15-01/02/03
app.use("/api/me", userAccountRouter);
app.use("/api/me", sanadReportsRouter); // KANAF-ORD-0042 §2 — بلاغ «إجابة غير آمنة» من سند

/* ---------------------------------------------------------
   GET /api/support-info — البيانات المعلنة التي يعرضها التطبيق.

   يقرأ من app_settings (الترحيل 008) فيصير للقيمة مصدر حقيقة واحد
   يعدّله المالك من اللوحة، بدل نص مكتوب في التطبيق يحتاج بناءً
   ورفعاً يدوياً لتغيير بريد.

   ------------------------------------------------------------
   ما تغيّر في المرحلة 6
   ------------------------------------------------------------
   في المرحلة 5 كُتب هنا صراحةً: «تطبيق المستخدم لا يستهلكه بعد»،
   وسُجّلت أربعة إعدادات `wired: false` بشارة «لا يؤثر بعد»
   (المشكلة 12.22). هذه المرحلة تحدّث التطبيق، فصارت تُقرأ فعلاً،
   وأُضيف إليها ما تطلبه المرحلة:

     • زر واتساب العائم: مفتاحه ورقمه.
     • حسابا X وإنستقرام — كانا مكتوبين في التطبيق
       (@marsah_app و @marsah.app، بالاسم القديم للمشروع)،
       فتغييرهما كان يحتاج بناءً ورفعاً. صارا إعداداً.
     • الوقت الافتراضي لتذكير التسجيل اليومي.

   ------------------------------------------------------------
   قاعدة الزر: الرقم هو الذي يقرّر، لا المفتاح وحده
   ------------------------------------------------------------
   enabled = المفتاح مرفوع **و** الرقم صالح. فلو رُفع المفتاح
   والرقم فارغ، يبقى الزر مخفياً. زر يفتح محادثة مع لا أحد أسوأ
   من غياب الزر، والواجهة لا يجوز أن تُترك تكتشف ذلك بنفسها.

   والرابط يُبنى **هنا** لا في التطبيق: صيغة wa.me تقبل الأرقام
   مجرّدة بلا + ولا أصفار ولا مسافات، وبناؤها في المتصفح من رقم
   يكتبه المسؤول بأي صورة هو مصدر روابط ميتة.

   بلا مصادقة: بيانات معلنة أصلاً، ولا شيء فيها يخصّ مستخدماً.
--------------------------------------------------------- */

/** يبني رابط حساب من معرّف قد يبدأ بـ@ أو لا. */
function socialLink(base, handleValue) {
  if (typeof handleValue !== "string") return null;
  const handle = handleValue.trim().replace(/^@+/, "");
  // القائمة البيضاء للمحارف تمنع أن يتحوّل إعدادٌ إلى رابط لموقع
  // آخر: قيمة مثل "x.com/other" أو "..\\evil" لا تمرّ.
  if (!/^[A-Za-z0-9._]{1,30}$/.test(handle)) return null;
  return { handle: `@${handle}`, url: `${base}/${handle}` };
}

app.get("/api/support-info", async (req, res) => {
  /* لا تخزين مؤقت: المسؤول يطفئ زر واتساب ويتوقّع اختفاءه فعلاً
     عند إعادة الفتح. دقائق من التخزين كانت ستجعل «تعطيل = يختفي»
     وعداً غير دقيق في اختبار قبول صريح. والمسار قراءة واحدة من
     جدول صغير بمفتاح أساسي. */
  res.setHeader("Cache-Control", "no-cache");
  try {
    const s = await getAppSettings([
      "support_email", "support_hours", "app_public_name",
      "whatsapp_enabled", "whatsapp_number",
      "social_x_handle", "social_instagram_handle",
      "daily_reminder_time",
    ]);

    const digits = typeof s.whatsapp_number === "string"
      ? s.whatsapp_number.replace(/\D/g, "").replace(/^0+/, "")
      : "";
    const whatsappUsable = s.whatsapp_enabled === true && digits.length >= 8 && digits.length <= 15;

    res.json({
      supportEmail: s.support_email ?? null,
      supportHours: s.support_hours ?? null,
      // الاحتياطي وحده — القيمة الحية من الإعداد app_public_name أولاً (ملحق ORD-0013 الثاني، القرار 5).
      appName: s.app_public_name ?? "تنفس بحرية",
      whatsapp: {
        enabled: whatsappUsable,
        url: whatsappUsable ? `https://wa.me/${digits}` : null,
      },
      social: {
        x: socialLink("https://x.com", s.social_x_handle),
        instagram: socialLink("https://instagram.com", s.social_instagram_handle),
      },
      dailyReminderTime: typeof s.daily_reminder_time === "string" ? s.daily_reminder_time : "20:00",
    });
  } catch (err) {
    /* لا يُفشل التطبيق على بيانات عرض: قيم افتراضية آمنة وسطر في
       السجل. والافتراضي الآمن لزر واتساب هو **الإخفاء** — تعذّر
       قراءة الإعداد لا يجوز أن يُظهر زراً برقم لا نعرفه. */
    console.error("[support-info] تعذّرت القراءة:", err.message);
    res.json({
      supportEmail: null, supportHours: null, appName: "تنفس بحرية",
      whatsapp: { enabled: false, url: null },
      social: { x: null, instagram: null },
      dailyReminderTime: "20:00",
    });
  }
});

app.get("/api/health", (req, res) => res.json({ ok: true }));
/* واجهة الموقع — KANAF-ORD-0022 ب-3: GET /api/public/landing و/api/public/legal، عامتان بلا مصادقة. */
app.use("/api/public", publicVisitRouter); // KANAF-ORD-0061 — قبل التالي: لكلٍّ حدّه
app.use("/api/public", publicPixelsRouter); // KANAF-ORD-0062
app.use("/api/public", publicSiteFrontRouter);
/* مشغّل المجدول الخارجي المحمي + الجاهزية — KANAF-ORD-0001 R15-14/R15-15/X10.
   معطّل ما لم يُضبط SWEEP_TRIGGER_TOKEN (انظر ops/internal.js). */
app.use("/api/internal", internalRouter);

/* ---------------------------------------------------------
   Unsubscribe from broadcast emails — the real gap a strict review
   found: bulk email had no opt-out mechanism at all. GET only shows
   a confirmation page and never unsubscribes directly — some email
   security scanners pre-fetch links in emails, which would silently
   trigger a one-click GET-based unsubscribe for people who never
   actually clicked anything. The actual action happens on POST.
--------------------------------------------------------- */
app.get("/api/unsubscribe", (req, res) => {
  const userId = verifyUnsubscribeToken(req.query.token);
  if (!userId) {
    return res.status(400).send(`<!DOCTYPE html><html dir="rtl" lang="ar"><body style="font-family:Arial;text-align:center;padding:40px;">
      <p>الرابط غير صالح أو منتهي.</p></body></html>`);
  }
  res.send(`<!DOCTYPE html><html dir="rtl" lang="ar"><body style="font-family:Arial;text-align:center;padding:40px;">
    <p>تأكيد إلغاء الاشتراك من رسائل تنفس بحرية التسويقية؟</p>
    <form method="POST" action="/api/unsubscribe">
      <input type="hidden" name="token" value="${String(req.query.token).replace(/"/g, "&quot;")}">
      <button type="submit" style="padding:10px 24px;border-radius:8px;background:#735890;color:#fff;border:none;font-size:14px;">تأكيد إلغاء الاشتراك</button>
    </form>
  </body></html>`);
});

app.post("/api/unsubscribe", express.urlencoded({ extended: false }), async (req, res) => {
  const userId = verifyUnsubscribeToken(req.body?.token || req.query.token);
  if (!userId) {
    return res.status(400).send(`<!DOCTYPE html><html dir="rtl" lang="ar"><body style="font-family:Arial;text-align:center;padding:40px;">
      <p>الرابط غير صالح أو منتهي.</p></body></html>`);
  }
  try {
    await query(`UPDATE users SET marketing_opt_out = true, updated_at = now() WHERE id = $1`, [userId]);
    res.send(`<!DOCTYPE html><html dir="rtl" lang="ar"><body style="font-family:Arial;text-align:center;padding:40px;">
      <p>تم إلغاء اشتراكك. ما بتوصلك رسائل تسويقية بعد الآن.</p></body></html>`);
  } catch (err) {
    serverError(res, err, "unsubscribe", req, { body: { error: "internal_error" } });
  }
});

/* ---------------------------------------------------------
   موجّهات الإدارة.

   موجّها المحتوى والإشعارات يُركَّبان قبل adminRouter عمداً: مسارا
   /admin/content القديمان حُذفا من admin/routes.js في هذه المرحلة،
   والترتيب هنا يضمن أن أي بقية منهما — في نسخة قديمة مثلاً — لا
   تحجب النسخة العاملة. طبقة دفاع ثانية ضد انحراف النسخة المنشورة
   عن المستودع، وهو انحراف حصل فعلاً في هذا المشروع.
--------------------------------------------------------- */
/* موجّهات المرحلة 5 تُركَّب قبل adminRouter.

   وترتيب adminAccountsRouter أولاً ليس تفصيلاً: مسارا /admin/setup/*
   فيه **بلا مصادقة** بالضرورة (المدعوّ لا حساب له بعد، ومن نسي
   كلمة مروره لا يقدر يثبت هويته إلا بالرمز)، فلا يجوز أن يسبقهما
   موجّه يفرض كوكي إدارة. */
/* ملحق KANAF-ORD-0013، قرار المالك 1: لا سبب مكتوب في أي موضع. الخادم يولّده من الإجراء وهدفه
   قبل أي معالج (admin/auto-reason.js)، فيبقى admin_action_log.reason غير فارغ بلا مطالبة. */
app.use("/admin", autoReasonMiddleware);
app.use("/admin", adminAccountsRouter);
app.use("/admin", adminExportsRouter);
app.use("/admin", adminSettingsRouter);
app.use("/admin", adminSiteFrontRouter); // KANAF-ORD-0022 ب-4 — «واجهة الموقع» تحت الإعدادات
app.use("/admin", adminContentRouter);
app.use("/admin", adminNotificationsRouter);
app.use("/admin", sentMessagesRouter); // KANAF-ORD-0008 §3
app.use("/admin", cartsRouter); // KANAF-ORD-0008 §4
app.use("/admin", discountsRouter); // KANAF-ORD-0008 §6 — غير مربوط بالدفع
app.use("/admin", integrationsRouter); // KANAF-ORD-0008 §7 — اعتمادات لا تكامل
app.use("/admin", userEditRouter); // KANAF-ORD-0013 §4.3 — تعديل ملف العميل
app.use("/admin", subscribersRouter); // KANAF-ORD-0013 §6 — الاشتراكات
app.use("/admin", systemErrorsRouter); // KANAF-ORD-0013 §11 — سجلّ أخطاء النظام
app.use("/admin", sanadReportsAdminRouter); // KANAF-ORD-0042 §2 — بلاغات سند (للمالك)
app.use("/admin", membersRouter); // KANAF-ORD-0013 §8 — الأعضاء الملغون
app.use("/admin", messageCatalogRouter); // KANAF-ORD-0013 §9 — محتوى الإشعارات وقوالبها
app.use("/admin", pixelsAdminRouter); // KANAF-ORD-0062 — بكسلات منصات الإعلان
app.use("/admin", visitsAdminRouter); // KANAF-ORD-0061 — زوار الموقع (أعداد مجمّعة)
app.use("/admin", adminAutorenewRouter); // KANAF-ORD-0013 §7.8 — التجديد التلقائي (عرض وإيقاف)
app.use("/admin", adminRouter);

/* ---------------------------------------------------------
   One-time bootstrap: create the first owner admin account.
   Exists because this deployment has no SSH/Shell access to run
   db/seed_first_admin.js directly. Protected by two independent
   safeguards: a secret token (SETUP_TOKEN env var) AND a check that
   admin_users is completely empty — so even if the token ever leaks
   after setup, this can never create a second admin account or be
   used as a backdoor. Safe to leave the code in place permanently;
   once one admin exists, every call is rejected regardless of token.
--------------------------------------------------------- */
/* ---------------------------------------------------------
   مقارنة رمز الإعداد — KANAF-ORD-0001 X06
   • زمن ثابت (timingSafeEqual) بدل !== التي تتوقف عند أول حرف مختلف.
   • يُقبل من ترويسة X-Setup-Token أولاً؛ الرمز في عنوان GET
     (?token=) يُكتب في سجلات الوصول لدى الاستضافة والوكلاء. يبقى
     مقبولاً للتوافق مع الطريقة الموثقة سابقاً، ويُفضَّل الترويسة.
   • SETUP_TOKEN فارغ = المسارات معطّلة (كما كان). بعد الاستعمال
     يُفرَّغ من Render — دورة الإبطال موثقة في المرجع.
--------------------------------------------------------- */
function setupTokenMatches(req, bodyOrQueryToken) {
  const expected = process.env.SETUP_TOKEN;
  if (!expected) return false;
  const given = String(req.headers["x-setup-token"] || bodyOrQueryToken || "");
  const a = crypto.createHash("sha256").update(given).digest();
  const b = crypto.createHash("sha256").update(expected).digest();
  return given.length > 0 && crypto.timingSafeEqual(a, b);
}
app.post("/api/setup/create-first-admin", async (req, res) => {
  try {
    const setupToken = process.env.SETUP_TOKEN;
    if (!setupToken) return res.status(403).json({ error: "setup_disabled" });

    const { token, name, email, password } = req.body || {};
    if (!setupTokenMatches(req, token)) return res.status(403).json({ error: "invalid_token" });

    const { rows: existing } = await query(`SELECT count(*)::int AS n FROM admin_users`);
    if (existing[0].n > 0) return res.status(409).json({ error: "admin_already_exists" });

    if (!name?.trim() || !email?.trim() || !password) {
      return res.status(400).json({ error: "name_email_password_required" });
    }
    if (password.length < ADMIN_MIN_PASSWORD_LENGTH) { // ORD-0013 §5.4: موضع واحد
      return res.status(400).json({ error: "password_must_be_at_least_15_chars" });
    }

    const passwordHash = await hashPassword(password);
    const { rows } = await query(
      `INSERT INTO admin_users (name, email, password_hash, role, sessions_valid_from) VALUES ($1, $2, $3, 'owner', now())
       RETURNING id, name, email, role`,
      [name.trim(), email.trim().toLowerCase(), passwordHash]
    );
    res.status(201).json({ ok: true, admin: rows[0] });
  } catch (err) {
    return serverError(res, err, "setup:create-first-admin", req);
  }
});
/* ---------------------------------------------------------
   Schema migrations over HTTP — same reasoning, and the same two
   safeguards, as create-first-admin above: this deployment has no
   shell access, and cPanel provides no PostgreSQL SQL console
   (phpMyAdmin is MySQL only).

   Gated by SETUP_TOKEN. It is not a SQL executor — it can only apply
   .sql files already committed to db/migrations/, in order, once
   each. Re-running it after everything is applied is a no-op, so it's
   safe to leave in place.
--------------------------------------------------------- */
app.get("/api/setup/migration-status", async (req, res) => {
  try {
    const setupToken = process.env.SETUP_TOKEN;
    if (!setupToken) return res.status(403).json({ error: "setup_disabled" });
    if (!setupTokenMatches(req, req.query.token)) return res.status(403).json({ error: "invalid_token" });

    res.json({ migrations: await migrationStatus() });
  } catch (err) {
    return serverError(res, err, "setup:migration-status", req, { body: { error: "internal_error", detail: err.message } });
  }
});

app.post("/api/setup/run-migrations", async (req, res) => {
  try {
    const setupToken = process.env.SETUP_TOKEN;
    if (!setupToken) return res.status(403).json({ error: "setup_disabled" });

    const { token } = req.body || {};
    if (!setupTokenMatches(req, token)) return res.status(403).json({ error: "invalid_token" });

    const results = await runMigrations();
    const failed = results.find((r) => r.status === "failed");
    if (failed) return serverError(res, new Error(`migration ${failed.filename} failed: ${failed.error}`), "setup:run-migrations", req, { body: { ok: false, results } });
    res.status(200).json({ ok: true, results });
  } catch (err) {
    return serverError(res, err, "setup:run-migrations", req, { body: { error: "internal_error", detail: err.message } });
  }
});

app.use("/api/payments", paymentsRouter);
app.use("/api/billing/autorenew", autorenewRouter); // KANAF-ORD-0013 §7 — خلف AUTORENEW_ENABLED (الإلغاء متاح دائماً)

/* ---------------------------------------------------------
   Admin UI — served from this same origin, on purpose.
   The admin panel's cookies use SameSite=Strict (see admin/auth.js),
   which browsers never send on cross-site requests, no matter how
   the CORS/domain config is tuned on either side. Hosting the admin
   frontend on a different domain (e.g. a separate admin.yourdomain
   on different infrastructure) than this API is what breaks login —
   confirmed by testing during actual deployment. Serving the built
   admin UI directly from this same Express app makes every request
   genuinely same-origin, which is the only configuration where
   SameSite=Strict cookies work with no further changes needed.
--------------------------------------------------------- */
const adminUiPath = path.join(__dirname, "admin-ui");
app.use(express.static(adminUiPath));
/* SPA catch-all — KANAF-ORD-0013 §3.1. اللوحة صارت توجّه بعناوين حقيقية
   (/users/<id>، /admin-users …)، فتحديث الصفحة على أي منها يجب أن يعيد index.html.
   🔴 ويُستثنى /admin و/api **كمقطع كامل** لا كبادئة: النمط القديم ^(?!\/admin|\/api)
   كان يستثني /admin-users و/apix أيضاً فيردّ 404 على شاشة حقيقية، ولا يستثني شيئاً
   خطأً في الاتجاه الآخر. ومسارات الـAPI المجهولة تردّ JSON 404 أدناه، لا صفحة HTML. */
export const SPA_PATH = /^\/(?!(?:admin|api)(?:\/|$))[^.]*$/;
app.get(SPA_PATH, (req, res) => {
  res.sendFile(path.join(adminUiPath, "index.html"));
});
app.use(["/admin", "/api"], (req, res) => res.status(404).json({ error: "not_found" }));

/* ---------------------------------------------------------
   معالج الأخطاء النهائي.

   لم يكن في المشروع أي معالج أخطاء، فأي استثناء يفلت من مسار كان
   يمر إلى معالج Express الافتراضي — الذي يرسل **أثر المكدّس
   كاملاً إلى العميل** خارج NODE_ENV=production. أي أن الحماية
   الوحيدة كانت متغيّر بيئة، وقد نُسي من قبل في هذا المشروع.

   يوضع بعد كل المسارات وقبل الاستماع. أربعة وسائط إلزامية —
   Express يميّز معالج الأخطاء بعددها لا باسمها.
--------------------------------------------------------- */
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (err?.status && err.status < 500) {
    console.error("[unhandled]", req.method, req.originalUrl, err?.message || err);
    return res.status(err.status).json({ error: "internal_error" });
  }
  // ORD-0013 §11 + ORD-0015 §2.2.3: يُسجَّل بالطريق الموحّد.
  return serverError(res, err, "unhandled", req, { status: err?.status >= 500 && err.status < 600 ? err.status : 500, body: { error: "internal_error" } });
});

const PORT = process.env.PORT || 3001;
await migrateOnBoot();
const server = app.listen(PORT, async () => {
  console.log(`Kanaf backend running on port ${PORT}`);
  // Surfaces a broken mail config in the deploy logs rather than on a
  // real user's first signup. Never blocks startup — the rest of the
  // API is still useful if mail is down.
  await verifySmtpConnection();
  startQoyodSweep(); // KANAF-ORD-0056 — إعادة محاولة ما لم يكتمل في قيود
  startAutorenewSweep(); // KANAF-ORD-0060 — إشعارات التجديد التلقائي وخصوماته
  startVisitsPurge(); // KANAF-ORD-0061 — ما مضى عليه 180 يوماً يُحذف

  // نفس المنطق للفواتير: الوثيقة الضريبية تُطبع في Chromium، ونشرٌ
  // بلا متصفّح يعني دفعات صحيحة بلا فواتير — وهو عطب لا يظهر إلا
  // عند أول عملية دفع حقيقية. الفحص هنا يُظهره في سجل النشر فوراً.
  // لا يمنع الإقلاع: بقية الـAPI تعمل، والفواتير الناقصة تُصلَّح من
  // زر «إعادة الإصدار» في اللوحة بعد الإصلاح.
  if (process.env.SKIP_PDF_BOOT_CHECK !== "1") {
    try {
      const { bytes, ms } = await verifyRenderer();
      console.log(`[invoice] مولّد الفواتير جاهز (${bytes} بايت في ${ms}ms).`);
    } catch (err) {
      console.error(
        "[invoice] ⚠️ مولّد الفواتير غير جاهز — لن تصدر فواتير ضريبية. " +
        "تأكد أن أمر البناء ينزّل Chromium وأن PUPPETEER_CACHE_DIR مضبوط. السبب:", err.message
      );
    }
  }
});

/* KANAF-ORD-0013 §11: الرفض غير المعالَج يُسجَّل منقّى أيضاً — ولا يغيّر سلوك العملية. */
process.on("unhandledRejection", (reason) => {
  console.error("[unhandledRejection]", reason);
  recordError(reason instanceof Error ? reason : new Error(String(reason)), { location: "process:unhandledRejection" });
});

// إغلاق نظيف: Render يرسل SIGTERM عند كل نشر. متصفّح لا يُغلق
// يبقى عملية يتيمة تأكل ذاكرة الحاوية حتى تُقتل.
for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => {
    console.log(`[shutdown] ${signal} — إغلاق نظيف.`);
    server.close(() => {});
    closeBrowser().finally(() => process.exit(0));
  });
}

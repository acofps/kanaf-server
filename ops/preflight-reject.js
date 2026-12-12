import { recordError } from "./error-log.js";

/* ============================================================
   ردّ موحّد على الطلب التمهيدي من أصل غير مسموح — KANAF-ORD-0030 §2

   قبله: OPTIONS من أصل غير مسموح كان يأخذ ردّاً يختلف بموضع المسار لا
   بالأصل: الطرق داخل Router تردّ 200 بترويسة Allow (Express يجيب OPTIONS
   تلقائياً)، والطرق المسجّلة على app مباشرة (/api/chat و/api/contact
   و/api/plan …) تصل إلى صائد 404، وما خارج /admin و/api يصل إلى 404
   الافتراضي بصفحة HTML. كلها بلا Access-Control-Allow-Origin فالمتصفح يحجبها
   كلها، لكن الرفض كان يبدو مرة نجاحاً ومرة «غير موجود».

   بعده: يُنهى الطلب هنا وحده، أول وسيط بعد شبكة 5xx، بـ403
   { error: "forbidden_origin" } — الرمز نفسه والجسم نفسه في حارس الإدارة —
   بلا أي ترويسة Access-Control-*، ومع Vary: Origin لأن الردّ يتبع الأصل.

   لماذا 403 لا 204 ولا 404:
     • المتصفح يفشل الطلب التمهيدي بلا Allow-Origin أيّاً كان الرمز، فالرمز
       لا يغيّر الحجب؛ يغيّر ما يقرؤه الإنسان في أدوات المطوّر وفي السجلات.
     • 204/200 «نجاح» لطلب رُفض، و404 «غير موجود» لمسار موجود. 403 يقول
       الحقيقة: الأصل ممنوع.
     • وهو ما يردّه حارس الإدارة على الأصل الممنوع، فلا رمزان لمعنى واحد.

   «غير مسموح» = ما لن يعطيه وسيط CORS في index.js ترويسة Allow-Origin،
   بالقاعدة نفسها حرفاً (والاختبار test-59 يقارن القرارين على الطرفين):
     • /admin و/admin/*: CORS خارجها (أ-1)، فكل أصل غير أصل الطلب نفسه ممنوع.
     • غيرها: مسموح إن غابت الترويسة، أو كانت أصل الطلب نفسه، أو كانت
       ALLOWED_ORIGINS فارغة (تطوير محلي)، أو كان الأصل فيها.
     • /api/public/*: لا يمسّه هذا الوسيط. لها CORS خاص بقائمة أخرى
       (admin/site-front.js) وتردّ OPTIONS بنفسها 405 من أي أصل — ممنوع
       تغيير منطقها في هذا الأمر.

   التسجيل في «أخطاء النظام»: مرة واحدة لكل أصل في عمر العملية. الحالة في
   ذاكرة العملية لا في القاعدة، وبسقف PREFLIGHT_LOG_MAX_ORIGINS أصل. عند
   بلوغ السقف لا يُطرد قديم ليدخل جديد: ترويسة Origin يكتبها المرسل، والطرد
   كان سيجعل من يدوّر أصولاً أكثر من السقف يكتب في القاعدة بلا حدّ، ويدفع
   صفوف الأخطاء الحقيقية خارج سقف السجل (ERROR_LOG_MAX_ROWS يحذف الأقدم).
   فيُسجَّل سطر واحد «بلغ السقف» ثم يسكت التسجيل حتى إعادة التشغيل، ويبقى
   الرفض نفسه قائماً لكل الأصول.
   ============================================================ */

export const PREFLIGHT_LOG_MAX_ORIGINS = 100;
const ORIGIN_MAX_LEN = 200;

export function isPublicSiteFrontPath(p) {
  return p.startsWith("/api/public/");
}
function isAdminPath(p) {
  return p === "/admin" || p.startsWith("/admin/");
}

/** هل يعطي وسيط CORS هذا الطلب Allow-Origin؟ (لغير /api/public) */
export function corsWouldAllow(req, allowedOrigins) {
  const origin = req.headers.origin;
  const selfOrigin = `${req.protocol}://${req.get("host")}`;
  if (isAdminPath(req.path)) return !origin || origin === selfOrigin;
  return !origin || origin === selfOrigin || allowedOrigins.length === 0 || allowedOrigins.includes(origin);
}

export function createPreflightRejector({
  allowedOrigins,
  record = recordError,
  warn = console.warn,
  maxOrigins = PREFLIGHT_LOG_MAX_ORIGINS,
} = {}) {
  const seen = new Set();
  let capLogged = false;

  function logOnce(origin, path) {
    const key = String(origin).slice(0, ORIGIN_MAX_LEN);
    if (seen.has(key)) return;
    if (seen.size >= maxOrigins) {
      if (capLogged) return;
      capLogged = true;
      const msg = `preflight origin log cap reached (${maxOrigins} origins); further new origins are rejected but not logged until restart`;
      warn(`[cors] ${msg}`);
      record(Object.assign(new Error(msg), { name: "CorsOriginLogCap" }), { location: "cors:preflight", status: 403 });
      return;
    }
    seen.add(key);
    /* بالإنجليزية وبلا علامات تنصيص عمداً: المنقّي (ops/error-log.js) يستبدل كل نصّ عربي بـ«[نص]»
       وكل ما بين علامتي تنصيص بـ«[…]»، فيضيع الأصل نفسه. */
    const msg = `preflight from disallowed origin ${key} (first path ${String(path).slice(0, 100)})`;
    warn(`[cors] ${msg}`);
    record(Object.assign(new Error(msg), { name: "CorsOriginRejected" }), { location: "cors:preflight", status: 403 });
  }

  // دالة لا مصفوفة: الوسيط يُسجَّل قبل express.json (فلا يسبقه جسم JSON معطوب بـ400)، والقائمة تُقرأ بعده في index.js.
  const origins = typeof allowedOrigins === "function" ? allowedOrigins : () => allowedOrigins;

  function preflightRejector(req, res, next) {
    if (req.method !== "OPTIONS") return next();
    if (isPublicSiteFrontPath(req.path)) return next();
    if (corsWouldAllow(req, origins())) return next();
    logOnce(req.headers.origin, req.path);
    res.setHeader("Vary", "Origin");
    return res.status(403).json({ error: "forbidden_origin" });
  }
  preflightRejector._seen = seen;
  return preflightRejector;
}

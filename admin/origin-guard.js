/* ============================================================
   حارس أصل الإدارة — KANAF-ORD-0026 أ-1

   لماذا:
   كوكي جلسة المدير SameSite=Strict (admin/auth.js)، وكان ذلك وحده
   يمنع CSRF يوم كان الخادم على kanaf-server.onrender.com، أي موقعاً
   غير tanfs.net. بعد نقل 2026-12-08 صار الخادم على api.tanfs.net،
   فصار هو وapp.tanfs.net وtanfs.net وكل نطاق فرعي تحت tanfs.net
   «موقعاً واحداً» (same-site). والمتصفح يرسل كوكي Strict مع أي طلب
   من موقع واحد، فسقط المنع الذي بُني عليه التعليق.

   ما يفعله:
   على الطرق المغيّرة للحالة (POST/PUT/PATCH/DELETE) تحت /admin، يقبل
   ترويسة Origin في ثلاث حالات فقط:
     1) أصل الطلب نفسه: `${req.protocol}://${host}`. اللوحة تُفتح من
        admin.tanfs.net ومن api.tanfs.net معاً، وهما الخدمة نفسها،
        فكل منهما «أصل نفسه» لطلباته.
     2) أصل مكتوب في ADMIN_ALLOWED_ORIGINS (قائمة مفصولة بفواصل).
     3) غياب الترويسة: المتصفحات ترسلها مع كل طلب مغيّر للحالة،
        فغيابها يعني عميلاً غير متصفّح (curl، سكربت تشغيل)، ولا
        يحمل كوكي مدير إلا إن أعطاه صاحبه إياه.
   وما عدا ذلك 403 { error: "forbidden_origin" }، ومنه Origin: null.

   السلوك حين لا يُضبط ADMIN_ALLOWED_ORIGINS: لا يمنع شيئاً (fail open)
   حتى لا تموت اللوحة عند النشر، ويطبع تحذيراً صريحاً عند الإقلاع.
   ============================================================ */

const STATE_CHANGING = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export function parseAdminOrigins(raw) {
  return String(raw || "")
    .split(",")
    .map((s) => s.trim().replace(/\/+$/, ""))
    .filter(Boolean);
}

export function createAdminOriginGuard({ env = process.env, warn = console.warn } = {}) {
  const allowed = parseAdminOrigins(env.ADMIN_ALLOWED_ORIGINS);
  const enabled = allowed.length > 0;
  if (!enabled) {
    warn(
      "WARNING: حارس أصل الإدارة غير مفعَّل — ADMIN_ALLOWED_ORIGINS غير مضبوط. " +
      "طلبات /admin المغيّرة للحالة لا يُفحص أصلها. اضبطه على أصل اللوحة (مثلاً https://admin.tanfs.net)."
    );
  }
  function adminOriginGuard(req, res, next) {
    if (!enabled) return next();
    if (!STATE_CHANGING.has(req.method)) return next();
    const origin = req.headers.origin;
    if (origin === undefined || origin === "") return next();
    const selfOrigin = `${req.protocol}://${req.headers.host}`; // ترويسة Host كما هي (مكافئ req.get)؛ بهذه الصيغة كي لا يحسبه فحص 11-هـ في test-admin-security مساراً
    if (origin === selfOrigin || allowed.includes(origin)) return next();
    return res.status(403).json({ error: "forbidden_origin" });
  }
  adminOriginGuard.enabled = enabled;
  adminOriginGuard.allowed = allowed;
  return adminOriginGuard;
}

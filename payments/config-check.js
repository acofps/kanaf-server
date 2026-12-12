/* ============================================================
   فحص إعداد الدفع — KANAF-ORD-0015 §2.2

   زرّ الاشتراك كان «يحمّل ثم يتوقّف» والسبب لا يُرى: المسار يبتلع عطبه.
   ثلاثة أسباب ممكنة من الكود نفسه، اثنان منها إعداد على Render:
     • PAYMENT_SECRET_KEY غائب → لا يُنادى المزوّد أصلاً.
     • SERVER_BASE_URL غائب أو ليس https عاماً → رابط الإشعار (callback) يشير إلى
       localhost: يدفع العضو ولا يصل الحدث، فلا يُفعَّل اشتراكه — دفعٌ بلا دخول.
     • APP_BASE_URL غائب أو localhost → صفحة العودة بعد الدفع تُفتح على جهاز العضو نفسه.
   في الإنتاج تمنع هذه الثلاثة إنشاء صفحة الدفع، ويُسجَّل اسم المتغيّر (لا قيمته) في
   «أخطاء النظام». والمفتاح التجريبي (sk_test_) في الإنتاج تحذير لا منع: الصفحة تعمل
   ببطاقات الاختبار وحدها.
   لا قيمة تُطبع ولا تُعاد: أسماء المتغيّرات وأسباب عربية فقط.
   ============================================================ */

function badPublicUrl(v) {
  if (!v) return "غائب";
  let u; try { u = new URL(v); } catch { return "ليس رابطاً صالحاً"; }
  if (u.protocol !== "https:") return "ليس https";
  if (/^(localhost|127\.|0\.0\.0\.0|\[::1\])/.test(u.hostname)) return "يشير إلى جهاز محلي";
  return null;
}

/** { blocking: [{ name, why }], warnings: [{ name, why }] } — في غير الإنتاج لا شيء يمنع (التطوير المحلي). */
export function paymentConfigProblems(env = process.env) {
  const blocking = [], warnings = [];
  const production = env.NODE_ENV === "production";
  if (!env.PAYMENT_SECRET_KEY) blocking.push({ name: "PAYMENT_SECRET_KEY", why: "غائب — لا يمكن مناداة مزوّد الدفع" });
  else if (production && /^sk_test_/.test(env.PAYMENT_SECRET_KEY)) warnings.push({ name: "PAYMENT_SECRET_KEY", why: "مفتاح تجريبي (sk_test_) — صفحة الدفع تقبل بطاقات الاختبار وحدها" });
  if (production) {
    const s = badPublicUrl(env.SERVER_BASE_URL);
    if (s) blocking.push({ name: "SERVER_BASE_URL", why: `${s} — إشعار الدفع لن يصل الخادم فلا يُفعَّل الاشتراك بعد الدفع` });
    const a = badPublicUrl(env.APP_BASE_URL);
    if (a) blocking.push({ name: "APP_BASE_URL", why: `${a} — صفحة العودة بعد الدفع لن تُفتح` });
  }
  return { blocking, warnings };
}

/* KANAF-ORD-0038 §1 — الدفع بالنموذج المضمَّن يحتاج المفتاح العلني (pk_) في المتصفح، يُسلَّم إليه في ردّ
   create-invoice. بلا مفتاح، أو بمفتاح لا يشبه pk_، أو بوضع يخالف المفتاح السري (pk_test_ مع sk_live_ أو
   العكس — الدفعة تُنشأ في حساب والخصم والإشعار في آخر) ← يُمنع النموذج قبل إنشاء أي فاتورة.
   الأسماء وحدها تُسجَّل، لا القيم. */
export function embeddedConfigProblems(env = process.env) {
  const blocking = [];
  const pk = env.PAYMENT_PUBLISHABLE_KEY || "";
  const sk = env.PAYMENT_SECRET_KEY || "";
  if (!pk) blocking.push({ name: "PAYMENT_PUBLISHABLE_KEY", why: "غائب — نموذج الدفع لا يُنشئ دفعة بلا المفتاح العلني" });
  else if (!/^pk_(test|live)_[A-Za-z0-9]+$/.test(pk)) blocking.push({ name: "PAYMENT_PUBLISHABLE_KEY", why: "لا يبدأ بـpk_test_ أو pk_live_ — ليس مفتاحاً علنياً" });
  else {
    const pkMode = pk.startsWith("pk_live_") ? "live" : "test";
    const skMode = /^sk_live_/.test(sk) ? "live" : /^sk_test_/.test(sk) ? "test" : null;
    if (skMode && skMode !== pkMode) blocking.push({ name: "PAYMENT_PUBLISHABLE_KEY", why: `وضعه (${pkMode}) يخالف وضع PAYMENT_SECRET_KEY (${skMode})` });
  }
  return { blocking };
}

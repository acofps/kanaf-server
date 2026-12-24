/* ============================================================
   تصنيف الزيارة — KANAF-ORD-0061. دوالّ خالصة بلا قاعدة ولا شبكة.
   ما لا يُعرف يُقال إنه غير معروف؛ لا تخمين.
   ============================================================ */

/** أقسام عامة لا شاشات: لا يُسجَّل أن زائراً في خطة أمان أو استبيان بعينه، بل «الأدوات» أو «حسابي». */
export const PAGES = ["home", "path", "tools", "chat", "account", "plans", "auth", "privacy", "terms"];

export const isBot = (ua) => !ua || /bot\b|crawl|spider|slurp|headless|lighthouse|preview|facebookexternalhit|monitor|curl|wget|python|axios|node-fetch|undici/i.test(ua);

/** touch = navigator.maxTouchPoints: الآيباد يعرّف نفسه «ماك»، واللمس وحده يفرّقهما. */
export function deviceOf(ua, touch = 0) {
  if (/iPhone|iPod/.test(ua)) return { device: "phone", os: "ios" };
  if (/iPad/.test(ua) || (/Macintosh/.test(ua) && touch > 1)) return { device: "tablet", os: "ios" };
  if (/Android|HarmonyOS/.test(ua)) return { device: /Mobile/.test(ua) ? "phone" : "tablet", os: "android" };
  if (/Windows/.test(ua)) return { device: "desktop", os: "windows" };
  if (/Macintosh|Mac OS X/.test(ua)) return { device: "desktop", os: "mac" };
  if (/Linux|X11|CrOS/.test(ua)) return { device: "desktop", os: "linux" };
  return { device: "other", os: "other" };
}

const TZ = {
  "Asia/Riyadh": "SA", "Asia/Dubai": "AE", "Asia/Kuwait": "KW", "Asia/Bahrain": "BH", "Asia/Qatar": "QA", "Asia/Muscat": "OM", "Asia/Aden": "YE",
  "Africa/Cairo": "EG", "Asia/Amman": "JO", "Asia/Baghdad": "IQ", "Asia/Beirut": "LB", "Asia/Damascus": "SY", "Asia/Hebron": "PS", "Asia/Gaza": "PS",
  "Africa/Khartoum": "SD", "Africa/Tripoli": "LY", "Africa/Tunis": "TN", "Africa/Algiers": "DZ", "Africa/Casablanca": "MA", "Europe/Istanbul": "TR",
  "Europe/London": "GB", "Europe/Paris": "FR", "Europe/Berlin": "DE",
};
/** الدولة من شبكة التوصيل (رمز فقط)، وإلا من المنطقة الزمنية للجهاز. "XX" = خارج السعودية بلا تحديد، "??" = غير معروفة. */
export function countryOf(header, tz) {
  const h = String(header || "").toUpperCase();
  if (/^[A-Z]{2}$/.test(h) && h !== "XX") return h;
  if (TZ[tz]) return TZ[tz];
  return /^[A-Za-z]+\/[A-Za-z_/+-]+$/.test(tz || "") && !/^Etc\//.test(tz) ? "XX" : "??";
}

/* المصدر: وسم الرابط (utm_source)، ثم معرّف نقرة الإعلان، ثم متصفّح التطبيق الداخلي، ثم الصفحة المحيلة. */
const ALIAS = {
  whatsapp: "whatsapp", wa: "whatsapp", snapchat: "snapchat", snap: "snapchat", x: "x", twitter: "x", instagram: "instagram", ig: "instagram",
  facebook: "facebook", fb: "facebook", tiktok: "tiktok", youtube: "youtube", telegram: "telegram", linkedin: "linkedin", email: "email", mail: "email",
  newsletter: "email", google: "google", sms: "sms", qr: "qr", chatgpt: "ai", "chatgpt.com": "ai",
};
const CLICK = { gclid: "google_ads", gbraid: "google_ads", wbraid: "google_ads", sccid: "snapchat", twclid: "x", fbclid: "facebook", igshid: "instagram", ttclid: "tiktok" };
const IN_APP = [[/Snapchat/i, "snapchat"], [/Instagram/i, "instagram"], [/FBAN|FBAV|FB_IAB/, "facebook"], [/Twitter/i, "x"], [/TikTok|musical_ly|BytedanceWebview/i, "tiktok"], [/LinkedInApp/i, "linkedin"]];
const HOSTS = [
  [/^mail\.|(^|\.)outlook\.|^com\.google\.android\.gm$/, "email"],
  [/(^|\.)(gemini\.google|chatgpt|openai|perplexity|claude|copilot\.microsoft)\.(com|ai)$/, "ai"],
  [/(^|\.)google\.[a-z.]+$|^com\.google\.android\.googlequicksearchbox$/, "google"], [/(^|\.)bing\.com$/, "bing"],
  [/(^|\.)(duckduckgo\.com|yahoo\.com|yandex\.[a-z.]+|ecosia\.org|baidu\.com|search\.brave\.com)$/, "search"],
  [/(^|\.)snapchat\.com$|^com\.snapchat\.android$/, "snapchat"], [/^t\.co$|(^|\.)(x|twitter)\.com$|^com\.twitter\.android$/, "x"],
  [/(^|\.)(whatsapp\.com|wa\.me)$|^com\.whatsapp(\.w4b)?$/, "whatsapp"], [/(^|\.)instagram\.com$|^com\.instagram\.android$/, "instagram"],
  [/(^|\.)(facebook\.com|fb\.me|messenger\.com)$/, "facebook"], [/(^|\.)tiktok\.com$/, "tiktok"], [/(^|\.)(youtube\.com|youtu\.be)$/, "youtube"],
  [/(^|\.)(telegram\.org|t\.me)$|^org\.telegram\.messenger$/, "telegram"], [/(^|\.)(linkedin\.com|lnkd\.in)$/, "linkedin"], [/(^|\.)acofps\.com$/, "academy"],
];
/* موقعنا، وصفحات الدفع والدخول التي يعود منها الزائر: ليست جهة قدوم. */
const INTERNAL = /(^|\.)(tanfs\.net|kanaf\.me|moyasar\.com|onrender\.com|localhost)$|^127\.0\.0\.1$|^accounts\.google\.com$|^appleid\.apple\.com$/;

export function sourceOf({ utm, click, referrer, ua = "" }) {
  const u = String(utm || "").toLowerCase().trim();
  if (ALIAS[u]) return ALIAS[u];
  if (/^[a-z0-9][a-z0-9._-]{0,39}$/.test(u)) return `utm:${u}`;
  const c = CLICK[String(click || "").toLowerCase()];
  if (c) return c;
  for (const [re, k] of IN_APP) if (re.test(ua)) return k;
  const h = String(referrer || "").toLowerCase().replace(/^www\./, "");
  if (!h || INTERNAL.test(h) || !/^[a-z0-9.-]{3,80}$/.test(h) || !h.includes(".")) return "direct";
  for (const [re, k] of HOSTS) if (re.test(h)) return k;
  return `site:${h}`;
}

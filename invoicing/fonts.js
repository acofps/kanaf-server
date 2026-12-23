import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { createRequire } from "module";

/* خط وثائق الفوترة (IBM Plex Sans Arabic، خط التطبيق) مضمَّناً في الصفحة: لا تعتمد الطباعة على شبكة. */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

/** ملفات الخط تأتي من الحزمة، فلا نحمل نسخاً ثنائية داخل المستودع. */
function fontsourceDir() {
  return path.join(
    path.dirname(require.resolve("@fontsource/ibm-plex-sans-arabic/package.json")),
    "files"
  );
}

/** نسخة احتياطية موجودة أصلاً في المستودع — تُستخدم إن غابت الحزمة. */
const LEGACY_TTF = path.join(__dirname, "fonts", "IBMPlexSansArabic-Regular.ttf");

/**
 * أربع نسخ من الخط: عربي ولاتيني، عادي وعريض.
 *
 * لماذا نسخة عريضة حقيقية بدل ترك المتصفّح «يغلّظ» العادي؟ لأن
 * التغليظ الاصطناعي يجعل Chromium يضمّن نسخة خط مستقلة لكل مقاس
 * عريض في الصفحة. القياس الفعلي: الفاتورة نفسها خرجت 407KB بأربع
 * عشرة نسخة خط مضمّنة، ونزلت إلى أقل من الربع بخط عريض حقيقي.
 * الفواتير تُخزَّن في قاعدة البيانات إلى الأبد، فحجم الملف قرار
 * تشغيلي لا تجميلي.
 *
 * والتقسيم عربي/لاتيني بـunicode-range يجعل المتصفّح لا يحمّل
 * الجزء اللاتيني إن لم يُستخدم.
 */
const FONT_FILES = [
  { file: "ibm-plex-sans-arabic-arabic-400-normal.woff2", weight: 400, range: "U+0600-06FF,U+0750-077F,U+0870-088E,U+0890-0891,U+0898-08E1,U+08E3-08FF,U+200C-200E,U+2010-2011,U+204F,U+2E41,U+FB50-FDFF,U+FE70-FE74,U+FE76-FEFC" },
  { file: "ibm-plex-sans-arabic-arabic-700-normal.woff2", weight: 700, range: "U+0600-06FF,U+0750-077F,U+0870-088E,U+0890-0891,U+0898-08E1,U+08E3-08FF,U+200C-200E,U+2010-2011,U+204F,U+2E41,U+FB50-FDFF,U+FE70-FE74,U+FE76-FEFC" },
  { file: "ibm-plex-sans-arabic-latin-400-normal.woff2", weight: 400, range: "U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD" },
  { file: "ibm-plex-sans-arabic-latin-700-normal.woff2", weight: 700, range: "U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD" },
];

let fontFacesCache = null;
export function fontFaces() {
  if (fontFacesCache !== null) return fontFacesCache;
  try {
    const dir = fontsourceDir();
    fontFacesCache = FONT_FILES.map(({ file, weight, range }) => {
      const b64 = fs.readFileSync(path.join(dir, file)).toString("base64");
      return `@font-face{font-family:"Kanaf";font-style:normal;font-weight:${weight};` +
             `src:url(data:font/woff2;base64,${b64}) format("woff2");unicode-range:${range}}`;
    }).join("\n");
  } catch (err) {
    // الحزمة غائبة (تثبيت ناقص). الفاتورة أهم من وزنها: نرجع إلى
    // النسخة المرفقة في المستودع، فيخرج المستند صحيح العربية —
    // أثقل قليلاً وبعريض اصطناعي — بدل ألا يخرج أصلاً.
    console.error(
      "[invoicing/fonts] تعذّر تحميل @fontsource/ibm-plex-sans-arabic — " +
      "استُخدم الخط المرفق في المستودع. شغّل npm install:", err.message
    );
    const b64 = fs.readFileSync(LEGACY_TTF).toString("base64");
    fontFacesCache = `@font-face{font-family:"Kanaf";font-weight:400;` +
      `src:url(data:font/ttf;base64,${b64}) format("truetype")}`;
  }
  return fontFacesCache;
}

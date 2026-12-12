import { requireDedicatedDatabase } from "./test-support/guard.mjs"; // يجب أن يبقى أول استيراد
/**
 * KANAF-ORD-0040 — مفتاح محدِّد /api/me و/api/content (600 طلب / 15 دقيقة).
 *
 * كان المفتاح `t:` + أول 20 حرفاً من الرمز. وأول 20 حرفاً من كل JWT بخوارزمية HS256 هي ترويسته
 * الثابتة (eyJhbGciOiJIUzI1NiIs)، فكل المستخدمين الموثَّقين كانوا في سلة واحدة، ويملؤها مجهول
 * برمز مزوَّر على /api/content/catalog (مسار عام) فيُرفض الجميع بـ429.
 *
 * يقيس هنا على الخادم الكامل (index.js) وقاعدة معزولة:
 *   ل0  أول 20 حرفاً من رمزي مستخدمَين مختلفين متطابقة (سبب الخلل، قياس لا افتراض).
 *   ل1  مجهول يرسل 600 طلب برمز مزوَّر ← يُرفض هو (429) — المحدِّد لم يُعطَّل.
 *   ل2  بعده: المستخدم أ (من العنوان نفسه) يقرأ بياناته (200) لا 429.
 *   ل3  المستخدم أ يستنفد حدّه هو (600) ← 429 له.
 *   ل4  والمستخدم ب في اللحظة نفسها يقرأ بياناته (200).
 *   ل5  رمز صالح التوقيع منتهي الصلاحية لا يفتح سلة جديدة لكل رمز: يُعدّ على عنوانه.
 */
requireDedicatedDatabase(import.meta.url);
import jwt from "jsonwebtoken";

process.env.PORT = "4667";
process.env.SKIP_PDF_BOOT_CHECK = "1";
process.env.ALLOWED_ORIGINS = "http://127.0.0.1:5173";
const out = console.log.bind(console);
const logs = [];
for (const k of ["log", "error", "warn"]) console[k] = (...a) => logs.push(a.map(String).join(" "));
await import("./index.js");
const { query, pool } = await import("./db/pool.js");
const { issueAccessToken } = await import("./auth/tokens.js");
await new Promise((r) => setTimeout(r, 300));
const B = "http://127.0.0.1:4667";

const R = []; const ok = (l, c, x = "") => { R.push([l, !!c]); out(`${c ? "PASS" : "FAIL"}  ${l}${x && !c ? "  (" + x + ")" : ""}`); };
const get = async (path, token, xff) => {
  const h = {};
  if (token) h.Authorization = `Bearer ${token}`;
  if (xff) h["X-Forwarded-For"] = xff;
  const r = await fetch(B + path, { headers: h });
  await r.arrayBuffer();
  return r.status;
};
const flood = async (path, token, n) => {
  const s = [];
  for (let i = 0; i < n; i += 50) s.push(...(await Promise.all(Array.from({ length: Math.min(50, n - i) }, () => get(path, token)))));
  return s;
};
const mkUser = async (tag) => {
  const { rows: [u] } = await query(
    `INSERT INTO users (name,email,password_hash,email_verified_at,confirmed_adult) VALUES ($1,$2,'x',now(),true) RETURNING id`,
    [`عضو ${tag}`, `o40-lim-${tag}@example.com`]);
  return { id: u.id, token: issueAccessToken({ id: u.id }) };
};

let code = 1;
try {
  const A = await mkUser("a"); const Bu = await mkUser("b");
  ok("ل0 أول 20 حرفاً من رمزي مستخدمَين مختلفين متطابقة (لذلك لا تصلح مفتاحاً)", A.token.slice(0, 20) === Bu.token.slice(0, 20));

  const forged = A.token.slice(0, 20) + "AAAA.BBBB.CCCC";
  const s1 = await flood("/api/content/catalog", forged, 600);
  const after = await get("/api/content/catalog", forged);
  ok("ل1 مجهول برمز مزوَّر يُحدّ هو بعد 600 طلب (429)", after === 429, `${s1.filter((x) => x === 429).length} / last=${after}`);

  const aRead = await get("/api/me/logs", A.token);
  ok("ل2 بعد إغراق المجهول: المستخدم أ يقرأ بياناته (200)", aRead === 200, String(aRead));

  const s3 = await flood("/api/me/logs", A.token, 600);
  const aOver = await get("/api/me/logs", A.token);
  ok("ل3 المستخدم أ يستنفد حدّه هو ← 429", aOver === 429, `${s3.filter((x) => x === 200).length} ok / last=${aOver}`);

  const bRead = await get("/api/me/logs", Bu.token);
  ok("ل4 المستخدم ب في اللحظة نفسها يقرأ بياناته (200)", bRead === 200, String(bRead));

  /* ل5: رموز منتهية بتوقيع صحيح ومعرّفات عشوائية — لو صار المفتاح sub غير الموثَّق لفتح كل رمز سلة جديدة.
     العنوان 127.0.0.1 استُنفد في ل1، فيجب أن تُرفض بـ429 لا أن تمرّ إلى المسار (الذي يعيد 401). */
  const expired = jwt.sign({ sub: "00000000-0000-4000-8000-000000000001", type: "access", aud: "kanaf-consumer", exp: Math.floor(Date.now() / 1000) - 60 }, process.env.USER_JWT_SECRET);
  const e = await get("/api/me/logs", expired);
  ok("ل5 رمز منتهي الصلاحية يُعدّ على عنوانه المستنفد (429) لا سلة جديدة", e === 429, String(e));

  code = R.every(([, c]) => c) ? 0 : 1;
} catch (err) {
  out("ERROR", err?.stack || err);
} finally {
  out(`\n${R.filter(([, c]) => c).length}/${R.length} passed`);
  await pool.end().catch(() => {});
  process.exit(code);
}

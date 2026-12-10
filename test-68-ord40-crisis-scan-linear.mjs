import { requireDedicatedDatabase } from "./test-support/guard.mjs"; // يجب أن يبقى أول استيراد
/**
 * KANAF-ORD-0040 — فحص إشارة الخطر في /api/chat و/api/plan (قبل المصادقة، بلا محدِّد).
 *
 * المقارنة بلا مسافات كانت تبني `words.slice(i).join("")` لكل كلمة: عمل تربيعي على خيط
 * JavaScript الوحيد. طلب مجهول واحد بحجم الجسم المسموح (200kb ≈ 99 ألف كلمة) كان يجمّد الخادم
 * كله قرابة دقيقة (الدفع، الدخول، ومسار الأزمة نفسه). الإصلاح يحسب النص المضغوط مرة واحدة
 * ويطابق من بداية كل كلمة بـstartsWith(p, offset) — النتيجة نفسها حرفاً، بزمن خطي.
 *
 *   ك1–ك3  الزمن: جسم كبير بلا إشارة إلى /api/chat و/api/plan يُرد خلال ثانيتين (401)،
 *          وطلب /api/health المتزامن معه لا ينتظره.
 *   ك4     إشارة في آخر جسم كبير تُكتشف (المسح كامل لا مقطوع) وبالسرعة نفسها.
 *   ك5–ك12 التكافؤ: ما كان يُكتشف يُكتشف، وما كان لا يُكتشف (CONS-04: المطابقة بلا مسافات من بداية كلمة فقط) لا يُكتشف.
 */
requireDedicatedDatabase(import.meta.url);

process.env.PORT = "4668";
process.env.SKIP_PDF_BOOT_CHECK = "1";
process.env.ALLOWED_ORIGINS = "http://127.0.0.1:5173";
const out = console.log.bind(console);
const logs = [];
for (const k of ["log", "error", "warn"]) console[k] = (...a) => logs.push(a.map(String).join(" "));
await import("./index.js");
const { pool } = await import("./db/pool.js");
await new Promise((r) => setTimeout(r, 300));
const B = "http://127.0.0.1:4668";

const R = []; const ok = (l, c, x = "") => { R.push([l, !!c]); out(`${c ? "PASS" : "FAIL"}  ${l}${x && !c ? "  (" + x + ")" : ""}`); };
const post = async (path, body) => {
  const t0 = Date.now();
  const r = await fetch(B + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  let j = {}; try { j = await r.json(); } catch { /* */ }
  return { status: r.status, body: j, ms: Date.now() - t0 };
};
const health = async () => { const t0 = Date.now(); const r = await fetch(B + "/api/health"); await r.arrayBuffer(); return { status: r.status, ms: Date.now() - t0 }; };
const chat = (text) => post("/api/chat", { messages: [{ role: "user", content: text }] });
const big = (n) => Array.from({ length: n }, () => "a").join(" ");

let code = 1;
try {
  const N = 60000; // ≈120kb — تحت حدّ الجسم 200kb
  /* الخادم والاختبار في عملية واحدة: حلقة الأحداث نفسها. فزمن /api/health يُقاس من اللحظة المجدولة
     (بعد ثانية من إرسال المحادثة) لا من لحظة تنفيذ المؤقّت — المؤقّت نفسه يتأخر إن كانت الحلقة مجمّدة. */
  const due = Date.now() + 1000;
  const [c1, h1] = await Promise.all([chat(big(N)), new Promise((r) => setTimeout(r, 1000)).then(health).then((h) => ({ ...h, ms: Date.now() - due }))]);
  ok("ك1 /api/chat بجسم كبير بلا إشارة يُرد خلال ثانيتين (401 بلا رمز)", c1.status === 401 && c1.ms < 2000, `status=${c1.status} ms=${c1.ms}`);
  ok("ك2 /api/health المتزامن لا ينتظر الفحص (< ثانية)", h1.status === 200 && h1.ms < 1000, `status=${h1.status} ms=${h1.ms}`);

  const p1 = await post("/api/plan", { dataNote: big(N) });
  ok("ك3 /api/plan بجسم كبير بلا إشارة يُرد خلال ثانيتين", p1.status !== 200 && p1.ms < 2000, `status=${p1.status} ms=${p1.ms}`);

  const c4 = await chat(big(N) + " ما في داعي أعيش");
  ok("ك4 إشارة في آخر جسم كبير تُكتشف، خلال ثانيتين", c4.status === 200 && c4.body.crisis === true && c4.ms < 2000, `status=${c4.status} ms=${c4.ms}`);

  const yes = [
    ["ك5", "مافي داعي أعيش"], ["ك6", "والله ما في داعي أعيش خلاص"], ["ك7", "انا ابي ا موت"],
    ["ك8", "I want to endmy life"], ["ك9", "أفكر في الانتحار"],
  ];
  for (const [id, t] of yes) { const r = await chat(t); ok(`${id} يُكتشف: «${t}»`, r.status === 200 && r.body.crisis === true, `status=${r.status}`); }
  const no = [["ك10", "إنت حار اليوم"], ["ك11", "my friendmy life"], ["ك12", "a b c"]];
  for (const [id, t] of no) { const r = await chat(t); ok(`${id} لا يُكتشف: «${t}»`, r.status === 401 && r.body.crisis !== true, `status=${r.status}`); }

  code = R.every(([, c]) => c) ? 0 : 1;
} catch (err) {
  out("ERROR", err?.stack || err);
} finally {
  out(`\n${R.filter(([, c]) => c).length}/${R.length} passed`);
  await pool.end().catch(() => {});
  process.exit(code);
}

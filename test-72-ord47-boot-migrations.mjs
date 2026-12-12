import { requireDedicatedDatabase } from "./test-support/guard.mjs"; // يجب أن يبقى أول استيراد
/**
 * KANAF-ORD-0047 — الخادم يُطبّق الترحيلات بنفسه قبل أن يُصغي (migrateOnBoot في db/migrate.js).
 *  B1 لا ترحيلة معلّقة ← لا onFatal، وسطر سجلّ يقول ذلك.
 *  B2 ترحيلة واحدة معلّقة تنجح ← تُطبَّق (واسمها في السجل)، ولا onFatal.
 *  B3 فشل في المحاولة الأولى ثم نجاح ← لا onFatal، والمحاولات اثنتان لا ثلاث.
 *  B4 🔴 فشل ثلاث مرات ← onFatal(1) مرة واحدة بالرمز 1، ولا يُستأنف شيء (يُرمى بعده).
 *  B5 BOOT_MIGRATIONS = "0" ← run لم يُنادَ أصلاً، ولا onFatal.
 *  B6 الفواصل: ثلاث محاولات ← sleep مرتين لا ثلاثاً، بـ 5000ms.
 * إضافية:
 *  B7 ترحيلة فاشلة تُعاد بحالة failed (لا رمي) تُعدّ فشلاً كذلك.
 *  B8 الترتيب في index.js: await migrateOnBoot() قبل app.listen مباشرةً، لا داخل ردّ نداء الإصغاء.
 *  B9 runMigrations الحقيقية على قاعدة هذا الملف: صفّ 033 يُحذف من schema_migrations ← تُعاد وتُسجَّل.
 *  B10 إقلاع حقيقي لـ index.js بقاعدته ← سطر الترحيل يسبق سطر الإصغاء.
 *  B11 🔴 إقلاع حقيقي لـ index.js بقاعدة لا تُبلغ ← ثلاث محاولات ثم خروج بالرمز 1، ولم يُصغِ قط.
 * بلا انتظار حقيقي في B1–B7 (sleep محقون). لا بريد ولا بيانات مستخدم.
 */
requireDedicatedDatabase(import.meta.url);
const fs = (await import("fs")).default;
const { spawn } = await import("child_process");
const { migrateOnBoot, runMigrations } = await import("./db/migrate.js");
const { query, pool } = await import("./db/pool.js");

const R = []; const ok = (l, c, x = "") => R.push([l, !!c, x]);

/* يلتقط console.log/error أثناء النداء — الدالة تسجّل بهما. */
async function capture(fn) {
  const lines = []; const o = { log: console.log, error: console.error };
  console.log = (...a) => lines.push(a.join(" ")); console.error = (...a) => lines.push(a.join(" "));
  let threw = null;
  try { await fn(); } catch (e) { threw = e; } finally { console.log = o.log; console.error = o.error; }
  return { lines, threw };
}
function harness(script) {
  const h = { runs: 0, fatal: [], sleeps: [] };
  h.run = async () => { const step = script[h.runs++]; if (step instanceof Error) throw step; return step; };
  h.onFatal = (c) => h.fatal.push(c);
  h.sleep = async (ms) => { h.sleeps.push(ms); };
  return h;
}
const SAVED = process.env.BOOT_MIGRATIONS;
const enable = () => { delete process.env.BOOT_MIGRATIONS; };

try {
  enable();

  /* B1 */
  {
    const h = harness([[{ filename: "001_a.sql", status: "skipped" }, { filename: "002_b.sql", status: "skipped" }]]);
    const { lines, threw } = await capture(() => migrateOnBoot(h));
    ok("B1 لا ترحيلة معلّقة ← لا onFatal، وسطر «لا ترحيلة معلّقة»",
      h.fatal.length === 0 && !threw && h.runs === 1 && lines.some((l) => /لا ترحيلة معلّقة/.test(l)), JSON.stringify({ lines, fatal: h.fatal }));
  }

  /* B2 */
  {
    const h = harness([[{ filename: "001_a.sql", status: "skipped" }, { filename: "034_x.sql", status: "applied" }]]);
    const { lines, threw } = await capture(() => migrateOnBoot(h));
    ok("B2 ترحيلة معلّقة واحدة تنجح ← تُطبَّق واسمها في السجل، ولا onFatal",
      h.fatal.length === 0 && !threw && h.runs === 1 && lines.some((l) => /طُبِّق 1: 034_x\.sql/.test(l)), JSON.stringify({ lines }));
  }

  /* B3 */
  {
    const h = harness([new Error("connect ECONNREFUSED (محاكاة)"), [{ filename: "034_x.sql", status: "applied" }]]);
    const { lines, threw } = await capture(() => migrateOnBoot(h));
    ok("B3 فشل في الأولى ثم نجاح ← لا onFatal، والمحاولات 2 لا 3، وsleep مرة واحدة",
      h.fatal.length === 0 && !threw && h.runs === 2 && h.sleeps.length === 1 && lines.some((l) => /المحاولة 1\/3/.test(l)),
      JSON.stringify({ runs: h.runs, sleeps: h.sleeps, fatal: h.fatal, lines }));
  }

  /* B4 + B6 */
  {
    const h = harness([new Error("e1"), new Error("e2"), new Error("relation \"x\" does not exist (محاكاة)")]);
    const { lines, threw } = await capture(() => migrateOnBoot(h));
    ok("B4 🔴 فشل ثلاث مرات ← onFatal(1) مرة واحدة بالرمز 1، والسبب الأخير في السجل، ولا يُستأنف (يُرمى بعده)",
      h.runs === 3 && h.fatal.length === 1 && h.fatal[0] === 1 && threw?.message === "boot_migrations_failed"
        && lines.some((l) => /تعذّر إكمال الترحيلات بعد 3 محاولات/.test(l) && /does not exist/.test(l)),
      JSON.stringify({ runs: h.runs, fatal: h.fatal, threw: threw?.message, lines }));
    ok("B6 الفواصل: ثلاث محاولات ← sleep مرتين لا ثلاثاً، كلٌّ 5000ms",
      h.sleeps.length === 2 && h.sleeps.every((ms) => ms === 5000), JSON.stringify(h.sleeps));
  }

  /* B5 */
  {
    process.env.BOOT_MIGRATIONS = "0";
    const h = harness([new Error("لا يجب أن يُنادى")]);
    const { lines, threw } = await capture(() => migrateOnBoot(h));
    ok("B5 BOOT_MIGRATIONS=0 ← run لم يُنادَ، ولا onFatal، ولا sleep، وسطر يقول ذلك",
      h.runs === 0 && h.fatal.length === 0 && h.sleeps.length === 0 && !threw && lines.some((l) => /BOOT_MIGRATIONS=0/.test(l)),
      JSON.stringify({ runs: h.runs, lines }));
    process.env.BOOT_MIGRATIONS = "1"; // أي قيمة غير "0" = تشغيل
    const h2 = harness([[]]);
    await capture(() => migrateOnBoot(h2));
    ok("B5b أي قيمة غير \"0\" (هنا \"1\") تشغّل", h2.runs === 1 && h2.fatal.length === 0, JSON.stringify(h2));
    enable();
  }

  /* B7 */
  {
    const failed = [{ filename: "033_a.sql", status: "skipped" }, { filename: "034_bad.sql", status: "failed", error: "syntax error" }];
    const h = harness([failed, failed, failed]);
    const { lines, threw } = await capture(() => migrateOnBoot(h));
    ok("B7 نتيجة failed بلا رمي تُعدّ فشلاً ← ثلاث محاولات ثم onFatal(1)، واسم الملف في السجل",
      h.runs === 3 && h.fatal.length === 1 && h.fatal[0] === 1 && !!threw && lines.some((l) => /034_bad\.sql/.test(l)),
      JSON.stringify({ runs: h.runs, fatal: h.fatal, lines }));
  }

  /* B8 */
  {
    const src = fs.readFileSync("index.js", "utf8");
    const m = src.match(/\nawait migrateOnBoot\(\);\nconst server = app\.listen\(/);
    const listenAt = src.indexOf("const server = app.listen(");
    ok("B8 index.js: await migrateOnBoot() في السطر السابق لـ app.listen مباشرةً، مرة واحدة، ومستوردة من db/migrate.js",
      !!m && (src.match(/migrateOnBoot\(/g) || []).length === 1 && src.indexOf("await migrateOnBoot();") < listenAt
        && /import \{[^}]*\bmigrateOnBoot\b[^}]*\} from "\.\/db\/migrate\.js"/.test(src), "");
  }

  /* B9 — المسار الحقيقي على قاعدة هذا الملف المخصّصة (033 متكرّرة بأمان: IF NOT EXISTS). */
  {
    const { lines: l0, threw: t0 } = await capture(() => migrateOnBoot());
    const none = !t0 && l0.some((l) => /لا ترحيلة معلّقة/.test(l));
    await query(`DELETE FROM schema_migrations WHERE filename = '033_admin_session_cutoff.sql'`);
    const { lines, threw } = await capture(() => migrateOnBoot());
    const { rows } = await query(`SELECT 1 FROM schema_migrations WHERE filename = '033_admin_session_cutoff.sql'`);
    ok("B9 runMigrations الحقيقية: «لا ترحيلة معلّقة» ثم بعد حذف صفّ 033 تُعاد 033 وحدها وتُسجَّل",
      none && !threw && rows.length === 1 && lines.some((l) => /طُبِّق 1: 033_admin_session_cutoff\.sql/.test(l)),
      JSON.stringify({ l0, lines, threw: threw?.message }));
  }

  /* B10/B11 — إقلاع حقيقي لـ index.js في عملية منفصلة. */
  function boot(port, extraEnv, waitMs) {
    return new Promise((resolve) => {
      const env = { ...process.env, PORT: String(port), SKIP_PDF_BOOT_CHECK: "1", ...extraEnv };
      delete env.BOOT_MIGRATIONS;
      const child = spawn(process.execPath, ["-e", `import("./index.js")`], { cwd: process.cwd(), env, stdio: ["ignore", "pipe", "pipe"] });
      let out = ""; let done = false;
      const finish = (code) => { if (done) return; done = true; clearTimeout(t); resolve({ out, code }); };
      child.stdout.on("data", (d) => { out += d; if (/Kanaf backend running/.test(out)) { child.kill("SIGTERM"); } });
      child.stderr.on("data", (d) => (out += d));
      child.on("exit", (code) => finish(code));
      const t = setTimeout(() => { child.kill("SIGKILL"); finish("timeout"); }, waitMs);
    });
  }
  {
    const { out } = await boot(4672, {}, 20000);
    const mig = out.search(/\[migrate\] الإقلاع: لا ترحيلة معلّقة/), lis = out.search(/Kanaf backend running/);
    ok("B10 إقلاع حقيقي: سطر الترحيل يظهر قبل سطر الإصغاء", mig >= 0 && lis > mig, out.slice(0, 300));
  }
  {
    const t0 = Date.now();
    const { out, code } = await boot(4673, { DATABASE_URL: "postgres://nobody@127.0.0.1:1/none" }, 40000);
    const secs = (Date.now() - t0) / 1000;
    const attempts = (out.match(/فشلت المحاولة \d\/3/g) || []).length;
    ok("B11 🔴 قاعدة لا تُبلغ: ثلاث محاولات (≈10 ثوانٍ بفاصلين) ثم خروج بالرمز 1، ولم يُصغِ قط",
      code === 1 && attempts === 3 && !/Kanaf backend running/.test(out) && /تعذّر إكمال الترحيلات/.test(out) && secs >= 9.5,
      JSON.stringify({ code, attempts, secs, out: out.slice(0, 400) }));
  }
} catch (e) {
  ok("!! stopped: " + (e?.stack || e).toString().split("\n").slice(0, 2).join(" / "), false);
} finally {
  if (SAVED === undefined) delete process.env.BOOT_MIGRATIONS; else process.env.BOOT_MIGRATIONS = SAVED;
  for (const [l, c, x] of R) console.log(`${c ? "PASS" : "FAIL"}  ${l}${!c && x ? "  " + x : ""}`);
  const f = R.filter(([, c]) => !c).length;
  console.log(`\n${R.length - f} passed, ${f} failed`);
  await pool.end();
  process.exitCode = f ? 1 : 0;
}

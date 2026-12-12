import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { pool, withTransaction } from "./pool.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.join(__dirname, "migrations");

/* ---------------------------------------------------------
   A deliberately small migration runner.

   This deployment has no SSH or shell access, and cPanel ships
   phpMyAdmin (MySQL only) — there is no web SQL console for
   PostgreSQL. So schema changes had no path to production at all.
   The same constraint is why /api/setup/create-first-admin exists;
   this follows that precedent rather than inventing a second one.

   Deliberately NOT a general SQL executor: it only ever runs .sql
   files already committed to this repository, in filename order,
   exactly once each. It cannot be used to run arbitrary statements
   even by someone holding SETUP_TOKEN.
--------------------------------------------------------- */

async function ensureMigrationsTable() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      filename    TEXT PRIMARY KEY,
      applied_at  TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
}

function listMigrationFiles() {
  if (!fs.existsSync(MIGRATIONS_DIR)) return [];
  return fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith(".sql"))
    .sort(); // 001_, 002_, ... — zero-pad new files to keep this honest
}

/**
 * Applies any migration files not yet recorded in schema_migrations.
 * Each file runs inside its own transaction, and its filename is
 * recorded in that same transaction — so a file that fails partway
 * leaves no trace and can simply be re-run after a fix, rather than
 * leaving the schema in a state nothing describes.
 */
export async function runMigrations({ log = console.log } = {}) {
  await ensureMigrationsTable();

  /* نداءان متزامنان (نقرتان، أو إعادة طلب بعد انقطاع الرد) كانا يتسابقان: كل ملف يُطبَّق
     مرة واحدة فعلاً (المعاملة + المفتاح الأساسي)، لكن الثاني يرد 500 بخطأ «موجود مسبقاً».
     قفل استشاري على مستوى الجلسة يجعل الثاني ينتظر ثم يرى كل شيء مطبَّقاً — KANAF-ORD-0002 PKG-D. */
  const lock = await pool.connect();
  try {
    await lock.query(`SELECT pg_advisory_lock(hashtext('kanaf_schema_migrations'))`);
    return await applyPending(log);
  } finally {
    /* KANAF-ORD-0012 §2.4: كان فشل الإطلاق يُبتلع ثم يعود الاتصال إلى المجمّع وهو يحمل قفل
       الجلسة — فيعلق كل run-migrations لاحق حتى يُغلق ذلك الاتصال. هو عطب R15-14 نفسه الذي
       أُصلح في التذكير (notifications/reminders.js). الآن مثله: يُتلف الاتصال فتطلق Postgres القفل. */
    let unlockFailed = false;
    try {
      await lock.query(`SELECT pg_advisory_unlock(hashtext('kanaf_schema_migrations'))`);
    } catch (err) {
      unlockFailed = true;
      console.error("[migrate] تعذّر إطلاق قفل الترحيل — سيُتلف الاتصال:", err.message);
    }
    lock.release(unlockFailed);
  }
}

async function applyPending(log) {
  const { rows } = await pool.query(`SELECT filename FROM schema_migrations`);
  const applied = new Set(rows.map((r) => r.filename));

  const files = listMigrationFiles();
  const results = [];

  for (const filename of files) {
    if (applied.has(filename)) {
      results.push({ filename, status: "skipped" });
      continue;
    }

    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, filename), "utf8");
    log(`Applying migration: ${filename}`);

    try {
      await withTransaction(async (client) => {
        await client.query(sql);
        await client.query(`INSERT INTO schema_migrations (filename) VALUES ($1)`, [filename]);
      });
      results.push({ filename, status: "applied" });
      log(`  applied: ${filename}`);
    } catch (err) {
      log(`  FAILED: ${filename} — ${err.message}`);
      results.push({ filename, status: "failed", error: err.message });
      // Stop at the first failure. Later migrations routinely assume
      // earlier ones landed, so continuing would turn one clear error
      // into a cascade of confusing ones.
      break;
    }
  }

  return results;
}

/**
 * Read-only view of migration state, for the status endpoint — so you
 * can check what's applied without triggering anything.
 */
export async function migrationStatus() {
  await ensureMigrationsTable();
  const { rows } = await pool.query(
    `SELECT filename, applied_at FROM schema_migrations ORDER BY filename`
  );
  const appliedMap = new Map(rows.map((r) => [r.filename, r.applied_at]));
  return listMigrationFiles().map((filename) => ({
    filename,
    applied: appliedMap.has(filename),
    appliedAt: appliedMap.get(filename) || null,
  }));
}

/* ---------------------------------------------------------
   KANAF-ORD-0047 — الترحيل عند الإقلاع.

   لماذا وُجدت: النشر تلقائي عند الدمج، والترحيلة لا تُشغَّل إلا من داخل
   النسخة المنشورة. فكودٌ يشترط عموداً جديداً ينزل حتماً قبل وجود العمود —
   الفجوة مضمونة لا محتملة. وقع ذلك مع الترحيلة 033 (KANAF-ORD-0046):
   توقّفت لوحة الإدارة كلّها، وتسجيل الدخول معها، بين النشر وتشغيل الترحيلة
   يدوياً. الآن يُكمل الخادم المخطّط بنفسه قبل app.listen، فلا يُقبل طلب
   على مخطّط ناقص.

   الفشل يُفشل الإقلاع عمداً: بعد ثلاث محاولات (بفاصل 5 ثوانٍ) يُسجَّل
   السبب ثم onFatal(1) — فلا إصغاء ولا خدمة. نسخة لا تُصغي لا تجتاز فحص
   الصحة عند ريندر، فيُبقي ريندر النسخة القديمة تعمل بدل نسخة جديدة على
   مخطّط قديم. وإعادة المحاولة سليمة: كل ملف يُطبَّق في معاملته مع تسجيله،
   فالفشل لا يترك أثراً (runMigrations أعلاه، بقفله الاستشاري).

   BOOT_MIGRATIONS = "0" يعطّلها (الاختبارات تضبطه في test-support/guard.mjs)؛
   أي قيمة أخرى أو غيابها = تشغيل.

   و `node db/migrate.js` يبقى طريقاً يدوياً صالحاً كما كان — هو والزر
   الإداري ينتهيان إلى runMigrations نفسها.
--------------------------------------------------------- */
export async function migrateOnBoot({ run = runMigrations, onFatal = (c) => process.exit(c), sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  if (process.env.BOOT_MIGRATIONS === "0") {
    console.log("[migrate] BOOT_MIGRATIONS=0 — الترحيل عند الإقلاع معطَّل، لم يُشغَّل شيء.");
    return;
  }

  const ATTEMPTS = 3;
  const GAP_MS = 5000;
  let lastError = null;

  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    try {
      const results = await run();
      // runMigrations لا ترمي عند فشل ملف: تعيده بحالة failed وتتوقّف عنده.
      const failed = (results || []).find((r) => r.status === "failed");
      if (failed) throw new Error(`فشلت الترحيلة ${failed.filename}: ${failed.error}`);
      const applied = (results || []).filter((r) => r.status === "applied").map((r) => r.filename);
      console.log(applied.length
        ? `[migrate] الإقلاع: طُبِّق ${applied.length}: ${applied.join(", ")}`
        : "[migrate] الإقلاع: لا ترحيلة معلّقة.");
      return;
    } catch (err) {
      lastError = err;
      console.error(`[migrate] الإقلاع: فشلت المحاولة ${attempt}/${ATTEMPTS} — ${err?.message || err}`);
      if (attempt < ATTEMPTS) await sleep(GAP_MS);
    }
  }

  console.error(
    `[migrate] 🔴 تعذّر إكمال الترحيلات بعد ${ATTEMPTS} محاولات — يُوقَف الإقلاع ولن يُصغي الخادم. ` +
    `آخر سبب: ${lastError?.message || lastError}`
  );
  onFatal(1);
  /* حارس: إن عاد onFatal (كما في الاختبار) فلا يُستأنف الإقلاع — الرمي يمنع
     الوصول إلى app.listen في index.js. مع process.exit لا يُبلغ هذا السطر. */
  throw new Error("boot_migrations_failed");
}

// Also runnable directly — `node db/migrate.js` — if shell access
// ever becomes available.
if (process.argv[1] && process.argv[1].endsWith("migrate.js")) {
  const results = await runMigrations();
  const failed = results.find((r) => r.status === "failed");
  await pool.end();
  process.exit(failed ? 1 : 0);
}

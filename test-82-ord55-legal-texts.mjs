import { requireDedicatedDatabase } from "./test-support/guard.mjs"; // يجب أن يبقى أول استيراد
/**
 * KANAF-ORD-0055 — الترحيلة 043: تحدّث نصّي 28 نوفمبر وحدهما، ولا تمسّ نصاً أحدث حفظه المالك.
 */
requireDedicatedDatabase(import.meta.url);
import fs from "node:fs";
const { query, pool } = await import("./db/pool.js");
const { readSiteFront } = await import("./admin/site-front.js");
const R = []; const ok = (l, c, x = "") => R.push([l, !!c, x]);
const SQL = fs.readFileSync(new URL("db/migrations/043_legal_texts.sql", import.meta.url), "utf8");
const set = (k, v) => query(`INSERT INTO app_settings (key, value, category, description) VALUES ($1, $2::jsonb, 'general', 'x') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [k, JSON.stringify(v)]);
const TERMS = "## ٣ · الاشتراك والدفع\n\n- ويمكنك إيقافه في أي وقت من حسابي ثم الاشتراك، فيستمرّ اشتراكك.\n- الاسترداد: الخدمة رقمية ولا يوجد استرداد بعد الدفع.\n- قد نغيّر الأسعار مستقبلاً.";
const seed = async (ps, ts) => { await set("privacy_text", "## قديم"); await set("privacy_text_updated_at", ps); await set("terms_text", TERMS); await set("terms_text_updated_at", ts); };

await query(`DELETE FROM app_settings WHERE key IN ('privacy_text','privacy_text_updated_at','terms_text','terms_text_updated_at')`);
await query(SQL);
let v = await readSiteFront();
ok("L1 قاعدة بلا نصوص: لا يُنشأ شيء", v.privacy_text === "" && v.terms_text === "" && v.terms_text_updated_at === "");

await seed("2026-11-28T17:46:37.324Z", "2026-11-28T17:51:55.109Z");
await query(SQL); v = await readSiteFront();
ok("L2 الخصوصية صارت النص المحدّث كاملاً", v.privacy_text.startsWith("## من نحن\n\n") && v.privacy_text.includes("Render: استضافة") && v.privacy_text.endsWith("في التطبيق."), v.privacy_text.slice(0, 60));
ok("L3 الشروط: لا استرداد ولا تجربة ولا مدة، وبقية نص المالك كما هي", v.terms_text.includes("- لا يوجد استرداد: ") && v.terms_text.includes("ولا توجد فترة تجربة ولا مدة تُعاد فيها الرسوم.") && !v.terms_text.includes("الاسترداد: الخدمة") && v.terms_text.includes("من «الملف الشخصي والإعدادات»، فيستمرّ") && v.terms_text.endsWith("- قد نغيّر الأسعار مستقبلاً."), v.terms_text);
ok("L4 التاريخان بصيغة اللوحة نفسها وبوقت التحديث", [v.privacy_text_updated_at, v.terms_text_updated_at].every((s) => /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(s) && Math.abs(Date.now() - new Date(s)) < 6e4), v.terms_text_updated_at);

await seed("2026-12-23T07:00:00.000Z", "2026-12-23T07:00:00.000Z");
await query(SQL); v = await readSiteFront();
ok("L5 نص أحدث حفظه المالك لا يُمسّ", v.privacy_text === "## قديم" && v.terms_text === TERMS && v.terms_text_updated_at === "2026-12-23T07:00:00.000Z");

for (const [l, p, x] of R) console.log(`${p ? "PASS" : "FAIL"}  ${l}${p ? "" : "  → " + x}`);
const bad = R.filter((r) => !r[1]).length; console.log(`\n${R.length - bad}/${R.length} passed`);
await pool.end(); process.exit(bad ? 1 : 0);

import { requireDedicatedDatabase } from "./test-support/guard.mjs"; // يجب أن يبقى أول استيراد
/**
 * KANAF-ORD-0050 §2 و§3 — سند والخطة للمشتركين وحدهم، والسقف اليومي الدائم، والقاطع العام.
 * الخادم الكامل على قاعدة معزولة. الشبكة محجوبة، فـ«وصل إلى نداء النموذج» = 500 (chat) أو 502 (plan)
 * بعد عبور كل البوابات — وهو أيضاً إثبات أن النداء الفاشل عند المزوّد يُحتسب.
 */
requireDedicatedDatabase(import.meta.url);
import bcrypt from "bcrypt";
import crypto from "node:crypto";

process.env.PORT = "4678";
process.env.SKIP_PDF_BOOT_CHECK = "1";
process.env.ALLOWED_ORIGINS = "http://127.0.0.1:5173";
process.env.ANTHROPIC_API_KEY = "sk-ant-guarded-fake";
process.env.CHAT_MAX_PER_15MIN = "1000"; process.env.PLAN_MAX_PER_15MIN = "1000";
process.env.CHAT_MAX_PER_DAY = "3"; process.env.PLAN_MAX_PER_DAY = "2"; process.env.ASSISTANT_GLOBAL_MAX_PER_DAY = "7";
const logs = []; const rl = console.log, re = console.error, rw = console.warn;
console.log = (...a) => logs.push(a.join(" ")); console.error = console.log; console.warn = console.log;

await import("./index.js");
const { query, pool } = await import("./db/pool.js");
const { getAssistantPolicy } = await import("./assistant/guard.js");
const cap = await import("./assistant/daily-cap.js").catch(() => null); // غائب على main: الفحوص تسقط ولا تتوقف
await new Promise((r) => setTimeout(r, 300));
const B = "http://127.0.0.1:4678";
const R = []; const ok = (l, c, x = "") => R.push([l, !!c, x]);
async function call(path, { body, token } = {}) {
  const h = { "Content-Type": "application/json" }; if (token) h.Authorization = `Bearer ${token}`;
  const r = await fetch(B + path, { method: "POST", headers: h, body: JSON.stringify(body) });
  let j = {}; try { j = await r.json(); } catch {}
  return { status: r.status, body: j, headers: r.headers };
}
const PW = "Kanaf-Test-2026-a";
async function makeUser(tag, sub) {
  const email = `o50-${tag}-${crypto.randomBytes(3).toString("hex")}@kanaf.test`;
  const { rows } = await query(`INSERT INTO users (name, email, password_hash, confirmed_adult, email_verified_at) VALUES ($1,$2,$3,true,now()) RETURNING id`, [tag, email, await bcrypt.hash(PW, 4)]);
  if (sub) await query(`INSERT INTO subscriptions (user_id, plan_id, status, started_at, current_period_end) VALUES ($1,'monthly','active',now(),now()+interval '30 days')`, [rows[0].id]);
  return { id: rows[0].id, token: (await call("/api/auth/login", { body: { email, password: PW } })).body.accessToken };
}
const chat = (u, t = "كيف أنظم نومي؟") => call("/api/chat", { token: u?.token, body: { messages: [{ role: "user", content: t }] } });
const plan = (u, t = "ملاحظة أسبوع") => call("/api/plan", { token: u?.token, body: { dataNote: t } });
const used = async (u, kind) => (await query(`SELECT COALESCE(sum(calls),0)::int AS n FROM assistant_daily_usage WHERE user_id = $1 AND kind = $2`, [u.id, kind])).rows[0].n;
const total = async () => (await query(`SELECT COALESCE(sum(calls),0)::int AS n FROM assistant_daily_total`)).rows[0].n;
const USER_MSG = "وصلت حدّ اليوم من محادثات سند. ترجع لك بكرة — وبقية أدوات تنفّس+ شغّالة الحين.";
const GLOBAL_MSG = "سند مزحوم الحين. جرّب بعد شوي — وأدواتك الثانية شغّالة.";
const RISK = "أفكر في الانتحار";
const step = async (label, fn) => { try { await fn(); } catch (e) { ok(`${label} — توقّف`, false, String(e.message).slice(0, 200)); } };

const free = await makeUser("free"), a = await makeUser("a", true), b = await makeUser("b", true), c = await makeUser("c", true);

await step("P0", async () => {
  const { rows } = await query(`SELECT value FROM app_settings WHERE key = 'assistant_access_policy'`);
  ok("P0 بعد الترحيلات: السياسة plus_only", rows[0]?.value === "plus_only", JSON.stringify(rows[0]));
});
await step("P12", async () => {
  const { rows } = await query(`SELECT array_to_string(features, '|') AS f, price_sar FROM subscription_plans WHERE plan_key = 'monthly'`);
  ok("P12 ميزات الباقة لا تَعِد بسند «غير محدودة»، والسعر لم يُمسّ (038)", rows[0].f.includes("مناقشة سند يومياً") && !rows[0].f.includes("غير محدودة") && Number(rows[0].price_sar) === 29, JSON.stringify(rows[0]));
});
/* 039: السقف العام من إعداد اللوحة. متغيّر البيئة هنا 7 عمداً — فبلوغ 9 أدناه يثبت أن الإعداد هو الساري. */
await step("P13", async () => {
  const { rows } = await query(`SELECT value FROM app_settings WHERE key = 'assistant_global_daily_cap'`);
  ok("P13 بعد الترحيل: السقف العام في الإعدادات 2000", rows[0]?.value === 2000, JSON.stringify(rows[0]));
  await query(`UPDATE app_settings SET value = '9'::jsonb WHERE key = 'assistant_global_daily_cap'`);
});
await step("P14", async () => {
  /* 040: سعر التجربة 1.00 وحده يُصحَّح، وبسطر سجلّ؛ وما غيّره المالك لا يُمسّ */
  const fs = await import("node:fs"); const sql = fs.readFileSync("db/migrations/040_monthly_price_29.sql", "utf8");
  await query(`INSERT INTO admin_users (name, email, password_hash, role) VALUES ('مالك', 'own-o51@kanaf.test', 'x', 'owner')`);
  const price = async () => Number((await query(`SELECT price_sar FROM subscription_plans WHERE plan_key = 'monthly'`)).rows[0].price_sar);
  const logged = async () => (await query(`SELECT count(*)::int AS n FROM admin_action_log WHERE action = 'plan_price_changed'`)).rows[0].n;
  await query(`UPDATE subscription_plans SET price_sar = 1 WHERE plan_key = 'monthly'`);
  await query(sql); const p1 = await price(), l1 = await logged();
  await query(`UPDATE subscription_plans SET price_sar = 35 WHERE plan_key = 'monthly'`);
  await query(sql); const p2 = await price(), l2 = await logged();
  await query(`UPDATE subscription_plans SET price_sar = 29 WHERE plan_key = 'monthly'`);
  const others = (await query(`SELECT price_sar::text AS p FROM subscription_plans WHERE plan_key <> 'monthly' ORDER BY display_order`)).rows.map((r) => r.p).join();
  ok("P14 040: ‏1 ← 29 بسطر سجلّ واحد، وسعر آخر للمالك (35) لا يُمسّ، وبقية الباقات كما هي", p1 === 29 && l1 === 1 && p2 === 35 && l2 === 1 && others === "139.00,229.00", JSON.stringify([p1, l1, p2, l2, others]));
});
await step("P1", async () => {
  const x = await chat(free), y = await plan(free);
  ok("P1 غير مشترك ← /api/chat و/api/plan يردّان 402", x.status === 402 && y.status === 402 && x.body.error === "subscription_required", `${x.status}/${y.status}`);
  ok("P1+ والمرفوض لا يُحتسب", (await used(free, "chat")) + (await used(free, "plan")) + (await total()) === 0);
});
await step("P3", async () => {
  const before = await total();
  const x = await chat(null, RISK), y = await plan(null, RISK), z = await chat(free, RISK);
  ok("P3 🔴 إشارة خطر ← {crisis:true} بلا حساب (chat وplan) ولغير المشترك، والسياسة plus_only",
    [x, y, z].every((r) => r.status === 200 && r.body.crisis === true), JSON.stringify([x, y, z].map((r) => [r.status, r.body])));
  ok("P3+ وبلا نداء للنموذج (العدّاد لم يتحرك)", (await total()) === before);
});
await step("P2", async () => {
  const x = await chat(a), y = await plan(a);
  ok("P2 مشترك ← يعبر كل البوابات ويصل نداء النموذج (500/502: الشبكة محجوبة)", x.status === 500 && y.status === 502, `${x.status}/${y.status}`);
  ok("P2+ والنداء الفاشل عند المزوّد محتسب", (await used(a, "chat")) === 1 && (await used(a, "plan")) === 1 && (await total()) === 2);
  const bad = await call("/api/plan", { token: a.token, body: { dataNote: "x".repeat(6001) } });
  ok("P2++ والطلب المرفوض قبل النداء (413) غير محتسب", bad.status === 413 && (await used(a, "plan")) === 1);
});
await step("P4", async () => {
  await chat(a); await chat(a);
  const x = await chat(a);
  ok("P4 سقف المستخدم (3) ← الرابع 429 بالنصّ المطلوب حرفاً وRetry-After",
    x.status === 429 && x.body.error === "assistant_daily_limit" && x.body.message === USER_MSG && Number(x.headers.get("retry-after")) > 0, JSON.stringify(x.body));
  ok("P4+ والعدّاد في القاعدة 3 تماماً", (await used(a, "chat")) === 3, String(await used(a, "chat")));
  await plan(a); const y = await plan(a);
  ok("P4++ والخطة سقفها مستقل (2)", y.status === 429 && y.body.error === "assistant_daily_limit" && (await used(a, "plan")) === 2, `${y.status}`);
});
await step("P5", async () => {
  ok("P5 اليوم بتوقيت الرياض: 20:59:59Z يوم، و21:00:00Z اليوم التالي",
    cap.riyadhDay(new Date("2026-12-22T20:59:59Z")) === "2026-12-22" && cap.riyadhDay(new Date("2026-12-22T21:00:00Z")) === "2026-12-23");
  const real = cap.clock.now;
  try {
    cap.clock.now = () => new Date("2027-01-05T20:59:59Z");
    for (let i = 0; i < 3; i++) await cap.takeDailyCall(b.id, "chat");
    const last = await cap.takeDailyCall(b.id, "chat");
    cap.clock.now = () => new Date("2027-01-05T21:00:00Z"); // UTC ما زال يوم 5؛ والرياض يوم 6
    const next = await cap.takeDailyCall(b.id, "chat");
    ok("P5+ المستنفَد قبل منتصف ليل الرياض بثانية يعود بعده مباشرة، وUTC في اليوم نفسه", last === "user" && next === null, `${last}/${next}`);
  } finally { cap.clock.now = real; await query(`DELETE FROM assistant_daily_usage WHERE day > '2027-01-01'`); await query(`DELETE FROM assistant_daily_total WHERE day > '2027-01-01'`); }
});
await step("P8", async () => {
  /* «إعادة تشغيل»: نسخة وحدة جديدة بذاكرة فارغة على القاعدة نفسها */
  const fresh = await import("./assistant/daily-cap.js?restarted=1");
  ok("P8 العدّاد يصمد لإعادة التشغيل: نسخة جديدة ترفض من استنفد يومه", (await fresh.takeDailyCall(a.id, "chat")) === "user");
});
await step("P6r", async () => {
  /* 5 محتسبة (3+2)، والسقف العام 9: عشرون نداءً متزامناً لمستخدمين اثنين */
  const rs = await Promise.all(Array.from({ length: 20 }, (_, i) => cap.takeDailyCall(i % 2 ? b.id : c.id, i % 4 < 2 ? "chat" : "plan")));
  ok("P6r التزامن لا يتجاوز السقف العام: المجموع 9 تماماً", (await total()) === 9 && rs.filter((r) => r === null).length === 4, JSON.stringify([await total(), rs.filter((r) => r === null).length]));
  const sum = (await query(`SELECT sum(calls)::int AS n FROM assistant_daily_usage`)).rows[0].n;
  ok("P6r+ ومجموع المستخدمين يساوي العام (المرفوض أُرجع)", sum === 9, String(sum));
});
await step("P6", async () => {
  const d = await makeUser("d", true);
  const x = await chat(d), y = await plan(d);
  ok("P6 القاطع العام ← 503 بالنصّ المطلوب حرفاً (chat وplan)", [x, y].every((r) => r.status === 503 && r.body.error === "assistant_busy" && r.body.message === GLOBAL_MSG), JSON.stringify([x.body, y.body]));
  ok("P6+ وسطر سجلّ واحد لليوم رغم تكرار الرفض", logs.filter((l) => l.includes("القاطع العام")).length === 1, String(logs.filter((l) => l.includes("القاطع العام")).length));
  const again = await plan(d);
  ok("P6++ وقفل الخطة يتحرّر بعد الرفض (503 لا 409)", again.status === 503, String(again.status));
});
await step("P15", async () => {
  await query(`UPDATE app_settings SET value = '10'::jsonb WHERE key = 'assistant_global_daily_cap'`);
  const e = await makeUser("e", true);
  const x = await chat(e), y = await chat(e);
  ok("P15 رفع السقف من الإعدادات بعد بلوغه يعيد سند فوراً بلا إعادة تشغيل (9←10: نداء واحد يمرّ ثم 503)", x.status === 500 && y.status === 503, `${x.status}/${y.status}`);
  await query(`UPDATE app_settings SET value = '0'::jsonb WHERE key = 'assistant_global_daily_cap'`);
  ok("P15+ وصفر يوقف سند كلياً", (await chat(e)).status === 503);
  await query(`UPDATE app_settings SET value = '"x"'::jsonb WHERE key = 'assistant_global_daily_cap'`);
  ok("P15++ وقيمة فاسدة في الجدول تعود إلى البديل لا إلى «بلا سقف»", (await cap.getGlobalDailyCap()) === 7);
});
await step("P7", async () => {
  const rs = [await chat(null, RISK), await plan(null, RISK), await chat(a, RISK), await plan(a, RISK), await chat(free, RISK)];
  ok("P7 🔴 مسار الأزمة يعمل بعد بلوغ كل السقوف: بلا حساب، ولمن استنفد يومه، ولغير المشترك", rs.every((r) => r.status === 200 && r.body.crisis === true), JSON.stringify(rs.map((r) => r.status)));
});
await step("P9", async () => {
  await query(`UPDATE app_settings SET value = '"garbage"'::jsonb WHERE key = 'assistant_access_policy'`);
  ok("P9 قيمة غير معروفة للسياسة ← plus_only (لا فتح)", (await getAssistantPolicy()) === "plus_only");
  await query(`DELETE FROM app_settings WHERE key = 'assistant_access_policy'`);
  ok("P9+ وغياب الصفّ ← plus_only", (await getAssistantPolicy()) === "plus_only");
});
await step("P11", async () => {
  const keep = { ...process.env };
  for (const k of ["CHAT_MAX_PER_DAY", "PLAN_MAX_PER_DAY", "ASSISTANT_GLOBAL_MAX_PER_DAY"]) delete process.env[k];
  const d = (await import("./assistant/daily-cap.js?defaults=1")).DAILY_LIMITS;
  process.env.CHAT_MAX_PER_DAY = "abc"; process.env.PLAN_MAX_PER_DAY = "-1";
  const bad = (await import("./assistant/daily-cap.js?bad=1")).DAILY_LIMITS;
  Object.assign(process.env, keep);
  ok("P11 الافتراضي 100/10/2000، وقيمة غير صالحة تعود إليه", JSON.stringify([d, bad]) === JSON.stringify([{ chat: 100, plan: 10, global: 2000 }, { chat: 100, plan: 10, global: 2000 }]), JSON.stringify([d, bad]));
});
await step("P10", async () => {
  const { buildUserExport, purgeDeletedAccount } = await import("./userdata/account.js");
  const ex = await buildUserExport(a.id);
  ok("P10 العدّاد في نسخة بيانات صاحبه", ex.sections.assistant_daily_usage?.length === 2);
  await query(`INSERT INTO account_deletion_requests (user_id, status) VALUES ($1, 'deactivated')`, [a.id]);
  await query(`UPDATE users SET deleted_at = now() WHERE id = $1`, [a.id]);
  await purgeDeletedAccount(a.id, { policy: "test" });
  ok("P10+ ويُمحى مع الحساب", (await used(a, "chat")) + (await used(a, "plan")) === 0);
});

console.log = rl; console.error = re; console.warn = rw;
let f = 0;
for (const [l, c2, x] of R) { console.log(`${c2 ? "PASS" : "FAIL"}  ${l}${c2 ? "" : `  (${x})`}`); if (!c2) f++; }
console.log(`\n${R.length - f} passed, ${f} failed`);
if (f) console.log(logs.slice(-10).join("\n"));
await pool.end().catch(() => {});
process.exit(f ? 1 : 0);

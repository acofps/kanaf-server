import { requireDedicatedDatabase } from "./test-support/guard.mjs"; // KANAF-ORD-0001 U09-2: يجب أن يبقى أول استيراد
/**
 * KANAF-ORD-0048 §4 AP-1 — قياس بوابة تنفس+ على الخادم لحساب موثّق بلا اشتراك.
 *
 * يثبّت النتيجة المقاسة على الخادم الكامل (index.js) بعد نشر كل عناصر المحتوى:
 *   • كل مسار يبدأ محتوى تنفس+ (رحلة/مرافقة/تراكب/دفتر/أداة) يرد 402 subscription_required
 *     ولا يُنشئ صفاً؛ والمجاني المقابل يرد 201 (ضابط: البوابة ليست معطّلة كلها).
 *   • الكتالوج العام لا يحمل نص محتوى: بيانات عرض فقط (عنوان/تصنيف/طبقة).
 *   • مسارات المتابعة (إكمال يوم/حفظ مسودة/حالة/تعديل دفتر) بلا تسجيل سابق ← 404، بلا محتوى.
 *   • سند (/api/chat و /api/plan) يتبع app_settings.assistant_access_policy:
 *       all_verified (إن اختاره المالك؛ والافتراضي plus_only منذ 036) ← يعبر البوابة إلى نداء النموذج (500 هنا: الشبكة محجوبة في الاختبار)؛
 *       plus_only ← 402 بلا رد. القيمة قرار تجاري للمالك (D-02)، لا يغيّرها هذا الأمر.
 *   • مشترك مستحق (ضابط) يبدأ محتوى تنفس+ ← 201.
 * أسطر MEASURE تسجّل ما لا يحكم عليه هذا الأمر (مشترك انتهى اشتراكه يتابع رحلة بدأها).
 * بريد الاختبار @kanaf.test وهمي؛ لا نداء خارجي (الحارس يحجب الشبكة).
 */
requireDedicatedDatabase(import.meta.url);
import bcrypt from "bcrypt";
import crypto from "node:crypto";

process.env.PORT = "4676";
process.env.SKIP_PDF_BOOT_CHECK = "1";
process.env.ALLOWED_ORIGINS = "http://127.0.0.1:5173";
process.env.ANTHROPIC_API_KEY = "sk-ant-guarded-fake";
const logs = []; const rl = console.log, re = console.error, rw = console.warn;
console.log = (...a) => logs.push(a.join(" ")); console.error = (...a) => logs.push(a.join(" ")); console.warn = console.log;

await import("./index.js");
const { query, pool } = await import("./db/pool.js");
await new Promise((r) => setTimeout(r, 300));
const B = "http://127.0.0.1:4676";
const R = []; const M = [];
const ok = (l, c, x = "") => R.push([l, !!c, x]);
const measure = (l, x) => M.push(`MEASURE  ${l}: ${x}`);
async function call(method, path, { body, token } = {}) {
  const h = { "Content-Type": "application/json" }; if (token) h.Authorization = `Bearer ${token}`;
  const r = await fetch(B + path, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text(); let j = {}; try { j = JSON.parse(text); } catch {}
  return { status: r.status, body: j, text };
}
const PW = "Kanaf-Test-2026-a";
async function makeUser(tag) {
  const email = `pg-${tag}-${crypto.randomBytes(3).toString("hex")}@kanaf.test`;
  const { rows } = await query(`INSERT INTO users (name, email, password_hash, confirmed_adult, email_verified_at) VALUES ($1,$2,$3,true,now()) RETURNING id`, [tag, email, await bcrypt.hash(PW, 4)]);
  const l = await call("POST", "/api/auth/login", { body: { email, password: PW } });
  return { id: rows[0].id, token: l.body.accessToken };
}
const subscribe = (id, end = "now()+interval '30 days'") =>
  query(`INSERT INTO subscriptions (user_id, plan_id, status, started_at, current_period_end) VALUES ($1,'monthly','active',now(),${end})`, [id]);
const J = (x) => JSON.stringify(x);
/* «تسرب» = أي حقل يحمل ناتجاً مدفوعاً: رد سند، خطة، أو صف محتوى أُنشئ */
const LEAK_KEYS = ["reply", "plan", "summary", "focus_areas", "id", "journey_key", "template_key", "tool_id", "payload", "answers"];
const noPaidBody = (r) => r.body && typeof r.body === "object" && LEAK_KEYS.every((k) => !(k in r.body)) && Object.keys(r.body).join(",") === "error";

try {
  await query(`INSERT INTO subscription_plans (plan_key,name,price_sar,duration_days,display_order) VALUES ('monthly','الباقة الشهرية',29.00,30,1) ON CONFLICT (plan_key) DO NOTHING`);
  await query(`UPDATE content_items SET clinical_review_status = 'approved', launch_enabled = true`);
  const { rows: tiers } = await query(`SELECT cp.content_type, cp.content_key, cp.subscription_tier FROM content_presentation cp ORDER BY 1, 2`);
  const plus = tiers.filter((t) => t.subscription_tier === "plus");
  ok("S0 setup: content published; plus items exist in every startable type",
    ["journey", "overlay", "notebook", "cbt_tool"].every((ty) => plus.some((p) => p.content_type === ty)),
    J(plus.reduce((a, p) => ((a[p.content_type] = (a[p.content_type] || 0) + 1), a), {})));

  const n = await makeUser("nosub");
  ok("S0 setup: verified account, no subscription (summary.hasPlusAccess=false, payments.entitled=false)",
    (await call("GET", "/api/me/summary", { token: n.token })).body.hasPlusAccess === false &&
      (await call("GET", "/api/payments/subscription", { token: n.token })).body.entitled === false);

  /* ===== C: الكتالوج ===== */
  const cat = await call("GET", "/api/content/catalog");
  const fields = new Set(); let items = 0;
  for (const byKey of Object.values(cat.body.types || {})) if (byKey && typeof byKey === "object") for (const it of Object.values(byKey)) if (it && typeof it === "object" && "subscription_tier" in it) { items++; Object.keys(it).forEach((k) => fields.add(k)); }
  const ALLOWED = ["enabled", "version", "title", "category", "subscription_tier", "display_order", "clinical_review_status"];
  ok(`C1 public catalog: ${items} items, display metadata only (fields: ${[...fields].sort().join(",")}) — no content body`,
    cat.status === 200 && items >= plus.length && [...fields].every((f) => ALLOWED.includes(f)) && Object.keys(cat.body).sort().join(",") === "counts,revision,types", J({ top: Object.keys(cat.body), fields: [...fields] }));
  measure("C1 catalog bytes", `${cat.text.length}`);

  /* ===== G: بدء محتوى تنفس+ لكل عنصر ===== */
  const startOf = (p) => {
    if (p.content_type === "journey") return ["POST", "/api/me/journeys", { journeyKey: p.content_key, journeyType: ["prepare_to_seek_help", "benefit_from_your_session"].includes(p.content_key) ? "companion" : "primary", totalDays: 7 }];
    if (p.content_type === "overlay") return ["POST", "/api/me/journeys", { journeyKey: p.content_key, journeyType: "overlay", totalDays: 7 }];
    if (p.content_type === "notebook") return ["POST", "/api/me/notebooks", { templateKey: p.content_key }];
    if (p.content_type === "cbt_tool") return ["POST", "/api/me/cbt-sessions", { toolId: p.content_key, payload: {} }];
    return null;
  };
  const byType = {};
  for (const p of plus) {
    const s = startOf(p); if (!s) continue;
    const r = await call(s[0], s[1], { token: n.token, body: s[2] });
    (byType[p.content_type] ||= { n: 0, statuses: {}, bad: [] }).n++;
    byType[p.content_type].statuses[r.status] = (byType[p.content_type].statuses[r.status] || 0) + 1;
    if (!(r.status === 402 && r.body.error === "subscription_required" && noPaidBody(r))) byType[p.content_type].bad.push(`${p.content_key}:${r.status}:${r.text}`);
  }
  for (const [ty, v] of Object.entries(byType)) {
    ok(`G1 start every plus ${ty} (${v.n}) → 402 subscription_required, body {error} only`, v.bad.length === 0 && v.n > 0, J(v));
  }
  const { rows: [created] } = await query(
    `SELECT (SELECT count(*) FROM user_journey_enrollments WHERE user_id = $1)::int AS j,
            (SELECT count(*) FROM user_notebook_entries WHERE user_id = $1)::int AS nb,
            (SELECT count(*) FROM user_cbt_sessions WHERE user_id = $1)::int AS cbt`, [n.id]);
  ok("G2 no row created by any refused start (journeys/notebooks/cbt = 0)", created.j === 0 && created.nb === 0 && created.cbt === 0, J(created));

  /* ضوابط: المجاني يبدأ */
  let r = await call("POST", "/api/me/journeys", { token: n.token, body: { journeyKey: "reactivate_your_day", totalDays: 7 } });
  const fj = r.status;
  r = await call("POST", "/api/me/notebooks", { token: n.token, body: { templateKey: "need_right_now" } });
  const fn = r.status;
  r = await call("POST", "/api/me/cbt-sessions", { token: n.token, body: { toolId: "check_thought", payload: {} } });
  const fc = r.status;
  ok("G3 control: free journey / notebook / cbt tool start → 201 for the same account", fj === 201 && fn === 201 && fc === 201, J({ fj, fn, fc }));

  /* تحايل: مفتاح تراكب بنوع رحلة، ومفتاح مدفوع بإعادة إرسال */
  r = await call("POST", "/api/me/journeys", { token: n.token, body: { journeyKey: "work_pressure", journeyType: "primary", totalDays: 7 } });
  ok("G4 overlay key sent as a primary journey → 404 content_not_found (type checked, no bypass)", r.status === 404 && noPaidBody(r), `${r.status} ${r.text}`);
  r = await call("POST", "/api/me/journeys", { token: n.token, body: { journeyKey: "inner_critic", journeyType: "companion", totalDays: 7 } });
  ok("G5 plus journey sent as companion type → still 402", r.status === 402, `${r.status} ${r.text}`);

  /* ===== F: مسارات المتابعة بلا تسجيل ===== */
  const fu = [
    await call("POST", "/api/me/journeys/inner_critic/days/1/complete", { token: n.token }),
    await call("PUT", "/api/me/journeys/inner_critic/state", { token: n.token, body: { clientState: { x: 1 } } }),
    await call("POST", "/api/me/journeys/inner_critic/status", { token: n.token, body: { status: "active" } }),
    await call("PATCH", `/api/me/notebooks/${crypto.randomUUID()}`, { token: n.token, body: { answers: { a: "b" } } }),
  ];
  ok("F1 continuation routes on plus content never started → 404, body {error} only",
    fu.every((x) => x.status === 404 && noPaidBody(x)), J(fu.map((x) => `${x.status} ${x.text}`)));

  /* ===== A: سند ===== */
  const { rows: [pol] } = await query(`SELECT value FROM app_settings WHERE key = 'assistant_access_policy'`);
  measure("A0 assistant_access_policy in the migrated template", J(pol?.value ?? null));
  await query(`UPDATE app_settings SET value = '"all_verified"'::jsonb WHERE key = 'assistant_access_policy'`);
  r = await call("POST", "/api/chat", { token: n.token, body: { messages: [{ role: "user", content: "هلا" }] } });
  const chatDefault = r;
  r = await call("POST", "/api/plan", { token: n.token, body: { dataNote: "ملاحظة" } });
  const planDefault = r;
  ok("A1 policy all_verified (chosen from the panel): Sanad chat/plan pass the gate for a non-subscriber (reach the model call → 500 here, network blocked)",
    chatDefault.status === 500 && planDefault.status >= 500 && !("reply" in chatDefault.body), J({ chat: [chatDefault.status, chatDefault.text], plan: [planDefault.status, planDefault.text] }));
  await query(`UPDATE app_settings SET value = '"plus_only"'::jsonb WHERE key = 'assistant_access_policy'`);
  const chatPlus = await call("POST", "/api/chat", { token: n.token, body: { messages: [{ role: "user", content: "هلا" }] } });
  const planPlus = await call("POST", "/api/plan", { token: n.token, body: { dataNote: "ملاحظة" } });
  ok("A2 policy plus_only: chat and plan → 402 subscription_required, body {error} only",
    chatPlus.status === 402 && planPlus.status === 402 && noPaidBody(chatPlus) && noPaidBody(planPlus), J({ chat: chatPlus.text, plan: planPlus.text }));
  const crisis = await call("POST", "/api/chat", { token: n.token, body: { messages: [{ role: "user", content: "أبي أموت" }] } });
  ok("A3 plus_only never blocks the crisis path", crisis.status === 200 && crisis.body.crisis === true, crisis.text);
  await query(`UPDATE app_settings SET value = '"all_verified"'::jsonb WHERE key = 'assistant_access_policy'`);
  const plans = await call("GET", "/api/me/plans", { token: n.token });
  ok("A4 GET /api/me/plans returns only the caller's own plans (none for this account)", plans.status === 200 && plans.body.active === null && plans.body.history.length === 0, plans.text);

  /* ===== P: ضابط المشترك ===== */
  const s = await makeUser("sub"); await subscribe(s.id);
  const ps = [
    await call("POST", "/api/me/journeys", { token: s.token, body: { journeyKey: "inner_critic", totalDays: 7 } }),
    await call("POST", "/api/me/journeys", { token: s.token, body: { journeyKey: "work_pressure", journeyType: "overlay", totalDays: 7 } }),
    await call("POST", "/api/me/notebooks", { token: s.token, body: { templateKey: "unresolved_situation" } }),
    await call("POST", "/api/me/cbt-sessions", { token: s.token, body: { toolId: "solve_problem", payload: {} } }),
  ];
  ok("P1 control: entitled subscriber starts plus journey/overlay/notebook/cbt → 201", ps.every((x) => x.status === 201), J(ps.map((x) => x.status)));

  /* ===== MEASURE: اشتراك انتهى بعد بدء رحلة ===== */
  const l = await makeUser("lapsed"); await subscribe(l.id);
  await call("POST", "/api/me/journeys", { token: l.token, body: { journeyKey: "balanced_sleep", totalDays: 7 } });
  const nb = await call("POST", "/api/me/notebooks", { token: l.token, body: { templateKey: "daily_drain" } });
  await query(`UPDATE subscriptions SET current_period_end = now() - interval '1 minute' WHERE user_id = $1`, [l.id]);
  const lc = await call("POST", "/api/me/journeys/balanced_sleep/days/1/complete", { token: l.token });
  const ls = await call("PUT", "/api/me/journeys/balanced_sleep/state", { token: l.token, body: { clientState: { d: 1 } } });
  const ln = await call("PATCH", `/api/me/notebooks/${nb.body.id}`, { token: l.token, body: { answers: { q: "a" } } });
  const lnew = await call("POST", "/api/me/journeys", { token: l.token, body: { journeyKey: "inner_critic", totalDays: 7 } });
  measure("L lapsed subscriber, plus content started while entitled", J({ completeDay: [lc.status, lc.text], saveState: ls.status, patchNotebook: ln.status, startNewPlus: lnew.status }));
  ok("L1 lapsed subscriber cannot START new plus content → 402", lnew.status === 402, lnew.text);
} catch (e) {
  ok("unexpected exception", false, e.stack);
} finally {
  console.log = rl; console.error = re; console.warn = rw;
  await pool.end().catch(() => {});
  let f = 0;
  for (const [l, c, x] of R) { console.log(`${c ? "PASS" : "FAIL"}  ${l}${c ? "" : "  — " + x}`); if (!c) f++; }
  for (const m of M) console.log(m);
  console.log(`\n${R.length - f} passed, ${f} failed`);
  if (f) console.log(logs.slice(-15).join("\n"));
  process.exit(f ? 1 : 0);
}

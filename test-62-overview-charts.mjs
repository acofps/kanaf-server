import { requireDedicatedDatabase } from "./test-support/guard.mjs"; // يجب أن يبقى أول استيراد
/**
 * KANAF-ORD-0035/7 — «نظرة عامة» بعد إعادة التصميم، على الخادم الكامل واللوحة المبنية.
 *  V) كل شريط يرسم رقماً يصل من GET /admin/overview كما هو (لا مقياس مخترع):
 *     الإجمالي/المستردّ/الصافي على مقياس واحد، والمصادر على مقياس أكبرها.
 *  T) لا تحذير يُحذف: «الأرقام محسوبة لحظة فتح الصفحة.»، والمنطقة الزمنية، و«عدد فقط…»،
 *     و«حسب أحدث اشتراك لكل مستخدم»، و«مجمّعة بلا هوية».
 *  E) الحالة الفارغة واضحة: نصّ صريح لا أشرطة صفرية.
 *  P) من لا يملك overview:view_revenue لا تصله الكتلة المالية، ولا تُرسم.
 *  M) الجوال 390: لا تمرير أفقي. لا طلب يغادر الجهاز (لا مكتبة رسوم خارجية).
 *  C) تباين النصوص الرقمية ≥ 4.5:1 على البطاقة في الوضعين.
 * لقطات الأدلة في test-support/.local/e2e-ord35/<label>/. بلا Playwright: فحوص الخادم وحدها، وSKIP للواجهة.
 */
requireDedicatedDatabase(import.meta.url);
import fs from "node:fs";
let chromium = null;
{
  const { createRequire } = await import("node:module");
  if (!process.env.PLAYWRIGHT_BROWSERS_PATH && fs.existsSync("/opt/pw-browsers")) process.env.PLAYWRIGHT_BROWSERS_PATH = "/opt/pw-browsers";
  for (const base of [import.meta.url, "file:///opt/node22/lib/node_modules/", "file:///opt/node-tools/", "file:///usr/local/lib/node_modules_global/"]) {
    try { ({ chromium } = createRequire(base)("playwright")); break; } catch { /* التالي */ }
  }
}
process.env.PORT = "4662";
process.env.SKIP_PDF_BOOT_CHECK = "1";
process.env.ALLOWED_ORIGINS = "http://127.0.0.1:4662";
const logs = []; const rl = console.log; console.log = (...a) => logs.push(a.join(" ")); console.error = console.log; console.warn = console.log;
await import("./index.js");
const { query, pool } = await import("./db/pool.js");
const bcrypt = (await import("bcrypt")).default;
const jwt = (await import("jsonwebtoken")).default;
await new Promise((r) => setTimeout(r, 300));
const B = "http://127.0.0.1:4662";
const LABEL = process.env.ORD35_SHOTS_LABEL || "after";
const SHOTS = `test-support/.local/e2e-ord35/${LABEL}`; fs.mkdirSync(SHOTS, { recursive: true });
const R = []; const ok = (l, c, x = "") => R.push([l, !!c, x]);
const PW = "Owner-ORD35-Overview-2026";
let browser;

const adminCookie = (id, role) => `kanaf_admin_access=${jwt.sign({ sub: id, role, type: "access" }, process.env.ADMIN_JWT_SECRET, { expiresIn: "15m" })}`;
async function call(path, cookie) {
  const r = await fetch(B + path, { headers: { Cookie: cookie } });
  let json = {}; try { json = await r.json(); } catch { /* */ }
  return { status: r.status, body: json };
}

/* WCAG: نسبة التباين بين لونين محسوبين (rgb/rgba) */
function lum(rgb) {
  const [r, g, b] = rgb.map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
const parse = (s) => (s.match(/[\d.]+/g) || []).slice(0, 3).map(Number);
const contrast = (a, b) => { const [x, y] = [lum(parse(a)), lum(parse(b))].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

async function shoot(ctxOpts, login, name, dark = false) {
  const ctx = await browser.newContext(ctxOpts);
  const external = [];
  await ctx.route("**/*", (route) => { const u = new URL(route.request().url()); if (u.hostname === "127.0.0.1") return route.continue(); external.push(u.hostname); return route.abort(); });
  await ctx.addInitScript((d) => { try { localStorage.setItem("tanaffus-admin-theme", d ? "dark" : "light"); } catch { /* */ } }, dark);
  const page = await ctx.newPage();
  await page.goto(`${B}/`); await page.fill('input[type="email"]', login.email); await page.fill('input[type="password"]', PW); await page.click('button[type="submit"]');
  await page.waitForTimeout(800);
  await page.goto(`${B}/overview`); await page.waitForSelector(".ov-hero"); await page.waitForTimeout(700);
  await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });
  const info = await page.evaluate(() => {
    const txt = document.body.innerText;
    const bars = [...document.querySelectorAll('svg[role="img"]')].map((s) => {
      const rects = s.querySelectorAll("rect"); const track = rects[0]?.getBoundingClientRect(); const fill = rects[1]?.getBoundingClientRect();
      return { label: s.getAttribute("aria-label"), title: s.querySelector("title")?.textContent || "", track: track ? track.width : 0, fill: fill ? fill.width : 0, fillRight: fill ? Math.round(fill.right) : null, trackRight: track ? Math.round(track.right) : null };
    });
    const nums = [...document.querySelectorAll(".tabular-nums")].map((el) => {
      let bg = "rgba(0, 0, 0, 0)"; let n = el;
      while (n && (bg === "rgba(0, 0, 0, 0)" || bg === "transparent")) { bg = getComputedStyle(n).backgroundColor; n = n.parentElement; }
      return { t: el.textContent, fg: getComputedStyle(el).color, bg };
    });
    return { txt, bars, nums, scrollW: document.documentElement.scrollWidth, innerW: window.innerWidth };
  });
  await ctx.close();
  return { ...info, external };
}

try {
  /* ---------- البذر: مسؤولان (مالك يرى المال، ودعم لا يراه) ---------- */
  const mk = async (name, email, role) => (await query(`INSERT INTO admin_users (name,email,password_hash,role,active) VALUES ($1,$2,$3,$4,true) RETURNING id`, [name, email, await bcrypt.hash(PW, 4), role])).rows[0].id;
  const owner = await mk("المالكة", "owner.o35@kanaf.test", "owner");
  const support = await mk("الدعم", "support.o35@kanaf.test", "support");
  const ownerC = adminCookie(owner, "owner"), supportC = adminCookie(support, "support");

  /* ---------- 1) فارغ ---------- */
  const e = await call("/admin/overview", ownerC);
  ok("SETUP فارغ: لا مدفوعات ولا إشارات", e.status === 200 && e.body.last30Days?.grossRevenue === 0 && (e.body.crisisEventsLast30Days || []).length === 0, JSON.stringify(e.body));

  /* ---------- 2) مأهول ---------- */
  await query(`INSERT INTO subscription_plans (plan_key,name,price_sar,duration_days,display_order) VALUES ('monthly','الباقة الشهرية',29.00,30,1) ON CONFLICT (plan_key) DO NOTHING`);
  const uids = [];
  for (let i = 0; i < 6; i++) uids.push((await query(`INSERT INTO users (name,email,password_hash,email_verified_at,confirmed_adult) VALUES ($1,$2,'x',now(),true) RETURNING id`, [`عضو ${i}`, `m${i}.o35@example.com`])).rows[0].id);
  await query(`UPDATE users SET deleted_at = now() WHERE id = $1`, [uids[5]]);
  for (const u of uids.slice(0, 3)) await query(`INSERT INTO subscriptions (user_id, plan_id, status, started_at, current_period_end) VALUES ($1,'monthly','active',now()-interval '5 days',now()+interval '25 days')`, [u]);
  const pay = (u, amount, status, refunded = 0) => query(`INSERT INTO payments (user_id, invoice_id, amount, status, refunded_amount, captured_at) VALUES ($1, gen_random_uuid(), $2, $3, $4, CASE WHEN $3 = 'failed' THEN NULL ELSE now() - interval '2 days' END)`, [u, amount, status, refunded]);
  for (let i = 0; i < 4; i++) await pay(uids[i % 3], 29, "paid");
  await pay(uids[3], 29, "refunded", 29);
  await pay(uids[4], 99, "partially_refunded", 30);
  await pay(uids[0], 29, "failed"); await pay(uids[1], 29, "failed");
  for (const [src, n] of [["manual_button", 5], ["chat_keyword", 3], ["journal_keyword", 2], ["phq9_item9", 1]])
    for (let i = 0; i < n; i++) await query(`INSERT INTO crisis_trigger_events (trigger_source, occurred_at) VALUES ($1, now() - interval '1 day')`, [src]);

  const p = await call("/admin/overview", ownerC);
  const L = p.body.last30Days || {};
  ok("V0 الخادم: 244 إجمالي، 59 مستردّ، 185 صافي، 2 فاشلة، 5 مستخدمين، 3 فعّالة، 11 إشارة",
    L.grossRevenue === 244 && L.refunds === 59 && L.netRevenue === 185 && L.failedPayments === 2 && p.body.totalUsers === 5 && p.body.activeSubscriptions === 3
    && p.body.crisisEventsLast30Days.reduce((s, r) => s + r.n, 0) === 11, JSON.stringify(p.body));
  /* KANAF-ORD-0052 — المؤشرات */
  await query(`UPDATE users SET created_at = now() - interval '40 days' WHERE id = $1`, [uids[0]]);
  await query(`UPDATE users SET created_at = now() - interval '3 days' WHERE id = ANY($1)`, [uids.slice(1, 3)]);
  await query(`INSERT INTO user_sessions (user_id, token_hash, expires_at, created_at, last_used_at) VALUES ($1,'t1',now()+interval '9 days', now(), NULL), ($1,'t2',now()+interval '9 days', now(), now()), ($2,'t3',now()+interval '9 days', now()-interval '20 days', now()-interval '10 days'), ($3,'t4',now()+interval '9 days', now(), NULL)`, [uids[0], uids[1], uids[5]]);
  await query(`INSERT INTO assistant_daily_total (day, calls) VALUES ((now() AT TIME ZONE 'Asia/Riyadh')::date, 1700), ((now() AT TIME ZONE 'Asia/Riyadh')::date - 1, 40), ((now() AT TIME ZONE 'Asia/Riyadh')::date - 45, 999)`);
  await query(`INSERT INTO contact_messages (name, email, message) VALUES ('سارة', 'c.o52@example.com', 'سؤال')`);
  await query(`INSERT INTO sanad_safety_reports (user_id, reply_text, reply_sha256) VALUES ($1, 'جواب', repeat('a',64))`, [uids[0]]);
  const k = (await call("/admin/overview", ownerC)).body;
  const sum = (a) => a.reduce((x, y) => x + y, 0);
  ok("K1 ثلاثون يوماً متصلة تنتهي باليوم؛ المسجلون بلا المحذوف ولا من سبق الفترة (4)، وسند في أيامه (1740)",
    k.daily?.length === 30 && new Set(k.daily.map((x) => x.day)).size === 30 && sum(k.daily.map((x) => x.signups)) === 4 && k.daily[26].signups === 2 && k.daily[29].sanad === 1700 && k.daily[28].sanad === 40 && sum(k.daily.map((x) => x.sanad)) === 1740, JSON.stringify(k.daily));
  ok("K2 النشطون 7 أيام: مستخدم مرة واحدة ولو بجلستين، بلا القديم ولا المحذوف (1)", k.activeUsersLast7Days === 1, String(k.activeUsersLast7Days));
  ok("K3 الباقات: مجموعها يساوي الاشتراكات الفعّالة", sum(k.activeByPlan.map((x) => x.n)) === k.activeSubscriptions && k.activeByPlan[0].name === "الباقة الشهرية" && k.newSubscriptionsLast30Days === 3, JSON.stringify(k.activeByPlan));
  ok("K4 سند اليوم من الحدّ الساري (1700 من 2000)، وبلاغ مفتوح واحد للمالك", k.sanadToday.calls === 1700 && k.sanadToday.cap === 2000 && k.openSanadReports === 1, JSON.stringify(k.sanadToday));
  ok("K5 صافي الأيام يجمع إلى صافي الفترة (185)", k.dailyNetRevenue.length === 30 && sum(k.dailyNetRevenue) === 185, String(sum(k.dailyNetRevenue)));
  const s = await call("/admin/overview", supportC);
  ok("K6 الدعم: لا مال يومياً ولا عدد بلاغات سند في الرد", !("dailyNetRevenue" in s.body) && !("openSanadReports" in s.body) && s.body.daily.length === 30);
  ok("P1 الدعم: الكتلة المالية لا تعبر الشبكة", s.status === 200 && !("last30Days" in s.body), Object.keys(s.body).join(","));

  /* ---------- الواجهة ---------- */
  if (!chromium) {
    R.push(["SKIP الواجهة: Playwright غير متاح", true, "skip"]);
  } else {
    browser = await chromium.launch();
    // اللقطات «فارغ» تُؤخذ من قاعدة ثانية؟ لا: نفرّغ ونعيد البذر بالترتيب أدناه.
    const desk = { viewport: { width: 1280, height: 860 }, deviceScaleFactor: 1, locale: "ar" };
    const mob = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, locale: "ar", isMobile: true, hasTouch: true };
    const own = { email: "owner.o35@kanaf.test" }, sup = { email: "support.o35@kanaf.test" };

    const dP = await shoot(desk, own, "desktop-populated");
    const mP = await shoot(mob, own, "mobile-populated");
    const kP = await shoot(desk, own, "desktop-populated-dark", true);
    const sP = await shoot(desk, sup, "desktop-support-no-revenue");

    const bar = (info, prefix) => info.bars.find((b) => (b.label || "").startsWith(prefix));
    const ratio = (b) => (b && b.track ? b.fill / b.track : -1);
    const near = (a, b) => Math.abs(a - b) <= 0.02;
    const g = bar(dP, "الإجمالي"), r = bar(dP, "المستردّ"), n = bar(dP, "الصافي");
    ok("V1 أشرطة المال على مقياس واحد: الإجمالي 100%، المستردّ 59/244، الصافي 185/244",
      near(ratio(g), 1) && near(ratio(r), 59 / 244) && near(ratio(n), 185 / 244), [ratio(g), ratio(r), ratio(n)].map((x) => x.toFixed(3)).join(","));
    const cm = bar(dP, "زر «أحتاج مساعدة عاجلة»"), cc = bar(dP, "عبارة في سند"), cj = bar(dP, "عبارة في اليوميات"), cq = bar(dP, "مقياس PHQ-9 (البند 9)");
    ok("V2 أشرطة المصادر على مقياس أكبرها: 5/5، 3/5، 2/5، 1/5",
      near(ratio(cm), 1) && near(ratio(cc), 0.6) && near(ratio(cj), 0.4) && near(ratio(cq), 0.2), [cm, cc, cj, cq].map((b) => ratio(b).toFixed(3)).join(","));
    const order = dP.bars.filter((b) => !/^(الإجمالي|المستردّ|الصافي|الباقة)/.test(b.label || "")).map((b) => b.label.split(":")[0]);
    ok("V3 المصادر بالأكثر أولاً", JSON.stringify(order) === JSON.stringify(["زر «أحتاج مساعدة عاجلة»", "عبارة في سند", "عبارة في اليوميات", "مقياس PHQ-9 (البند 9)"]), JSON.stringify(order));
    ok("V4 كل شريط يحمل <title> بالرقم نفسه (المرور بالمؤشر وقارئ الشاشة)", dP.bars.length === 8 && dP.bars.every((b) => b.title && b.title === b.label), String(dP.bars.length));
    ok("V5 الأشرطة تبدأ من اليمين (RTL)", dP.bars.every((b) => b.fillRight === b.trackRight), JSON.stringify(dP.bars.map((b) => [b.fillRight, b.trackRight])));
    ok("V6 الأرقام المعروضة هي أرقام الخادم", ["244 ر.س", "− 59 ر.س", "185 ر.س"].every((t) => dP.txt.includes(t)) && /إجمالي المستخدمين\s*5/.test(dP.txt) && /اشتراكات فعّالة\s*3/.test(dP.txt) && /إشارات أزمة \(30 يوماً\)\s*11/.test(dP.txt) && /مدفوعات فاشلة\s*2/.test(dP.txt));

    const keep = ["الأرقام محسوبة لحظة فتح الصفحة.", "بتوقيت Asia/Riyadh — لا بتوقيت الخادم.", "عدد فقط. لا هوية ولا نص، ولا مسار في اللوحة يصل إلى التفاصيل.", "حسب أحدث اشتراك لكل مستخدم", "مجمّعة بلا هوية"];
    ok("T1 التحذيرات الخمسة باقية حرفياً", keep.every((k) => dP.txt.includes(k)), keep.filter((k) => !dP.txt.includes(k)).join(" | "));
    ok("K7 الواجهة: ترحيب باسم المسؤول، وما ينتظره بالعدد، واستخدام سند من الحدّ، والحالة نصّاً",
      dP.txt.includes("المالكة") && /1\s*رسائل غير مقروءة/.test(dP.txt) && /1\s*بلاغات سند لم تُراجَع/.test(dP.txt) && /1,700\s*من 2,000/.test(dP.txt) && dP.txt.includes("اقترب من الحد · 85%"));
    ok("K8 الدعم: لا «صافي الإيراد» في مقاييس الحركة، ولا رابط بلاغات سند", !sP.txt.includes("صافي الإيراد") && !sP.txt.includes("بلاغات سند لم تُراجَع") && dP.txt.includes("صافي الإيراد"));
    ok("P2 الدعم: لا بطاقة إيراد ولا شريط مالي", !sP.txt.includes("الإيراد — آخر 30 يوماً") && !sP.bars.some((b) => /^(الإجمالي|المستردّ|الصافي)/.test(b.label || "")) && sP.bars.length === 5);
    ok("M1 الجوال 390: لا تمرير أفقي", mP.scrollW <= mP.innerW, `${mP.scrollW} > ${mP.innerW}`);
    ok("M2 لا طلب يغادر الجهاز (لا مكتبة رسوم ولا خطّ خارجي)", [dP, mP, kP, sP].every((x) => x.external.length === 0), [...new Set([dP, mP, kP, sP].flatMap((x) => x.external))].join(","));
    const low = [...dP.nums.map((x) => ({ ...x, mode: "light" })), ...kP.nums.map((x) => ({ ...x, mode: "dark" }))].filter((x) => contrast(x.fg, x.bg) < 4.5);
    ok("C1 تباين كل رقم ≥ 4.5:1 على خلفيته (فاتح وداكن)", dP.nums.length > 0 && kP.nums.length > 0 && low.length === 0, JSON.stringify(low.slice(0, 3)));

    /* ---------- فارغ: نُفرغ المال والإشارات ونعيد اللقطات ---------- */
    await query(`DELETE FROM payments`); await query(`DELETE FROM crisis_trigger_events`);
    const dE = await shoot(desk, own, "desktop-empty");
    const mE = await shoot(mob, own, "mobile-empty");
    ok("E1 فارغ: نصّ صريح للإيراد وللإشارات، ولا شريط", dE.txt.includes("لا مدفوعات محصّلة في آخر 30 يوماً.") && dE.txt.includes("لا إشارات في آخر 30 يوماً.") && dE.bars.every((b) => (b.label || "").startsWith("الباقة")));
    ok("E2 فارغ: التحذيرات باقية", keep.every((k) => dE.txt.includes(k)));
    ok("E3 فارغ على الجوال: لا تمرير أفقي", mE.scrollW <= mE.innerW, `${mE.scrollW}`);
  }
} catch (err) {
  ok("!! توقّف: " + String(err && err.stack || err).split("\n").slice(0, 3).join(" / "), false);
} finally {
  if (browser) await browser.close();
  console.log = rl;
  for (const [l, c, x] of R) console.log(`${x === "skip" ? "SKIP" : c ? "PASS" : "FAIL"}  ${l}${!c && x ? "  (" + x + ")" : ""}`);
  const f = R.filter((r) => !r[1]).length;
  console.log(`\n${R.length - f}/${R.length} passed`);
  await pool.end().catch(() => {});
  process.exit(f ? 1 : 0);
}

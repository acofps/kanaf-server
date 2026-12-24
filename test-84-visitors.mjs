import { requireDedicatedDatabase } from "./test-support/guard.mjs"; // يجب أن يبقى أول استيراد
/** KANAF-ORD-0061 — زوار الموقع: التصنيف، والنبضة العامة، والأعداد في اللوحة، والخصوصية. */
requireDedicatedDatabase(import.meta.url);
import fs from "node:fs";
import crypto from "node:crypto";
process.env.PORT = "4684"; process.env.SKIP_PDF_BOOT_CHECK = "1"; process.env.ALLOWED_ORIGINS = "http://127.0.0.1:4684";
await import("./index.js");
const { query, pool } = await import("./db/pool.js");
const { recordVisit, purgeOldVisits } = await import("./visits/visits.js");
const { deviceOf, sourceOf, countryOf, isBot } = await import("./visits/classify.js");
const jwt = (await import("jsonwebtoken")).default;
await new Promise((r) => setTimeout(r, 300));
const R = []; const ok = (l, c, x = "") => R.push([l, !!c, x]);
const B = "http://127.0.0.1:4684";
const UA = {
  iphone: "Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 Version/19.0 Mobile/15E148 Safari/604.1",
  ipad: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/19.0 Safari/605.1.15",
  android: "Mozilla/5.0 (Linux; Android 16; SM-S938B) AppleWebKit/537.36 Chrome/150.0 Mobile Safari/537.36",
  windows: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/150.0 Safari/537.36",
};
const id = () => crypto.randomBytes(16).toString("hex");
const hit = (body, { ua = UA.iphone, origin = "https://tanfs.net", method = "POST", headers = {} } = {}) => fetch(`${B}/api/public/visit`, { method, headers: { "Content-Type": "application/json", "User-Agent": ua, ...(origin ? { Origin: origin } : {}), ...headers }, ...(method === "POST" ? { body: JSON.stringify(body) } : {}) });
const { rows: [adm] } = await query(`INSERT INTO admin_users (name,email,password_hash,role) VALUES ('v','v84@kanaf.test','x','owner') RETURNING id`);
const cookie = `kanaf_admin_access=${jwt.sign({ sub: adm.id, role: "owner", type: "access" }, process.env.ADMIN_JWT_SECRET, { expiresIn: "15m" })}`;
const get = async (p) => { const r = await fetch(B + p, { headers: { Cookie: cookie } }); return { status: r.status, b: await r.json() }; };
const n = (rows, k) => rows.find((r) => r.key === k)?.n || 0;

/* التصنيف */
const dv = (u, t) => Object.values(deviceOf(u, t)).join("/");
ok("C1 الأجهزة: آيفون، وآيباد يعرّف نفسه ماك، وأندرويد، ويندوز، وماك", dv(UA.iphone) === "phone/ios" && dv(UA.ipad, 5) === "tablet/ios" && dv(UA.ipad, 0) === "desktop/mac" && dv(UA.android) === "phone/android" && dv(UA.windows) === "desktop/windows");
const S = [[{ referrer: "www.google.com.sa" }, "google"], [{ referrer: "t.co" }, "x"], [{ referrer: "com.whatsapp" }, "whatsapp"], [{ referrer: "mail.google.com" }, "email"], [{ referrer: "gemini.google.com" }, "ai"],
  [{ referrer: "www.bing.com" }, "bing"], [{ referrer: "", ua: `${UA.iphone} Snapchat/13.0` }, "snapchat"], [{ utm: "WhatsApp", referrer: "www.google.com" }, "whatsapp"], [{ utm: "ramadan-2027" }, "utm:ramadan-2027"], [{ click: "ScCid" }, "snapchat"],
  [{ click: "gclid", referrer: "www.google.com" }, "google_ads"], [{ referrer: "example.org" }, "site:example.org"], [{ referrer: "acofps.com" }, "academy"], [{ referrer: "api.moyasar.com" }, "direct"], [{ referrer: "app.tanfs.net" }, "direct"],
  [{ referrer: "accounts.google.com" }, "direct"], [{}, "direct"], [{ referrer: "<script>" }, "direct"], [{ utm: "<b>" }, "direct"], [{ referrer: "notgoogle.com" }, "site:notgoogle.com"]];
const badS = S.filter(([i, e]) => sourceOf(i) !== e).map(([i, e]) => `${JSON.stringify(i)}→${sourceOf(i)}≠${e}`);
ok("C2 جهة القدوم: وسم الرابط ثم الإعلان ثم التطبيق ثم الموقع المحيل، والدفع والدخول ليسا جهة", badS.length === 0, badS.join(" | "));
ok("C3 الدولة: من الشبكة، وإلا من توقيت الجهاز، وغير المعروف يُقال", countryOf("sa", "Europe/Paris") === "SA" && countryOf("", "Asia/Riyadh") === "SA" && countryOf("T1", "Asia/Dubai") === "AE" && countryOf(undefined, "America/Lima") === "XX" && countryOf("XX", "") === "??" && countryOf("", "Etc/UTC") === "??");
ok("C4 الزواحف ليست زواراً", isBot("Mozilla/5.0 (compatible; Googlebot/2.1)") && isBot("") && !isBot(UA.iphone) && !isBot(UA.android));

/* النبضة */
const a = id();
const r1 = await hit({ id: a, page: "home", tz: "Asia/Riyadh", ref: "www.google.com" });
await hit({ id: a, page: "tools", tz: "Asia/Riyadh" }); await hit({ id: a, page: "tools", tz: "Asia/Riyadh" });
await hit({ id: id(), page: "chat", tz: "Asia/Dubai", utm: "whatsapp", installed: true }, { ua: UA.android });
await hit({ id: id(), page: "plans" }, { ua: UA.windows, headers: { "CF-IPCountry": "EG" }, origin: "https://app.tanfs.net" });
ok("V1 نبضة ← 204 بترويسة الأصل وبلا كعكة", r1.status === 204 && r1.headers.get("access-control-allow-origin") === "https://tanfs.net" && !r1.headers.get("set-cookie") && !r1.headers.get("access-control-allow-credentials"));
const pre = await hit(null, { method: "OPTIONS" });
ok("V2 الطلب التمهيدي يُجاب", pre.status === 204 && pre.headers.get("access-control-allow-headers") === "Content-Type");
const refused = [await hit({ id: id(), page: "home" }, { origin: "https://evil.example" }), await hit({ id: id(), page: "home" }, { origin: null }), await hit({ id: "x", page: "home" }), await hit({ id: id(), page: "safety-plan" }), await hit({ id: id(), page: "home" }, { ua: "Googlebot/2.1" })].map((r) => r.status);
const L = (await get("/admin/visitors/live")).b;
ok("V3 أصل غريب 403، ومعرّف أو قسم غير معلن 400، والزاحف لا يُعدّ", refused.join() === "403,403,400,400,204" && L.now === 3 && L.today === 3, `${refused} ${JSON.stringify(L)}`);
const N = (await get("/admin/visitors?period=now")).b; const T = (await get("/admin/visitors?period=today")).b;
ok("V4 «الآن»: كل زائر مرة، في قسمه الحالي", N.visitors === 3 && n(N.pages, "tools") === 1 && n(N.pages, "home") === 0 && n(N.pages, "chat") === 1, JSON.stringify(N.pages));
ok("V5 اليوم: الأجهزة والأنظمة والدول والمصادر وطريقة الفتح", n(T.device, "phone") === 2 && n(T.device, "desktop") === 1 && n(T.os, "ios") === 1 && n(T.os, "android") === 1 && n(T.country, "SA") === 1 && n(T.country, "AE") === 1 && n(T.country, "EG") === 1
  && n(T.source, "google") === 1 && n(T.source, "whatsapp") === 1 && n(T.source, "direct") === 1 && n(T.opened, "installed") === 1, JSON.stringify(T));
ok("V6 مرات الفتح تُعدّ عند تغيير القسم لا مع كل نبضة", n(T.pages, "home") === 1 && n(T.pages, "tools") === 1, JSON.stringify(T.pages));
ok("V7 بلا تسجيل دخول إلى اللوحة: 401", (await fetch(`${B}/admin/visitors/live`)).status === 401 && (await fetch(`${B}/admin/visitors`)).status === 401);

/* الأيام والساعات ومدة التصفح، بتوقيت الرياض */
await query(`TRUNCATE site_visitors, site_visit_hours, site_page_views`);
const base = { page: "home", device: "phone", os: "ios", opened: "browser", country: "SA", source: "direct" };
const y = new Date(Date.now() - 3 * 864e5); y.setUTCHours(18, 58, 30, 0); // 9:58 مساءً في الرياض قبل ثلاثة أيام
const v = id(); const at = (s) => new Date(+y + s * 1000);
await recordVisit({ vid: v, ...base }, at(0)); await recordVisit({ vid: v, ...base }, at(60)); await recordVisit({ vid: v, ...base, source: "snapchat" }, at(120)); await recordVisit({ vid: v, ...base, source: "x" }, at(4000));
await recordVisit({ vid: id(), ...base }, at(30));
const W = (await get("/admin/visitors?period=7")).b; const hr = (h) => W.hours.find((x) => x.hour === h).visitors;
ok("D1 الساعة: الزائر مرة واحدة في كل ساعة حضرها", hr(21) === 2 && hr(22) === 1 && hr(23) === 1 && W.hours.length === 24, JSON.stringify(W.hours.slice(20)));
ok("D2 اليوم: زائران لا خمس نبضات، والأيام السبعة كاملة بأصفارها", W.visitors === 2 && W.daily.length === 7 && W.daily[3].visitors === 2 && W.daily.filter((x) => x.visitors === 0).length === 6 && W.live.now === 0, JSON.stringify(W.daily));
const { rows: [vr] } = await query(`SELECT active_seconds, source FROM site_visitors WHERE vid=$1`, [v]);
ok("D3 المدة تجمع المتصل وحده (120 ثانية لا ساعة)، وأول جهة معروفة تثبت", vr.active_seconds === 120 && vr.source === "snapchat", JSON.stringify(vr));
const e = new Date(Date.now() - 2 * 864e5); e.setUTCHours(21, 30, 0, 0); // 12:30 بعد منتصف الليل في الرياض ← اليوم التالي
await recordVisit({ vid: id(), ...base }, e);
const { rows: [ed] } = await query(`SELECT to_char(day,'YYYY-MM-DD') AS d FROM site_visitors WHERE first_seen=$1`, [e]);
ok("D4 ما بعد منتصف الليل في الرياض يوم جديد", ed.d === new Date(+e + 3 * 36e5).toISOString().slice(0, 10) && ed.d !== e.toISOString().slice(0, 10), ed.d);
const same = id(); const t0 = new Date(); await Promise.all(Array.from({ length: 12 }, () => recordVisit({ vid: same, ...base }, t0)));
ok("D5 نبضات متزامنة للزائر نفسه: صف واحد وفتحة واحدة", (await get("/admin/visitors?period=today")).b.visitors === 1 && n((await get("/admin/visitors?period=today")).b.pages, "home") === 1);
await recordVisit({ vid: id(), ...base }, new Date(Date.now() - 181 * 864e5)); await purgeOldVisits();
ok("D6 ما تجاوز 180 يوماً يُحذف من الجداول الثلاثة", (await query(`SELECT (SELECT count(*) FROM site_visitors WHERE day < current_date - 179) + (SELECT count(*) FROM site_visit_hours WHERE day < current_date - 179) + (SELECT count(*) FROM site_page_views WHERE day < current_date - 179) AS n`)).rows[0].n === "0");

/* الخصوصية */
const { rows: cols } = await query(`SELECT column_name FROM information_schema.columns WHERE table_name IN ('site_visitors','site_visit_hours','site_page_views')`);
ok("P1 لا عمود لحساب ولا بريد ولا عنوان IP", !cols.some((c) => /user|email|ip$|phone|name$|agent/.test(c.column_name)), cols.map((c) => c.column_name).join());
const SQL = fs.readFileSync("db/migrations/047_site_visits.sql", "utf8"); const OLD = "- بيانات تقنية: سجلّات تشغيل محدودة للأمان ومعالجة الأعطال.";
const set = (k, val) => query(`INSERT INTO app_settings (key, value, category, description) VALUES ($1, $2::jsonb, 'general', 'x') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [k, JSON.stringify(val)]);
const read = async (k) => (await query(`SELECT value #>> '{}' AS v FROM app_settings WHERE key=$1`, [k])).rows[0].v;
await set("privacy_text", `## أ\n\n${OLD}\n\n## ب`); await set("privacy_text_updated_at", "2026-12-23T07:00:00.000Z");
await query(SQL); const p1 = await read("privacy_text"); const s1 = await read("privacy_text_updated_at"); await query(SQL);
ok("P2 سياسة الخصوصية تذكر الإحصاءات مرة واحدة، وبقية النص كما هو، ويتغيّر تاريخها", p1.startsWith(`## أ\n\n${OLD}\n- إحصاءات زيارات الموقع: `) && p1.endsWith("\n\n## ب") && s1 > "2026-12-24" && (await read("privacy_text")) === p1);
await set("privacy_text", "## نص آخر"); await set("privacy_text_updated_at", "2026-12-23T07:00:00.000Z"); await query(SQL);
ok("P3 نص بلا ذلك السطر لا يُمسّ", (await read("privacy_text")) === "## نص آخر" && (await read("privacy_text_updated_at")) === "2026-12-23T07:00:00.000Z");
await query(`DELETE FROM app_settings WHERE key LIKE 'privacy_text%'`);

for (const [l, p, x] of R) console.log(`${p ? "PASS" : "FAIL"}  ${l}${p ? "" : "  → " + x}`);
const bad = R.filter((r) => !r[1]).length; console.log(`\n${R.length - bad}/${R.length} passed`);
await pool.end(); process.exit(bad ? 1 : 0);

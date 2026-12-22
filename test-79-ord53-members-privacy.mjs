import { requireDedicatedDatabase } from "./test-support/guard.mjs"; // يجب أن يبقى أول استيراد
/**
 * KANAF-ORD-0053 §1–§3 — صفحة المستخدمين وملف العضو.
 *  G) مجموعات الأعضاء: منفصلة ومجموعها الإجمالي، وعدد كل مربع = عدد القائمة بفلتره = عدد مستلمي المراسلة به.
 *  P) 🔴 لا مسار إداري يقرأ متابعة العضو: المسار 404 للمالك، ولا استعلام في admin/ يقرأ daily_logs أو screenings
 *     لعضو، ولا صلاحية باسمه، ولا وجود لخطته في ملفه.
 *  S) بلا اشتراك ← subscription_status فارغ لا active.   L) تفعيل البريد (جلسة حقيقية) يسجّل آخر دخول.
 */
requireDedicatedDatabase(import.meta.url);
import fs from "node:fs";
import bcrypt from "bcrypt";
import jwt from "jsonwebtoken";
process.env.PORT = "4679"; process.env.SKIP_PDF_BOOT_CHECK = "1";
const logs = []; const rl = console.log; console.log = (...a) => logs.push(a.join(" ")); console.error = console.log; console.warn = console.log;
await import("./index.js");
const { query, pool } = await import("./db/pool.js");
const { issueCode } = await import("./auth/codes.js");
await new Promise((r) => setTimeout(r, 300));
const B = "http://127.0.0.1:4679";
const R = []; const ok = (l, c, x = "") => R.push([l, !!c, x]);
let cookie = "";
const call = async (m, p, body) => { const r = await fetch(B + p, { method: m, headers: { "Content-Type": "application/json", Cookie: cookie }, body: body ? JSON.stringify(body) : undefined }); let j = {}; try { j = await r.json(); } catch {} return { status: r.status, body: j }; };
try {
  const { rows: [o] } = await query(`INSERT INTO admin_users (name,email,password_hash,role) VALUES ('مالك','own79@kanaf.test','x','owner') RETURNING id`);
  cookie = `kanaf_admin_access=${jwt.sign({ sub: o.id, role: "owner", type: "access" }, process.env.ADMIN_JWT_SECRET, { expiresIn: "15m" })}`;
  const hash = await bcrypt.hash("Kanaf-Test-2026-a", 4);
  const mk = async (tag, { verified = true, sub, suspended, deleted } = {}) => {
    const { rows: [u] } = await query(`INSERT INTO users (name,email,password_hash,confirmed_adult,email_verified_at,deleted_at) VALUES ($1,$2,$3,true,$4,$5) RETURNING id,email`, [tag, `${tag}.o53@kanaf.test`, hash, verified ? new Date() : null, deleted ? new Date() : null]);
    if (sub) await query(`INSERT INTO subscriptions (user_id,plan_id,status,started_at,current_period_end) VALUES ($1,'monthly','active',now()-interval '40 days',now()+($2)::interval)`, [u.id, sub]);
    if (suspended) await query(`INSERT INTO user_auth_state (user_id, suspended_at) VALUES ($1, now())`, [u.id]);
    return u;
  };
  const sub1 = await mk("sub1", { sub: "9 days" }); await mk("sub2", { sub: "20 days" });
  await mk("expired", { sub: "-2 days" }); const free = await mk("free"); await mk("free2");
  const unv = await mk("unv", { verified: false });
  await mk("susp", { suspended: true }); await mk("susp-sub", { suspended: true, sub: "9 days" });
  await mk("gone", { deleted: true });

  const g = (await call("GET", "/admin/users")).body.groups;
  ok("G1 المجموعات: 8 = 2 مشترك + 3 غير مشترك (منهم المنتهي) + 1 لم يفعّل + 2 موقوف؛ والمحذوف خارجها",
    g?.all === 8 && g.subscribers === 2 && g.non_subscribers === 3 && g.unverified === 1 && g.suspended === 2, JSON.stringify(g));
  ok("G2 منفصلة: مجموعها الإجمالي", g.subscribers + g.non_subscribers + g.unverified + g.suspended === g.all);
  const F = { all: "", subscribers: "status=active&subscription=active", non_subscribers: "status=active&subscription=none", unverified: "status=pending_verification", suspended: "status=suspended" };
  const rowsOf = {}; for (const [k, q] of Object.entries(F)) { const l = await call("GET", `/admin/users?${q}`), rec = await call("GET", `/admin/users/recipients?${q}`); rowsOf[k] = [g[k], l.body.total, rec.body.count ?? rec.body.userIds?.length]; }
  ok("G3 🔴 عدد كل مربع = عدد القائمة بفلتره = عدد مستلمي المراسلة", Object.values(rowsOf).every(([a, b, c]) => a === b && b === c), JSON.stringify(rowsOf));
  const filtered = (await call("GET", "/admin/users?status=suspended")).body.groups;
  ok("G4 الأعداد لا تتغيّر بالفلتر", JSON.stringify(filtered) === JSON.stringify(g));

  await query(`INSERT INTO daily_logs (user_id, logged_on, mood, sleep, energy) VALUES ($1, current_date, 2, 3, 4)`, [free.id]);
  const s = await call("GET", `/admin/users/${free.id}/sensitive`);
  ok("P1 🔴 مسار المتابعة اليومية محذوف: 404 حتى للمالك", s.status === 404 && !("logs" in s.body), String(s.status));
  const strip = (t) => t.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*(\/\/|--).*$/gm, "");
  const readers = fs.readdirSync("admin").filter((f) => f.endsWith(".js")).filter((f) => /\b(FROM|JOIN)\s+(daily_logs|screenings|user_plans|user_notebook_entries|user_cbt_sessions)\b/i.test(strip(fs.readFileSync(`admin/${f}`, "utf8"))));
  ok("P2 🔴 لا استعلام في admin/ يقرأ اليوميات أو المقاييس أو الخطط أو الدفاتر أو جلسات الأدوات", readers.length === 0, readers.join(","));
  const me = await call("GET", "/admin/auth/me");
  ok("P3 لا صلاحية users:view_sensitive لأي دور", !JSON.stringify(me.body).includes("view_sensitive") && !fs.readFileSync("admin/permissions.js", "utf8").includes("view_sensitive"));
  const d = (await call("GET", `/admin/users/${free.id}`)).body;
  ok("P4 ملف العضو بلا وجود خطته ولا درجاته", !("has_active_plan" in d) && !("mood" in d));

  ok("S1 🔴 بلا اشتراك ← الحالة فارغة لا active", d.subscription_status === null && d.subscription_plan_name === null, JSON.stringify(d.subscription_status));
  const d1 = (await call("GET", `/admin/users/${sub1.id}`)).body;
  ok("S2 المشترك: نشط باسم الباقة", d1.subscription_status === "active" && d1.subscription_plan_name === "الباقة الشهرية", JSON.stringify([d1.subscription_status, d1.subscription_plan_name]));

  const { code } = await issueCode(unv.email, "signup");
  const v = await call("POST", "/api/auth/verify-email", { email: unv.email, code, password: "Kanaf-Test-2026-a" });
  const { rows: [st] } = await query(`SELECT last_login_at FROM user_auth_state WHERE user_id = $1`, [unv.id]);
  ok("L1 تفعيل البريد يدخل العضو ويسجّل آخر دخول", v.status === 200 && Boolean(v.body.accessToken) && Boolean(st?.last_login_at), `${v.status} ${JSON.stringify(v.body).slice(0, 120)}`);
} catch (e) { ok("!! توقّف: " + String(e.stack || e).slice(0, 400), false); }
console.log = rl; let f = 0;
for (const [l, c, x] of R) { console.log(`${c ? "PASS" : "FAIL"}  ${l}${c ? "" : `  (${x})`}`); if (!c) f++; }
console.log(`\n${R.length - f} passed, ${f} failed`);
await pool.end().catch(() => {}); process.exit(f ? 1 : 0);

import { requireDedicatedDatabase } from "./test-support/guard.mjs"; // يجب أن يبقى أول استيراد
/**
 * KANAF-ORD-0046 — R4: تغيير كلمة مرور مشرف يُنهي جلساته · R3: التعطيل يُبطل روابط الإعداد المعلّقة.
 *  S1 جلسة عاملة ← تُغيَّر كلمة المرور ← الرمز القديم 401 session_expired، و/auth/refresh بالقديم 401 كذلك.
 *  S2 الدخول بالكلمة الجديدة يعمل فوراً، ورمزه الجديد مقبول (ويُجدَّد).
 *  S3 مشرف آخر لم تُمسّ كلمته ← جلسته باقية (لا قطع جماعي).
 *  S4 sessions_valid_from = NULL ← يعمل كما كان، ولو برمز قديم جداً (لا قطع عند النشر).
 *  S5 دعوة غير مستعملة والحساب نشط ← يُعطَّل ← فتح الدعوة لا يفعّله.
 *  S6 رابط استعادة غير مستعمل لحساب عُطِّل ← لا يفعّله.
 *  S7 دعوة جديدة بعد التعطيل ← تفعّل الحساب (السلوك المقصود باقٍ).
 *  S8 استردادان متزامنان للرمز نفسه ← واحد ينجح والآخر يُرفض، بلا 500.
 *  S9 (إضافي) تعطيل واسترداد متزامنان ← لا جمود ولا 500، والحساب ينتهي معطَّلاً في كل ترتيب.
 *  S10 (إضافي، حتمي) التشابك الخطِر مفروضاً: التعطيل يمسك صفّ المشرف ويُبطل الرموز بينما الاسترداد ينتظر.
 * كل البريد هنا @kanaf.test وهمي، وكلمات المرور مختلَقة للاختبار.
 */
requireDedicatedDatabase(import.meta.url);
const express = (await import("express")).default;
const cookieParser = (await import("cookie-parser")).default;
const jwt = (await import("jsonwebtoken")).default;
const bcrypt = (await import("bcrypt")).default;
const { query, pool } = await import("./db/pool.js");
const { adminAccountsRouter } = await import("./admin/accounts.js");
const { adminRouter } = await import("./admin/routes.js");
const { ADMIN_MIN_PASSWORD_LENGTH } = await import("./admin/password-rule.js");
for (const k of ["error", "warn"]) console[k] = () => {};

const R = []; const ok = (l, c, x = "") => R.push([l, !!c, x]);
const app = express(); app.use(express.json()); app.use(cookieParser());
app.use("/admin", adminAccountsRouter); app.use("/admin", adminRouter);
const server = app.listen(4671); const B = "http://127.0.0.1:4671";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const call = async (method, p, { body, cookie = "" } = {}) => {
  const r = await fetch(B + p, { method, headers: { "Content-Type": "application/json", Cookie: cookie }, body: body ? JSON.stringify(body) : undefined });
  const raw = await r.text(); let json = {}; try { json = JSON.parse(raw); } catch { /* */ }
  const set = r.headers.getSetCookie?.() || [];
  const jar = Object.fromEntries(set.map((c) => c.split(";")[0]).map((kv) => [kv.slice(0, kv.indexOf("=")), kv.slice(kv.indexOf("=") + 1)]));
  return { status: r.status, body: json, raw, jar };
};
const brief = (r) => `${r.status} ${r.raw.slice(0, 120)}`;
const accessOf = (jar) => `kanaf_admin_access=${jar.kanaf_admin_access}`;
const refreshOf = (jar) => `kanaf_admin_refresh=${jar.kanaf_admin_refresh}`;
const ownerCookie = (id) => `kanaf_admin_access=${jwt.sign({ sub: id, role: "owner", type: "access" }, process.env.ADMIN_JWT_SECRET, { expiresIn: "15m" })}`;
const tokenOf = (url) => decodeURIComponent(/setup=([^&"]+)/.exec(url)[1]);
const PW1 = "Kanaf-Ord46-Old-" + "x".repeat(ADMIN_MIN_PASSWORD_LENGTH);
const PW2 = "Kanaf-Ord46-New-" + "y".repeat(ADMIN_MIN_PASSWORD_LENGTH);
const hash = (pw) => bcrypt.hash(pw, 4);
const mkAdmin = async (email, pw, { role = "support", active = true } = {}) =>
  (await query(`INSERT INTO admin_users (name,email,password_hash,role,active) VALUES ($1,$2,$3,$4,$5) RETURNING id, sessions_valid_from`,
    [email.split("@")[0], email, await hash(pw), role, active])).rows[0];
const activeOf = async (id) => (await query(`SELECT active FROM admin_users WHERE id = $1`, [id])).rows[0].active;

try {
  const owner = await mkAdmin("owner-o46@kanaf.test", PW1, { role: "owner" });
  const OWN = ownerCookie(owner.id);

  /* ---------- S1 / S2 ---------- */
  console.log("## S1/S2 — تغيير كلمة المرور يُنهي الجلسات القائمة");
  const victim = await mkAdmin("victim-o46@kanaf.test", PW1);
  const l1 = await call("POST", "/admin/auth/login", { body: { email: "victim-o46@kanaf.test", password: PW1 } });
  const oldAccess = accessOf(l1.jar), oldRefresh = refreshOf(l1.jar);
  const me0 = await call("GET", "/admin/auth/me", { cookie: oldAccess });
  const rf0 = await call("POST", "/admin/auth/refresh", { cookie: oldRefresh });
  ok("S1.0 قبل التغيير: الجلسة عاملة (me 200، refresh 200)", l1.status === 200 && me0.status === 200 && rf0.status === 200, `${brief(l1)} | ${brief(me0)} | ${brief(rf0)}`);
  await sleep(1100); // iat بالثواني: يُفصل الدخول عن التغيير بثانية كاملة
  const rs = await call("POST", `/admin/admin-users/${victim.id}/reset-password`, { cookie: OWN, body: { reason: "اختبار R4: استعادة بعد اشتباه" } });
  const acc = await call("POST", "/admin/setup/accept", { body: { token: tokenOf(rs.body.setupUrl), password: PW2 } });
  const cut = (await query(`SELECT sessions_valid_from FROM admin_users WHERE id = $1`, [victim.id])).rows[0].sessions_valid_from;
  ok("S1.1 الاستعادة بالرمز تضبط sessions_valid_from", rs.status === 200 && acc.status === 200 && cut instanceof Date, `${brief(rs)} | ${brief(acc)} | ${cut}`);
  const me1 = await call("GET", "/admin/auth/me", { cookie: oldAccess });
  ok("S1.2 🔴 الرمز القديم بعد التغيير → 401 session_expired", me1.status === 401 && me1.body.error === "session_expired", brief(me1));
  const rf1 = await call("POST", "/admin/auth/refresh", { cookie: oldRefresh });
  ok("S1.3 🔴 /auth/refresh برمز التجديد القديم → 401 session_expired (لا يعود الدخول بالتجديد)", rf1.status === 401 && rf1.body.error === "session_expired" && !rf1.jar.kanaf_admin_access, brief(rf1));
  const lOld = await call("POST", "/admin/auth/login", { body: { email: "victim-o46@kanaf.test", password: PW1 } });
  ok("S1.4 كلمة المرور القديمة لم تعد تُدخل", lOld.status === 401, brief(lOld));
  const l2 = await call("POST", "/admin/auth/login", { body: { email: "victim-o46@kanaf.test", password: PW2 } });
  const me2 = await call("GET", "/admin/auth/me", { cookie: accessOf(l2.jar) });
  const rf2 = await call("POST", "/admin/auth/refresh", { cookie: refreshOf(l2.jar) });
  ok("S2 الدخول بالكلمة الجديدة فوراً: رمزه مقبول (me 200) ويُجدَّد (refresh 200)", l2.status === 200 && me2.status === 200 && rf2.status === 200, `${brief(l2)} | ${brief(me2)} | ${brief(rf2)}`);

  /* ---------- S3 ---------- */
  console.log("## S3 — لا قطع جماعي");
  const other = await mkAdmin("other-o46@kanaf.test", PW1);
  const lo = await call("POST", "/admin/auth/login", { body: { email: "other-o46@kanaf.test", password: PW1 } });
  // تغيير آخر لكلمة مرور victim بعد دخول other — لا يمسّ other
  await sleep(1100);
  const rs3 = await call("POST", `/admin/admin-users/${victim.id}/reset-password`, { cookie: OWN, body: { reason: "اختبار S3" } });
  await call("POST", "/admin/setup/accept", { body: { token: tokenOf(rs3.body.setupUrl), password: PW1 } });
  const meO = await call("GET", "/admin/auth/me", { cookie: accessOf(lo.jar) });
  const rfO = await call("POST", "/admin/auth/refresh", { cookie: refreshOf(lo.jar) });
  const ownerMe = await call("GET", "/admin/auth/me", { cookie: OWN });
  const otherCut = (await query(`SELECT sessions_valid_from FROM admin_users WHERE id = $1`, [other.id])).rows[0].sessions_valid_from;
  ok("S3 مشرف آخر لم تُمسّ كلمته: جلسته عاملة (me 200، refresh 200)، وحدّه NULL، وجلسة المالك عاملة",
    meO.status === 200 && rfO.status === 200 && otherCut === null && ownerMe.status === 200, `${brief(meO)} | ${brief(rfO)} | ${otherCut}`);

  /* ---------- S4 ---------- */
  console.log("## S4 — الحسابات القائمة (NULL) لا تُقطع عند النشر");
  const legacy = await mkAdmin("legacy-o46@kanaf.test", PW1);
  const old = Math.floor(Date.now() / 1000) - 3 * 24 * 3600; // رمز أُصدر قبل ثلاثة أيام
  const oldA = `kanaf_admin_access=${jwt.sign({ sub: legacy.id, role: "support", type: "access", iat: old }, process.env.ADMIN_JWT_SECRET, { expiresIn: 4 * 24 * 3600 })}`;
  const oldR = `kanaf_admin_refresh=${jwt.sign({ sub: legacy.id, role: "support", type: "refresh", iat: old }, process.env.ADMIN_JWT_SECRET, { expiresIn: "7d" })}`;
  const meL = await call("GET", "/admin/auth/me", { cookie: oldA });
  const rfL = await call("POST", "/admin/auth/refresh", { cookie: oldR });
  ok("S4 sessions_valid_from = NULL: رمز دخول وتجديد عمرهما ثلاثة أيام مقبولان كما كان", legacy.sessions_valid_from === null && meL.status === 200 && rfL.status === 200, `${legacy.sessions_valid_from} | ${brief(meL)} | ${brief(rfL)}`);

  /* ---------- S5 ---------- */
  console.log("## S5 — دعوة قديمة لا تنقض التعطيل");
  const inv5 = await call("POST", "/admin/admin-users", { cookie: OWN, body: { name: "مدعو", email: "s5-o46@kanaf.test", role: "support", reason: "اختبار S5" } });
  const id5 = inv5.body.adminUser?.id; const tok5 = tokenOf(inv5.body.setupUrl);
  const on5 = await call("PATCH", `/admin/admin-users/${id5}`, { cookie: OWN, body: { active: true, reason: "تفعيل يدوي قبل قبول الدعوة" } });
  const pending5 = (await query(`SELECT count(*)::int AS n FROM admin_setup_tokens WHERE admin_user_id = $1 AND used_at IS NULL`, [id5])).rows[0].n;
  const off5 = await call("PATCH", `/admin/admin-users/${id5}`, { cookie: OWN, body: { active: false, reason: "تعطيل" } });
  const left5 = (await query(`SELECT count(*)::int AS n FROM admin_setup_tokens WHERE admin_user_id = $1 AND used_at IS NULL`, [id5])).rows[0].n;
  const acc5 = await call("POST", "/admin/setup/accept", { body: { token: tok5, password: PW2 } });
  ok("S5 دعوة صدرت ولم تُستعمل والحساب نشط ← تعطيل ← فتح الدعوة 400، والحساب يبقى معطَّلاً",
    inv5.status === 201 && on5.status === 200 && pending5 === 1 && off5.status === 200 && left5 === 0
      && acc5.status === 400 && acc5.body.error === "invalid_or_expired_token" && (await activeOf(id5)) === false,
    `pending=${pending5} left=${left5} | ${brief(acc5)}`);

  /* ---------- S6 ---------- */
  console.log("## S6 — رابط استعادة لحساب عُطِّل");
  const a6 = await mkAdmin("s6-o46@kanaf.test", PW1);
  const rs6 = await call("POST", `/admin/admin-users/${a6.id}/reset-password`, { cookie: OWN, body: { reason: "اختبار S6" } });
  await call("PATCH", `/admin/admin-users/${a6.id}`, { cookie: OWN, body: { active: false, reason: "تعطيل" } });
  const acc6 = await call("POST", "/admin/setup/accept", { body: { token: tokenOf(rs6.body.setupUrl), password: PW2 } });
  ok("S6 رابط استعادة غير مستعمل لحساب عُطِّل لا يفعّله (والرابط مُبطَل)", rs6.status === 200 && acc6.status === 400 && (await activeOf(a6.id)) === false, brief(acc6));

  /* ---------- S7 ---------- */
  console.log("## S7 — دعوة جديدة بعد التعطيل تفعّل");
  const re7 = await call("POST", `/admin/admin-users/${id5}/resend-invite`, { cookie: OWN, body: { reason: "إعادة دعوة بعد التعطيل" } });
  const acc7 = await call("POST", "/admin/setup/accept", { body: { token: tokenOf(re7.body.setupUrl), password: PW2 } });
  const l7 = await call("POST", "/admin/auth/login", { body: { email: "s5-o46@kanaf.test", password: PW2 } });
  ok("S7 دعوة جديدة صدرت بعد التعطيل ← تُقبل وتفعّل الحساب ويدخل صاحبه", re7.status === 200 && acc7.status === 200 && (await activeOf(id5)) === true && l7.status === 200, `${brief(re7)} | ${brief(acc7)} | ${brief(l7)}`);

  /* ---------- S8 ---------- */
  console.log("## S8 — استردادان متزامنان للرمز نفسه");
  const a8 = await mkAdmin("s8-o46@kanaf.test", PW1);
  const rs8 = await call("POST", `/admin/admin-users/${a8.id}/reset-password`, { cookie: OWN, body: { reason: "اختبار S8" } });
  const t8 = tokenOf(rs8.body.setupUrl);
  const both = await Promise.all([PW2, PW2 + "z"].map((password) => call("POST", "/admin/setup/accept", { body: { token: t8, password } })));
  const st8 = both.map((r) => r.status).sort();
  const used8 = (await query(`SELECT count(*)::int AS n FROM admin_setup_tokens WHERE admin_user_id = $1 AND used_at IS NOT NULL`, [a8.id])).rows[0].n;
  ok("S8 واحد 200 والآخر 400 invalid_or_expired_token، ولا 500 (لا جمود)، والرمز مستعمل مرة",
    JSON.stringify(st8) === "[200,400]" && both.find((r) => r.status === 400).body.error === "invalid_or_expired_token" && used8 === 1,
    both.map(brief).join(" | "));

  /* ---------- S9 (إضافي) ---------- */
  console.log("## S9 — تعطيل واسترداد متزامنان (ترتيب الأقفال)");
  const s9 = [];
  for (let i = 0; i < 5; i++) {
    const inv = await call("POST", "/admin/admin-users", { cookie: OWN, body: { name: `س${i}`, email: `s9-${i}-o46@kanaf.test`, role: "support", reason: "اختبار S9" } });
    const id = inv.body.adminUser.id;
    await call("PATCH", `/admin/admin-users/${id}`, { cookie: OWN, body: { active: true, reason: "تفعيل" } });
    const [a, d] = await Promise.all([
      call("POST", "/admin/setup/accept", { body: { token: tokenOf(inv.body.setupUrl), password: PW2 } }),
      call("PATCH", `/admin/admin-users/${id}`, { cookie: OWN, body: { active: false, reason: "تعطيل متزامن" } }),
    ]);
    s9.push({ accept: a.status, disable: d.status, active: await activeOf(id) });
  }
  console.log("        " + JSON.stringify(s9));
  ok("S9 خمس محاولات: لا 500 في أي منهما، والتعطيل ينجح دائماً، والحساب ينتهي معطَّلاً في كل ترتيب",
    s9.every((x) => x.accept !== 500 && x.disable === 200 && x.active === false && [200, 400].includes(x.accept)), JSON.stringify(s9));

  /* ---------- S10 (إضافي، حتمي) ---------- */
  console.log("## S10 — التشابك الخطِر نفسه، مفروضاً: التعطيل يمسك صفّ المشرف ثم يُبطل الرموز والاسترداد ينتظر");
  {
    const inv = await call("POST", "/admin/admin-users", { cookie: OWN, body: { name: "س10", email: "s10-o46@kanaf.test", role: "support", reason: "اختبار S10" } });
    const id = inv.body.adminUser.id;
    await call("PATCH", `/admin/admin-users/${id}`, { cookie: OWN, body: { active: true, reason: "تفعيل" } });
    const c = await pool.connect();
    let tokUpd = "?", accR;
    try {
      // معاملة «التعطيل» بترتيبها: صفّ المشرف أولاً (كما admin/accounts.js PATCH).
      await c.query("BEGIN");
      await c.query(`SELECT id FROM admin_users WHERE id = $1 FOR UPDATE`, [id]);
      const accP = call("POST", "/admin/setup/accept", { body: { token: tokenOf(inv.body.setupUrl), password: PW2 } });
      await sleep(1500); // الاسترداد بدأ (بعد bcrypt) ووقف عند قفل صفّ المشرف
      await c.query("SET LOCAL lock_timeout = '3s'");
      try {
        await c.query(`UPDATE admin_users SET active = false WHERE id = $1`, [id]);
        await c.query(`UPDATE admin_setup_tokens SET used_at = now() WHERE admin_user_id = $1 AND used_at IS NULL`, [id]);
        tokUpd = "ok";
      } catch (e) { tokUpd = e.code || e.message; }
      await c.query(tokUpd === "ok" ? "COMMIT" : "ROLLBACK");
      accR = await accP;
    } finally { c.release(); }
    ok("S10 الاسترداد لا يمسك قفل الرمز وهو ينتظر صفّ المشرف: إبطال الرموز لا ينتظر (لا جمود)، ثم يُرفض الاسترداد 400 والحساب معطَّل",
      tokUpd === "ok" && accR.status === 400 && accR.body.error === "invalid_or_expired_token" && (await activeOf(id)) === false,
      `tokenUpdate=${tokUpd} | ${brief(accR)}`);
  }
} catch (e) {
  ok("!! stopped: " + (e?.stack || e).toString().split("\n").slice(0, 2).join(" / "), false);
} finally {
  for (const [l, c, x] of R) console.log(`${c ? "PASS" : "FAIL"}  ${l}${!c && x ? "  " + x : ""}`);
  const f = R.filter(([, c]) => !c).length;
  console.log(`\n${R.length - f} passed, ${f} failed`);
  server.close(); await pool.end();
  process.exitCode = f ? 1 : 0;
}

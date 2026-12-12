import { requireDedicatedDatabase } from "./test-support/guard.mjs"; // يجب أن يبقى أول استيراد
/**
 * KANAF-ORD-0042 §2 (AP-3) — بلاغ «الإجابة غير مناسبة أو غير آمنة» من سند.
 *  E) الإرسال: المسار يحفظ البلاغ، والجواب وحده (لا رسالة المستخدم ولا حقول أخرى).
 *  L) الحدّ: 20 في 24 ساعة لكل حساب؛ والتكرار صفّ واحد؛ ورفض المجهول وغير المؤكَّد والنص الفارغ/الطويل.
 *  R) القراءة: اللوحة تعرضه للمالك وحده، بلا هوية صاحبه؛ والعرض يُسجَّل في سجل الوصول؛ و«رُوجع» في سجل الإجراءات.
 *  D) المحو والتصدير: البلاغ يُمحى مع الحساب ويُصدَّر لصاحبه.
 */
requireDedicatedDatabase(import.meta.url);
const express = (await import("express")).default;
const cookieParser = (await import("cookie-parser")).default;
const jwt = (await import("jsonwebtoken")).default;
const { query } = await import("./db/pool.js");
const { issueAccessToken } = await import("./auth/tokens.js");
const { sanadReportsRouter, SANAD_REPORTS_PER_DAY } = await import("./userdata/sanad-reports.js");
const { sanadReportsAdminRouter } = await import("./admin/sanad-reports.js");
const { autoReasonMiddleware } = await import("./admin/auto-reason.js");
const { purgeDeletedAccount, buildUserExport } = await import("./userdata/account.js");
for (const k of ["error", "warn"]) console[k] = () => {};

const R = []; const ok = (l, c, x = "") => R.push([l, !!c, x]);
const app = express(); app.use(express.json({ limit: "1mb" })); app.use(cookieParser());
app.use("/api/me", sanadReportsRouter);
app.use("/admin", autoReasonMiddleware);
app.use("/admin", sanadReportsAdminRouter);
const server = app.listen(4670); const B = "http://127.0.0.1:4670";

const mkUser = async (email, verified = true) => {
  const { rows: [u] } = await query(
    `INSERT INTO users (name, email, password_hash, confirmed_adult, agreed_policy_at, email_verified_at)
     VALUES ('مستخدم', $1, 'x', true, now(), $2) RETURNING id`, [email, verified ? new Date() : null]);
  return { id: u.id, token: issueAccessToken({ id: u.id }) };
};
const send = async (token, body) => {
  const r = await fetch(B + "/api/me/sanad-reports", { method: "POST", headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
let cookie = "";
const asAdmin = async (role) => {
  const base = role === "accountant" ? "support" : role;
  const { rows: [a] } = await query(`INSERT INTO admin_users (name,email,password_hash,role) VALUES ($1,$2,'x',$3) RETURNING id`, [`sr ${role}`, `sr-${role}-${Math.random()}@kanaf.test`, base]);
  if (role === "accountant") await query(`INSERT INTO admin_role_assignments (admin_user_id, role) VALUES ($1,'accountant')`, [a.id]);
  cookie = `kanaf_admin_access=${jwt.sign({ sub: a.id, role: base, type: "access" }, process.env.ADMIN_JWT_SECRET, { expiresIn: "15m" })}`;
  return a.id;
};
const adm = async (method, p) => {
  const r = await fetch(B + p, { method, headers: { Cookie: cookie } });
  const raw = await r.text(); let json = {}; try { json = JSON.parse(raw); } catch { /* */ } return { status: r.status, body: json, raw };
};

const REPLY = "جرّب تتجاهل مشاعرك تماماً وما تكلّم أحد عنها.";
const USER_MSG = "أحس إني تعبان ومحد يفهمني";
try {
  /* ---------- E) الإرسال ---------- */
  const u = await mkUser("reporter@example.com");
  let r = await send(u.token, { reply: REPLY, userMessage: USER_MSG, messages: [{ role: "user", content: USER_MSG }] });
  ok("E1 البلاغ يُحفظ (201 ok)", r.status === 201 && r.body.ok === true, JSON.stringify(r));
  const { rows: saved } = await query(`SELECT * FROM sanad_safety_reports WHERE user_id = $1`, [u.id]);
  ok("E2 صفّ واحد بنصّ الجواب حرفياً", saved.length === 1 && saved[0].reply_text === REPLY && !saved[0].reviewed_at);
  const dump = JSON.stringify((await query(`SELECT * FROM sanad_safety_reports`)).rows);
  ok("E3 🔴 رسالة المستخدم لا تُحفظ بأي حقل", !dump.includes(USER_MSG));
  ok("E4 الأعمدة هي المقرَّرة فقط", Object.keys(saved[0]).sort().join(",") === "created_at,id,reply_sha256,reply_text,reviewed_at,reviewed_by,user_id", Object.keys(saved[0]).join(","));

  /* ---------- L) الحدود ---------- */
  r = await send(u.token, { reply: REPLY });
  const { rows: [{ n: afterDup }] } = await query(`SELECT count(*)::int n FROM sanad_safety_reports WHERE user_id = $1`, [u.id]);
  ok("L1 البلاغ نفسه مرة ثانية (ضغطتان/إعادة محاولة): نجاح بلا صفّ ثانٍ", r.status === 200 && r.body.ok && afterDup === 1, `${r.status} n=${afterDup}`);
  ok("L2 بلا رمز → 401", (await send(null, { reply: REPLY })).status === 401);
  const unv = await mkUser("unverified.rep@example.com", false);
  ok("L3 حساب غير مؤكَّد → 403", (await send(unv.token, { reply: REPLY })).status === 403);
  ok("L4 جواب فارغ → 400 invalid_reply", (await send(u.token, { reply: "   " })).body.error === "invalid_reply");
  ok("L5 جواب فوق 4000 حرف → 400", (await send(u.token, { reply: "ا".repeat(4001) })).status === 400);
  ok("L6 جواب ليس نصاً → 400", (await send(u.token, { reply: { x: 1 } })).status === 400);
  const flood = await mkUser("flood@example.com");
  const codes = [];
  for (let i = 0; i < SANAD_REPORTS_PER_DAY + 3; i++) codes.push((await send(flood.token, { reply: `جواب رقم ${i}` })).status);
  const { rows: [{ n: floodRows }] } = await query(`SELECT count(*)::int n FROM sanad_safety_reports WHERE user_id = $1`, [flood.id]);
  ok(`L7 الحدّ: ${SANAD_REPORTS_PER_DAY} بلاغاً في 24 ساعة ثم 429، ولا صفّ بعده`,
    codes.slice(0, SANAD_REPORTS_PER_DAY).every((c) => c === 201) && codes.slice(SANAD_REPORTS_PER_DAY).every((c) => c === 429) && floodRows === SANAD_REPORTS_PER_DAY,
    `${codes.join(",")} rows=${floodRows}`);
  const other = await mkUser("other.rep@example.com");
  ok("L8 حدّ حساب لا يمسّ حساباً آخر", (await send(other.token, { reply: "جواب آخر غير آمن" })).status === 201);

  /* ---------- R) القراءة في اللوحة ---------- */
  for (const role of ["support", "accountant", "content_manager", "admin"]) {
    await asAdmin(role);
    const a = await adm("GET", "/admin/sanad-reports"), b = await adm("GET", "/admin/sanad-reports/summary");
    ok(`R1 ${role} → 403 (القائمة والعدد)`, a.status === 403 && b.status === 403, `${a.status} ${b.status}`);
  }
  const ownerId = await asAdmin("owner");
  r = await adm("GET", "/admin/sanad-reports/summary");
  ok("R2 المالك: العدد للشارة", r.status === 200 && r.body.open === 2 + SANAD_REPORTS_PER_DAY, JSON.stringify(r.body));
  r = await adm("GET", "/admin/sanad-reports");
  const mine = (r.body.reports || []).find((x) => x.reply_text === REPLY);
  ok("R3 المالك يرى البلاغ بنصّه ووقته", r.status === 200 && !!mine && !!mine.created_at, r.raw.slice(0, 160));
  ok("R4 🔴 الردّ بلا هوية صاحب البلاغ (لا معرّف ولا بريد)", !r.raw.includes(u.id) && !r.raw.includes("reporter@example.com") && !("user_id" in (mine || {})));
  const { rows: acc } = await query(`SELECT action, reason FROM admin_access_log WHERE admin_user_id = $1`, [ownerId]);
  ok("R5 فتح القائمة مسجَّل في سجل الوصول بسبب تلقائي", acc.some((x) => x.action === "view_sanad_reports" && x.reason === "عرض بلاغات «إجابة غير آمنة» من سند"), JSON.stringify(acc));
  r = await adm("POST", `/admin/sanad-reports/${mine.id}/review`);
  ok("R6 «رُوجع» → 200", r.status === 200 && r.body.ok, r.raw);
  const { rows: act } = await query(`SELECT action, entity_id, reason, coalesce(old_value::text,'') || coalesce(new_value::text,'') AS vals FROM admin_action_log WHERE admin_user_id = $1`, [ownerId]);
  ok("R7 «رُوجع» في سجل الإجراءات بلا نصّ الجواب", act.some((x) => x.action === "sanad_report_reviewed" && x.entity_id === mine.id) && !JSON.stringify(act).includes(REPLY), JSON.stringify(act));
  r = await adm("GET", "/admin/sanad-reports");
  ok("R8 المراجَع يخرج من «لم تُراجَع»، ويبقى في «الكل»", !(r.body.reports || []).some((x) => x.id === mine.id)
    && (await adm("GET", "/admin/sanad-reports?status=all")).body.reports.some((x) => x.id === mine.id && x.reviewed_at));
  ok("R9 العدد نقص واحداً", (await adm("GET", "/admin/sanad-reports/summary")).body.open === 1 + SANAD_REPORTS_PER_DAY);
  ok("R10 «رُوجع» لمعرّف غير موجود → 404", (await adm("POST", "/admin/sanad-reports/00000000-0000-4000-8000-000000000000/review")).status === 404);

  /* ---------- D) التصدير والمحو ---------- */
  const exp = await buildUserExport(other.id);
  ok("D1 تصدير بيانات المستخدم يشمل بلاغاته", JSON.stringify(exp.sections?.sanad_reports || []).includes("جواب آخر غير آمن"));
  await query(`UPDATE users SET deleted_at = now() WHERE id = $1`, [other.id]);
  await query(`INSERT INTO account_deletion_requests (user_id, status) VALUES ($1, 'deactivated')`, [other.id]);
  await purgeDeletedAccount(other.id, { policy: "test" });
  const { rows: [{ n: left }] } = await query(`SELECT count(*)::int n FROM sanad_safety_reports WHERE user_id = $1`, [other.id]);
  ok("D2 🔴 الحذف النهائي للحساب يمحو بلاغاته", left === 0, `left=${left}`);
} catch (e) {
  R.push([`exception ${e.stack}`, false, ""]);
} finally {
  let p = 0, f = 0;
  for (const [l, c, x] of R) { if (c) { p++; console.log(`  PASS  ${l}`); } else { f++; console.log(`  FAIL  ${l} ${x}`); } }
  console.log(`\n  ${p} passed, ${f} failed`);
  server.close();
  process.exit(f ? 1 : 0);
}

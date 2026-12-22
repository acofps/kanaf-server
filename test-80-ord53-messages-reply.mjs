import { requireDedicatedDatabase } from "./test-support/guard.mjs"; // يجب أن يبقى أول استيراد
/**
 * اختبارات قبول KANAF-ORD-0053 — صندوق الرسائل والردّ منه، وتصفية بلاغات سند والرسائل المرسلة.
 *  L) القائمة: عدّاد الحالات يعدّ الكل، والبحث والتصفية من الخادم، ومحارف ILIKE حرفية.
 *  R) الردّ يخرج بريداً حقيقياً إلى المرسل وحده، ويُحفظ، وتصير الرسالة «أُجيبت»؛ والفشل لا يغيّر حالتها.
 *  P) الصلاحية من الخادم، وسجل الإجراءات بلا نصّ ولا بريد.
 *  D) محو الحساب يمحو رسائله وردودها، وتصدير بياناته يشملها.
 */
requireDedicatedDatabase(import.meta.url);
const { startSmtpSink, mimeParts } = await import("./test-support/smtp-sink.mjs");
const sink = await startSmtpSink();
const express = (await import("express")).default;
const cookieParser = (await import("cookie-parser")).default;
const jwt = (await import("jsonwebtoken")).default;
const { query, pool } = await import("./db/pool.js");
const { adminRouter } = await import("./admin/routes.js");
const { buildUserExport, purgeDeletedAccount } = await import("./userdata/account.js");

const R = []; const ok = (l, c, x = "") => R.push([l, !!c, x]);
const app = express(); app.use(express.json()); app.use(cookieParser()); app.use("/admin", adminRouter);
const server = app.listen(4680); const B = "http://127.0.0.1:4680";
let cookie;
const as = async (role) => {
  const { rows: [a] } = await query(`INSERT INTO admin_users (name,email,password_hash,role) VALUES ($1,$2,'x',$3) RETURNING id`, [`o53 ${role}`, `o53-${role}@example.test`, role]);
  cookie = `kanaf_admin_access=${jwt.sign({ sub: a.id, role, type: "access" }, process.env.ADMIN_JWT_SECRET, { expiresIn: "15m" })}`;
  return a.id;
};
const call = async (method, path, body) => { const r = await fetch(B + path, { method, headers: { "Content-Type": "application/json", Cookie: cookie }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, body: await r.json().catch(() => ({})) }; };
const add = async (name, email, message, status = "unread") => (await query(`INSERT INTO contact_messages (name,email,message,status) VALUES ($1,$2,$3,$4) RETURNING id`, [name, email, message, status])).rows[0].id;
const statusOf = async (id) => (await query(`SELECT status FROM contact_messages WHERE id=$1`, [id])).rows[0]?.status;

try {
  const { rows: [u] } = await query(`INSERT INTO users (name,email,password_hash,email_verified_at,confirmed_adult,agreed_policy_at) VALUES ('سارة','sara@example.test','x',now(),true,now()) RETURNING id`);
  const m1 = await add("سارة", "Sara@example.test", "دفعت ولم يظهر الاشتراك");
  const m2 = await add("زائر", "guest@example.test", "خصم 50% للطلاب؟");
  await add("نواف", "nawaf@example.test", "شكراً", "read");
  const bad = await add("مزدوج", "a@example.test, b@example.test", "رسالة بعنوانين");
  await query(`INSERT INTO app_settings (key, value, category, label) VALUES ('support_email', '"help@example.test"', 'support', 'x') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`).catch(() => query(`UPDATE app_settings SET value = '"help@example.test"' WHERE key = 'support_email'`));

  await as("support");
  let r = await call("GET", "/admin/messages?status=read");
  ok("L1 التصفية لا تغيّر عدّاد الحالات", r.body.total === 1 && r.body.counts.all === 4 && r.body.counts.unread === 3 && r.body.counts.read === 1, JSON.stringify(r.body.counts));
  r = await call("GET", `/admin/messages?q=${encodeURIComponent("50%")}`);
  ok("L2 «%» في البحث حرف لا بديل", r.body.total === 1 && r.body.messages[0].id === m2, JSON.stringify(r.body.total));
  ok("L3 شارة غير المقروء", (await call("GET", "/admin/messages/summary")).body.unread === 3);
  r = await call("GET", `/admin/messages/${m1}`);
  ok("L4 الرسالة تعرف صاحب البريد المسجّل بلا فرق حالة الأحرف", r.body.member?.id === u.id && r.body.replies.length === 0, JSON.stringify(r.body));
  await query(`INSERT INTO subscriptions (user_id, plan_id, status, started_at, current_period_end) VALUES ($1,'annual','active',now(),now()+interval '300 days')`, [u.id]);
  r = await call("GET", "/admin/messages");
  ok("L6 مشترك السنوية: شارة أولوية ورسالته غير المقروءة أولاً وإن كانت الأقدم", r.body.messages[0].id === m1 && r.body.messages[0].plan?.priority === true && r.body.messages[1].plan === null, JSON.stringify(r.body.messages?.map((x) => x.plan)));
  ok("L5 غير موجودة → 404", (await call("GET", "/admin/messages/00000000-0000-4000-8000-000000000000")).status === 404);

  ok("R1 ردّ فارغ → 400", (await call("POST", `/admin/messages/${m1}/reply`, { body: "   " })).body.error === "reply_required");
  ok("R2 أطول من 5000 → 400", (await call("POST", `/admin/messages/${m1}/reply`, { body: "ا".repeat(5001) })).body.error === "reply_too_long");
  r = await call("POST", `/admin/messages/${bad}/reply`, { body: "ردّ" });
  ok("R3 🔴 عنوانان في حقل البريد → لا بريد لأحد", r.status === 409 && r.body.error === "sender_email_invalid" && sink.inbox.length === 0, JSON.stringify(r));
  r = await call("POST", `/admin/messages/${m1}/reply`, { body: "أهلاً، فعّلنا اشتراكك.\n<b>جرّب</b> الآن." });
  await sink.waitMail(1);
  const mail = sink.inbox[0]; const parts = mimeParts(mail?.data || "\r\n\r\n"); const html = parts.find((p) => p.type === "text/html")?.text || ""; const plain = parts.find((p) => p.type === "text/plain")?.text || "";
  ok("R4 الردّ خرج إلى المرسل وحده", r.status === 200 && mail?.to.length === 1 && /sara@example\.test/i.test(mail.to[0]), JSON.stringify(mail?.to));
  ok("R5 البريد يحمل الردّ والرسالة الأصلية، ووسوم HTML مهرَّبة", plain.includes("فعّلنا اشتراكك") && plain.includes("دفعت ولم يظهر الاشتراك") && html.includes("&lt;b&gt;") && !html.includes("<b>جرّب"));
  ok("R6 Reply-To بريد الدعم لا عنوان الإرسال الآلي", /^Reply-To:.*help@example\.test/im.test(mail?.data || ""));
  ok("R7 الرسالة «أُجيبت» والردّ محفوظ معها باسم كاتبه", (await statusOf(m1)) === "replied" && (r = await call("GET", `/admin/messages/${m1}`)).body.replies[0]?.delivery === "sent" && r.body.replies[0].admin_name === "o53 support");
  r = await call("POST", `/admin/messages/${m1}/reply`, { body: "أهلاً، فعّلنا اشتراكك.\n<b>جرّب</b> الآن." });
  ok("R8 الردّ نفسه مرّة ثانية فوراً لا يُكرَّر", r.status === 409 && r.body.error === "reply_already_sent" && sink.inbox.length === 1);
  sink.ctl.reject = () => true;
  r = await call("POST", `/admin/messages/${m2}/reply`, { body: "نعم فيه خصم" });
  ok("R9 رفض خادم البريد → خطأ واضح، والحالة لا تتغيّر، والنصّ محفوظ «لم يُرسل»", r.status === 502 && r.body.error === "reply_not_sent" && (await statusOf(m2)) === "unread"
    && (await call("GET", `/admin/messages/${m2}`)).body.replies[0]?.delivery === "failed", JSON.stringify(r));
  sink.ctl.reject = null;
  r = await call("POST", `/admin/messages/${m2}/reply`, { body: "نعم فيه خصم" });
  ok("R10 الفاشل يُعاد بالنصّ نفسه فيخرج", r.status === 200 && (await statusOf(m2)) === "replied");

  const { rows: log } = await query(`SELECT * FROM admin_action_log WHERE action = 'message_replied'`);
  ok("P1 سجل الإجراءات: سطر لكل ردّ خرج، بلا نصّ ولا بريد ولا اسم", log.length === 2 && !/اشتراكك|خصم|example\.test|سارة/.test(JSON.stringify(log)), JSON.stringify(log[0]));
  await as("content_manager");
  ok("P2 بلا صلاحية الرسائل → 403 للقراءة والردّ", (await call("GET", `/admin/messages/${m1}`)).status === 403 && (await call("POST", `/admin/messages/${m1}/reply`, { body: "x" })).status === 403);

  const exp = await buildUserExport(u.id);
  ok("D1 تصدير بيانات العضو يشمل رسالته والردّ عليها وحدها", exp.sections.contact_messages.length === 1 && exp.sections.contact_messages[0].replies.length === 1);
  await query(`UPDATE users SET deleted_at = now() WHERE id = $1`, [u.id]);
  await query(`INSERT INTO account_deletion_requests (user_id, status) VALUES ($1, 'deactivated')`, [u.id]);
  await purgeDeletedAccount(u.id, { policy: "test" });
  const { rows: [left] } = await query(`SELECT (SELECT count(*)::int FROM contact_messages WHERE id = $1) AS m, (SELECT count(*)::int FROM contact_message_replies WHERE message_id = $1) AS r, (SELECT count(*)::int FROM contact_messages) AS others`, [m1]);
  ok("D2 🔴 المحو النهائي يمحو رسائله وردودها، ولا يمسّ رسائل غيره", left.m === 0 && left.r === 0 && left.others === 3, JSON.stringify(left));
} catch (e) { ok("بلا استثناء", false, e.stack); }

for (const [l, c, x] of R) console.log(`${c ? "PASS" : "FAIL"}  ${l}${c ? "" : `  → ${x}`}`);
const f = R.filter((x) => !x[1]).length; console.log(`\n${R.length - f} passed, ${f} failed`);
server.close(); sink.close(); await pool.end(); process.exit(f ? 1 : 0);

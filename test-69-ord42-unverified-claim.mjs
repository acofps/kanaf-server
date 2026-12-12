import { requireDedicatedDatabase } from "./test-support/guard.mjs"; // يجب أن يبقى أول استيراد
requireDedicatedDatabase(import.meta.url);
/* ============================================================
   KANAF-ORD-0042 §1 — A1: الاستيلاء على حساب لم يؤكَّد بريده

   الثابت: من يملك الحساب بعد التأكيد هو من أثبت قراءة البريد بالرمز الذي أُرسل مع كلمة
   مروره هو — لا من كتب آخر كلمة مرور.

     س  السيناريو المقيس بخطواته الأربع (يفشل على main).
     خ  الخطأ المطبعي: صاحب البريد نفسه يسجّل ثانيةً بكلمة أخرى فيصل إلى حسابه.
     ك  لا كاشف: ردّ التسجيل ورمز حالته وشكله واحد لبريد جديد/غير مؤكَّد/مؤكَّد، وزمنه مقيس.
     ق  حسابات غير مؤكَّدة من قبل الترحيلة 031 (رموز بلا ربط) — لا قفل ولا ثغرة.

   «الضحية» يستعمل تطبيقاً يرسل كلمة مروره مع الرمز (فرع التطبيق في هذا الأمر). على main
   يُهمَل الحقل الزائد، فالسيناريو يقيس سلوك الخادم وحده.
   ============================================================ */
import express from "express";
import { authRouter } from "./auth/routes.js";
import { query } from "./db/pool.js";

const app = express();
app.set("trust proxy", 1);
app.use(express.json());
app.use("/api/auth", authRouter);
const server = app.listen(4669);
const BASE = "http://127.0.0.1:4669/api/auth";

const sent = [];
const realLog = console.log;
console.log = (...a) => { const l = a.join(" "); if (l.includes("[dev] Would send email")) sent.push(l); };
const out = (s) => realLog(s);

let pass = 0, fail = 0;
function check(label, cond, extra = "") {
  if (cond) { pass++; out(`  PASS  ${label}`); }
  else { fail++; out(`  FAIL  ${label} ${extra}`); }
}

let ipN = 0; // عنوان مختلف لكل طلب: حدّ authLimiter (20/ربع ساعة/عنوان) ليس موضوع هذا الملف
async function call(method, p, body, token) {
  const t0 = performance.now();
  const r = await fetch(BASE + p, {
    method,
    headers: {
      "Content-Type": "application/json", "X-Forwarded-For": `10.42.${(++ipN >> 8) & 255}.${ipN & 255}`,
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let json = {}; try { json = JSON.parse(text); } catch {}
  return { status: r.status, body: json, raw: text, ms: performance.now() - t0 };
}
const post = (p, b, t) => call("POST", p, b, t);

function codeFor(email) {
  const e = [...sent].reverse().find((m) => m.includes(email.toLowerCase()) && /كود تأكيد/.test(m));
  return e ? /كود تأكيد بريدك في تنفس بحرية: (\d{6})/.exec(e)?.[1] : null;
}
const mailCount = (email) => sent.filter((m) => m.includes(email.toLowerCase())).length;
// مهلة الدقيقة بين رمزين ليست موضوع الملف: تُقدَّم الرموز القائمة دقيقتين بدل الانتظار.
const pastCooldown = (email) => query(
  `UPDATE email_verification_codes SET created_at = created_at - interval '2 minutes' WHERE LOWER(email) = $1`, [email.toLowerCase()]);
const reg = (name, email, password) => post("/register", { name, email, password, confirmedAdult: true, agreedPolicy: true });
/* KANAF-ORD-0048 §2: resend-code يردّ ثم يرسل البريد (كي لا يكشف زمنُ البريد أن الحساب غير مؤكَّد)،
   فقراءة الرمز تنتظر وصول رسالته. */
const resendAndWait = async (body) => {
  const n = mailCount(body.email);
  const r = await post("/resend-code", body);
  for (let i = 0; i < 80 && mailCount(body.email) === n; i++) await new Promise((res) => setTimeout(res, 25));
  return r;
};
const brief = (r) => `${r.status} ${r.raw.slice(0, 110)}`;

try {
  /* ---------------- س: السيناريو الأربعة ---------------- */
  out("## س: الاستيلاء");
  const V = "victim.a1@example.com", P_V = "victim-own-pass-42", P_A = "attacker-pass-4242";
  let r = await reg("الضحية", V, P_V);                                     // 1) يسجّل الضحية ولا يؤكّد
  check("س1 الضحية سجّل (201)", r.status === 201, brief(r));
  const c1 = codeFor(V);
  await pastCooldown(V);
  r = await reg("المهاجم", V, P_A);                                        // 2) يسجّل المهاجم بالبريد نفسه
  check("س2 تسجيل المهاجم يردّ 201 كأي تسجيل", r.status === 201, brief(r));
  const c2 = codeFor(V);
  check("س2 وصل الضحيةَ رمزٌ جديد", !!c2 && c2 !== c1, `c1=${!!c1} c2=${!!c2}`);
  const { rows: [afterAtk] } = await query(`SELECT name FROM users WHERE LOWER(email)=$1`, [V]);
  check("س2 تسجيل المهاجم لم يكتب فوق الصف (الاسم باقٍ للضحية)", afterAtk.name === "الضحية", afterAtk.name);

  r = await post("/verify-email", { email: V, code: c2, password: P_V }); // 3) الضحية يؤكّد بالرمز الذي وصله
  out(`        verify(c2 + كلمة الضحية) → ${brief(r)}`);
  const victimSession = r.body.accessToken || null;

  r = await post("/login", { email: V, password: P_A });                   // 4) المهاجم يحاول الدخول
  out(`        login(كلمة المهاجم) → ${brief(r)}`);
  check("س4 المهاجم لا يدخل بكلمة مروره", r.status !== 200 && !r.body.accessToken, brief(r));
  let attackerRead = null;
  if (r.body.accessToken) attackerRead = await call("GET", "/me", null, r.body.accessToken);
  check("س4 المهاجم لا يقرأ حساب الضحية (/me)", !attackerRead || attackerRead.status !== 200,
    attackerRead ? `${attackerRead.status} ${attackerRead.body?.user?.email}` : "");
  check("س3 رمز أُرسل مع كلمة غير كلمة الضحية لا يؤكّد بكلمته (password_mismatch)",
    !victimSession, "verify returned a session");

  // طريق الضحية: رمز جديد مربوط بكلمته (إعادة الإرسال من شاشة الرمز، بكلمة المرور المكتوبة)
  await pastCooldown(V);
  r = await resendAndWait({ email: V, password: P_V });
  check("س5 إعادة الإرسال بكلمة الضحية 200", r.status === 200, brief(r));
  const c3 = codeFor(V);
  r = await post("/verify-email", { email: V, code: c3, password: P_V });
  check("س5 الضحية يؤكّد برمزه وكلمته فيحصل على جلسة", r.status === 200 && !!r.body.accessToken, brief(r));
  r = await post("/login", { email: V, password: P_V });
  check("س5 الضحية يدخل بكلمته بعد التأكيد", r.status === 200, brief(r));
  r = await post("/login", { email: V, password: P_A });
  check("س5 كلمة المهاجم مرفوضة بعد التأكيد (401)", r.status === 401, brief(r));
  check("س5 c2 (رمز المهاجم) لم يعد صالحاً", (await post("/verify-email", { email: V, code: c2, password: P_A })).status === 400);

  /* ---------------- خ: الخطأ المطبعي ---------------- */
  out("## خ: الخطأ المطبعي");
  const O = "typo.owner@example.com", P1 = "first-typo-passw0rd", P2 = "second-real-pass-77";
  r = await reg("صاحب البريد", O, P1);
  check("خ1 التسجيل الأول (كلمة بها خطأ) 201", r.status === 201, brief(r));
  await pastCooldown(O);
  r = await reg("صاحب البريد", O, P2);
  check("خ2 التسجيل الثاني بكلمة أخرى 201", r.status === 201, brief(r));
  r = await post("/verify-email", { email: O, code: codeFor(O), password: P2 });
  check("خ3 يؤكّد بالرمز الأخير وكلمته الثانية فيدخل حسابه", r.status === 200 && !!r.body.accessToken, brief(r));
  r = await post("/login", { email: O, password: P2 });
  check("خ4 الدخول لاحقاً بالكلمة الثانية 200", r.status === 200, brief(r));
  r = await post("/login", { email: O, password: P1 });
  check("خ5 الكلمة الأولى (الخاطئة) لم تعد تعمل", r.status === 401, brief(r));

  // ومن أخطأ كلمته ثم نسي أيّهما: يكفيه رمز جديد بكلمة يختارها الآن (إعادة الإرسال بكلمة).
  const O2 = "typo.resend@example.com", Q1 = "forgotten-pass-111", Q2 = "chosen-now-pass-222";
  await reg("صاحب آخر", O2, Q1); await pastCooldown(O2);
  r = await resendAndWait({ email: O2, password: Q2 });
  r = await post("/verify-email", { email: O2, code: codeFor(O2), password: Q2 });
  check("خ6 إعادة الإرسال بكلمة جديدة توصل صاحب البريد لحسابه", r.status === 200 && !!r.body.accessToken, brief(r));

  /* ---------------- ك: لا كاشف ---------------- */
  out("## ك: لا كاشف");
  const N = 8;
  const fresh = [], unverified = [], verified = [];
  for (let i = 0; i < N; i++) {
    const u = `nx.unv${i}@example.com`, v = `nx.ver${i}@example.com`;
    await reg("موجود", u, "existing-pass-0001"); await pastCooldown(u);
    await reg("مؤكَّد", v, "existing-pass-0002");
    await post("/verify-email", { email: v, code: codeFor(v), password: "existing-pass-0002" });
    await pastCooldown(v); // KANAF-ORD-0048 §2: المؤكَّد صار يمرّ بمهلة الإرسال كغيره — كما يُقدَّم u أعلاه
  }
  for (let i = 0; i < N; i++) {
    fresh.push(await reg("مجرّب", `nx.new${i}@example.com`, "probe-pass-12345"));
    unverified.push(await reg("مجرّب", `nx.unv${i}@example.com`, "probe-pass-12345"));
    verified.push(await reg("مجرّب", `nx.ver${i}@example.com`, "probe-pass-12345"));
  }
  const sig = (r) => `${r.status} ${r.raw} ${Object.keys(r.body).sort().join(",")}`;
  const sigs = new Set([...fresh, ...unverified, ...verified].map(sig));
  check("ك1 ردّ التسجيل واحد (الحالة والنص والمفاتيح) لبريد جديد/غير مؤكَّد/مؤكَّد", sigs.size === 1, [...sigs].join(" | "));
  out(`        الرد الموحَّد: ${[...sigs][0]}`);
  const med = (a) => { const s = a.map((x) => x.ms).sort((x, y) => x - y); return (s[(s.length - 1) >> 1] + s[s.length >> 1]) / 2; };
  const mF = med(fresh), mU = med(unverified), mV = med(verified);
  out(`        زمن التسجيل (وسيط ${N}): جديد ${mF.toFixed(1)}ms · غير مؤكَّد ${mU.toFixed(1)}ms · مؤكَّد ${mV.toFixed(1)}ms`);
  out(`        الفرق: غير مؤكَّد−جديد ${(mU - mF).toFixed(1)}ms · مؤكَّد−جديد ${(mV - mF).toFixed(1)}ms`);
  check("ك2 الزمن مقيس للحالات الثلاث", [mF, mU, mV].every(Number.isFinite));

  // التحقق بلا كلمة مرور: ردّ واحد لبريد مسجَّل وغير مسجَّل، قبل أي بحث
  const a = await post("/verify-email", { email: "nx.unv0@example.com", code: "123456" });
  const b = await post("/verify-email", { email: "never.seen@example.com", code: "123456" });
  check("ك3 verify بلا كلمة: الرد واحد لمسجَّل وغير مسجَّل (password_required)",
    a.status === 400 && a.raw === b.raw && b.body.error === "password_required", `${brief(a)} | ${brief(b)}`);
  // إعادة الإرسال بكلمة: الرد واحد للحالات الثلاث
  for (const e of ["nx.new0@example.com", "nx.unv1@example.com", "nx.ver1@example.com"]) await pastCooldown(e);
  const rs = [];
  for (const e of ["rs.never@example.com", "nx.unv1@example.com", "nx.ver1@example.com"]) rs.push(await post("/resend-code", { email: e, password: "probe-pass-12345" }));
  check("ك4 resend بكلمة: الرد واحد لجديد/غير مؤكَّد/مؤكَّد", new Set(rs.map(sig)).size === 1, rs.map(brief).join(" | "));
  out(`        زمن resend: جديد ${rs[0].ms.toFixed(1)}ms · غير مؤكَّد ${rs[1].ms.toFixed(1)}ms · مؤكَّد ${rs[2].ms.toFixed(1)}ms`);

  /* ---------------- ق: حسابات قائمة قبل 031 ---------------- */
  out("## ق: حسابات غير مؤكَّدة من قبل الترحيلة");
  // (أ) صاحب حساب سجّل قبل النشر، ورمزه الحيّ بلا ربط (كما كُتب قبل 031)
  const L1 = "legacy.owner@example.com", LP = "legacy-owner-pass-1";
  await reg("قديم", L1, LP);
  await query(`UPDATE email_verification_codes SET claim_password_hash = NULL, claim_name = NULL WHERE LOWER(email)=$1`, [L1]);
  r = await post("/verify-email", { email: L1, code: codeFor(L1), password: LP });
  check("ق1 رمز قديم بلا ربط + كلمة الحساب الحالية → يؤكّد (لا قفل)", r.status === 200 && !!r.body.accessToken, brief(r));

  // (ب) حساب هوجم قبل النشر: main كتب كلمة المهاجم فوق الصف، ورمزه الحيّ بلا ربط
  const L2 = "legacy.victim@example.com", LV = "legacy-victim-pass", LA = "legacy-attack-pass";
  await reg("ضحية قديمة", L2, LV);
  await query(`UPDATE users SET password_hash = (SELECT password_hash FROM users WHERE LOWER(email)=$2) WHERE LOWER(email)=$1`, [L2, "nx.unv2@example.com"]);
  await query(`UPDATE email_verification_codes SET claim_password_hash = NULL, claim_name = NULL WHERE LOWER(email)=$1`, [L2]);
  // كلمة الصف الآن هي existing-pass-0001 (تقوم مقام كلمة المهاجم)
  r = await post("/verify-email", { email: L2, code: codeFor(L2), password: LV });
  check("ق2 الضحية القديم لا يؤكّد حساباً كلمته للمهاجم (password_mismatch)", r.status === 400 && r.body.error === "password_mismatch", brief(r));
  await pastCooldown(L2);
  await resendAndWait({ email: L2, password: LV });
  r = await post("/verify-email", { email: L2, code: codeFor(L2), password: LV });
  check("ق3 ...ثم يستردّه برمز جديد بكلمته", r.status === 200 && !!r.body.accessToken, brief(r));
  r = await post("/login", { email: L2, password: "existing-pass-0001" });
  check("ق4 كلمة «المهاجم» القديمة مرفوضة بعد ذلك", r.status === 401, brief(r));

  // (ج) رمز قديم انتهى: الدخول بكلمته → 403 → إعادة إرسال → تأكيد
  const L3 = "legacy.expired@example.com", LE = "legacy-expired-pass";
  await reg("منتهٍ", L3, LE);
  await query(`UPDATE email_verification_codes SET claim_password_hash = NULL, expires_at = now() - interval '1 day', created_at = now() - interval '1 day' WHERE LOWER(email)=$1`, [L3]);
  r = await post("/login", { email: L3, password: LE });
  check("ق5 الدخول قبل التأكيد ما زال 403 email_not_verified", r.status === 403 && r.body.error === "email_not_verified", brief(r));
  await resendAndWait({ email: L3 }); // عميل قديم بلا كلمة: رمز بلا ربط
  r = await post("/verify-email", { email: L3, code: codeFor(L3), password: LE });
  check("ق6 رمز بلا ربط من عميل قديم + كلمة الحساب → يؤكّد", r.status === 200, brief(r));

  // (د) عميل قديم يؤكّد بلا كلمة مرور
  const L4 = "legacy.client@example.com";
  await reg("عميل قديم", L4, "old-client-pass-1");
  r = await post("/verify-email", { email: L4, code: codeFor(L4) });
  check("ق7 عميل قديم بلا كلمة → 400 password_required (والرمز يبقى حيّاً)", r.status === 400 && r.body.error === "password_required", brief(r));
  r = await post("/verify-email", { email: L4, code: codeFor(L4), password: "old-client-pass-1" });
  check("ق8 ...والرمز نفسه يؤكّد حين تصل الكلمة", r.status === 200, brief(r));
} catch (e) {
  fail++; out(`  FAIL  exception ${e.stack}`);
} finally {
  out(`\n  ${pass} passed, ${fail} failed`);
  server.close();
  process.exit(fail ? 1 : 0);
}

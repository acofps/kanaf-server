import { requireDedicatedDatabase } from "./test-support/guard.mjs"; // يجب أن يبقى أول استيراد
/**
 * KANAF-ORD-0048 §2 (A3/A4/A5) — لا يكشف أي مسار مصادقة عام هل البريد مسجَّل.
 *
 * ثلاث فئات لكل عيّنة، كلها بريد وهمي جديد @kanaf.test:
 *   V حساب مؤكَّد · U حساب غير مؤكَّد (مسجَّل ولم يُثبت بريده) · N بريد غير مسجَّل.
 * لكل مسار عام يقبل بريداً بلا مصادقة يُقاس: رمز الحالة، وشكل الرد حرفاً (بلا القيم
 * المتغيّرة طبيعياً: retryAfterSeconds وattemptsLeft تبقى، والمعرّفات لا تظهر)، والزمن
 * (K عيّنات، والوسيط). ويُقاس «التسلسل» حيث يكشف التكرارُ ما لا يكشفه الطلب الواحد
 * (تسجيلان متتاليان، إعادة إرسال مرتين، تسعة إخفاقات دخول، رمز خاطئ بعد طلبه).
 *
 * التأكيدان لكل مسار: (1) الرمز والشكل متطابقان بين V وN وبين U وN في كل خطوة؛
 * (2) |وسيط(V) − وسيط(N)| و|وسيط(U) − وسيط(N)| تحت العتبة THRESH_MS.
 *
 * العتبة 40ms — ولماذا: أصغر عمل حقيقي يمكن أن ينفرد به فرعٌ هنا هو تجزئة bcrypt
 * بكلفة 10 (رمز التحقق، auth/codes.js) وهي ≈ 50–70ms على هذا الجهاز، وإرسال بريد
 * هنا SMTP_DELAY_MS = 300ms (خادم SMTP محلي مؤخَّر يحاكي خادماً حقيقياً). فأي فرع
 * يعمل عملاً لا يعمله الآخر يتجاوز 40ms، وضجيج الوسيط بين فئتين متماثلتين أقل منها
 * بكثير (يُطبع ضجيج N مقابل N في MEASURE للمقارنة).
 *
 * MEASURE في السجل = جدول القياس كما هو (للتقرير: قبل الإصلاح على main، وبعده هنا).
 */
requireDedicatedDatabase(import.meta.url);
process.env.AUTH_RATE_LIMIT_MAX = "1000000"; // حدّ العنوان (20/15د) يُقاس في غير هذا الملف؛ هنا يحجب القياس وحده
const express = (await import("express")).default;
const crypto = (await import("crypto")).default;
const { startSmtpSink, mimeParts } = await import("./test-support/smtp-sink.mjs");
const sink = await startSmtpSink();
const SMTP_DELAY_MS = 300; sink.ctl.delayMs = SMTP_DELAY_MS;
const { query, pool } = await import("./db/pool.js");
const { authRouter } = await import("./auth/routes.js");
const { hashPassword } = await import("./auth/tokens.js");
for (const k of ["log", "error", "warn"]) console[k] = () => {};
const out = (s) => process.stdout.write(s + "\n");

const app = express(); app.set("trust proxy", 1); app.use(express.json()); app.use("/api/auth", authRouter);
const server = app.listen(0); const B = `http://127.0.0.1:${server.address().port}`;
const R = []; const ok = (l, c, x = "") => R.push([l, !!c, x]);
const THRESH_MS = 40;
const K = Number(process.env.T74_SAMPLES || 7);
const PW = "Measure-Pass-2026-long";
const WRONG = "Wrong-Pass-2026-long";

async function call(path, body) {
  const t0 = process.hrtime.bigint();
  const r = await fetch(B + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const text = await r.text();
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  return { status: r.status, shape: text, ms };
}
const tag = () => crypto.randomBytes(4).toString("hex");
let pwHash = null;
async function mk(kind) {
  const email = `t74-${kind.toLowerCase()}-${tag()}@kanaf.test`;
  if (kind === "N") return email;
  pwHash ||= await hashPassword(PW);
  await query(`INSERT INTO users (name, email, password_hash, confirmed_adult, agreed_policy_at, email_verified_at)
               VALUES ('عيّنة', $1, $2, true, now(), $3)`, [email, pwHash, kind === "V" ? new Date() : null]);
  return email;
}
const median = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
/* retryAfterSeconds يُحسب بالثانية من ساعة الخادم (900 أو 899 حسب لحظة الطلب) — يُقرَّب لأقرب 10
   حتى لا يُعدّ فرق ثانية «شكلاً» مختلفاً. ما عدا ذلك يُقارَن الرد حرفاً. */
const sig = (r) => `${r.status} ${r.shape.replace(/"retryAfterSeconds":(\d+)/g, (_, n) => `"retryAfterSeconds":~${Math.round(Number(n) / 10) * 10}`)}`;

/* كل «سيناريو» يُشغَّل على بريد جديد ويعيد خطوات [{status, shape, ms}]؛ الأولى هي المُوقَّتة. */
const SCEN = {
  "register (first, then again at once)": async (email) => {
    const b = { name: "عيّنة", email, password: PW, confirmedAdult: true, agreedPolicy: true };
    return [await call("/api/auth/register", b), await call("/api/auth/register", b)];
  },
  "resend-code (first, then again at once)": async (email) => {
    const b = { email, password: PW };
    return [await call("/api/auth/resend-code", b), await call("/api/auth/resend-code", b)];
  },
  "verify-email wrong code (cold)": async (email) => [await call("/api/auth/verify-email", { email, code: "000000", password: PW })],
  "verify-email wrong code after resend-code": async (email) => {
    await call("/api/auth/resend-code", { email, password: PW });
    return [await call("/api/auth/verify-email", { email, code: "000000", password: PW })];
  },
  "login wrong password ×9": async (email) => {
    const steps = [];
    for (let i = 0; i < 9; i++) steps.push(await call("/api/auth/login", { email, password: WRONG }));
    return steps;
  },
  "register while mail is down (SMTP 550)": async (email) => {
    sink.ctl.reject = () => true;
    try { return [await call("/api/auth/register", { name: "عيّنة", email, password: PW, confirmedAdult: true, agreedPolicy: true })]; }
    finally { sink.ctl.reject = null; }
  },
  "resend-code while mail is down (SMTP 550)": async (email) => {
    sink.ctl.reject = () => true;
    try { return [await call("/api/auth/resend-code", { email, password: PW })]; }
    finally { await new Promise((r) => setTimeout(r, SMTP_DELAY_MS + 100)); sink.ctl.reject = null; }
  },
  "forgot-password": async (email) => [await call("/api/auth/forgot-password", { email })],
  "reset-password wrong code (cold)": async (email) => [await call("/api/auth/reset-password", { email, code: "000000", newPassword: "Another-Pass-2026-x" })],
  "reset-password wrong code after forgot-password": async (email) => {
    await call("/api/auth/forgot-password", { email });
    await new Promise((r) => setTimeout(r, SMTP_DELAY_MS + 150)); // الطلب يرد أولاً ويعمل بعده
    return [await call("/api/auth/reset-password", { email, code: "000000", newPassword: "Another-Pass-2026-x" })];
  },
};

const table = [];
try {
  for (const [name, run] of Object.entries(SCEN)) {
    const res = { V: [], U: [], N: [], N2: [] };
    for (let i = 0; i < K; i++) {
      for (const k of ["V", "U", "N", "N2"]) res[k].push(await run(await mk(k === "N2" ? "N" : k)));
    }
    const med = Object.fromEntries(Object.entries(res).map(([k, v]) => [k, median(v.map((s) => s[0].ms))]));
    /* الشكل: كل خطوة من كل عيّنة. التطابق = مجموعة التسلسلات لكل فئة واحدة ومتساوية. */
    const seqs = Object.fromEntries(Object.entries(res).map(([k, v]) => [k, [...new Set(v.map((s) => s.map(sig).join(" ⟶ ")))]]));
    const same = (a, b) => JSON.stringify(seqs[a]) === JSON.stringify(seqs[b]);
    const row = { name, med, seqs };
    table.push(row);
    out(`MEASURE ${name}`);
    for (const k of ["V", "U", "N"]) out(`MEASURE   ${k}: median ${med[k].toFixed(0)}ms · ${seqs[k].join(" | ")}`);
    out(`MEASURE   noise N vs N: ${Math.abs(med.N - med.N2).toFixed(0)}ms · Δ(V−N) ${(med.V - med.N).toFixed(0)}ms · Δ(U−N) ${(med.U - med.N).toFixed(0)}ms`);
    ok(`${name}: status+shape V = N`, same("V", "N"), `V=${seqs.V.join(" | ")} N=${seqs.N.join(" | ")}`);
    ok(`${name}: status+shape U = N`, same("U", "N"), `U=${seqs.U.join(" | ")} N=${seqs.N.join(" | ")}`);
    ok(`${name}: |median V−N| < ${THRESH_MS}ms and |median U−N| < ${THRESH_MS}ms`,
      Math.abs(med.V - med.N) < THRESH_MS && Math.abs(med.U - med.N) < THRESH_MS,
      `V=${med.V.toFixed(0)} U=${med.U.toFixed(0)} N=${med.N.toFixed(0)}`);
  }

  /* ---------- الوظيفة باقية: الإخفاء لا يمنع الاستعمال ---------- */
  const codeIn = (email) => {
    const m = [...sink.inbox].reverse().find((x) => x.to.some((t) => t.includes(email)));
    if (!m) return null;
    const text = mimeParts(m.data).map((p) => p.text).join(" ");
    return (text.match(/\b(\d{6})\b/) || [])[1] || null;
  };
  const waitCode = async (email) => { for (let i = 0; i < 60; i++) { const c = codeIn(email); if (c) return c; await new Promise((r) => setTimeout(r, 50)); } return null; };
  sink.ctl.delayMs = 0;
  {
    const email = await mk("N");
    await call("/api/auth/verify-email", { email, code: "000000", password: PW }); // طُعم أولاً
    const r1 = await call("/api/auth/register", { name: "عيّنة", email, password: PW, confirmedAdult: true, agreedPolicy: true });
    const code = await waitCode(email);
    const r2 = await call("/api/auth/verify-email", { email, code, password: PW });
    const r3 = await call("/api/auth/verify-email", { email, code, password: PW });
    ok("F1 تسجيل حقيقي بعد طُعم على البريد نفسه: 201 (الطُّعم لا يحجب الإرسال)، والرمز يؤكّد البريد 200، وإعادته تُرفض كرمز خاطئ",
      r1.status === 201 && !!code && r2.status === 200 && r3.status === 400 && JSON.parse(r3.shape).error === "incorrect", `${r1.status} code=${code} ${r2.status} ${r3.shape}`);
  }
  {
    const email = await mk("V");
    sink.inbox.length = 0;
    await call("/api/auth/forgot-password", { email });
    const code = await waitCode(email);
    const r = await call("/api/auth/reset-password", { email, code, newPassword: "Another-Pass-2026-x" });
    const login = await call("/api/auth/login", { email, password: "Another-Pass-2026-x" });
    ok("F2 استعادة كلمة المرور تعمل: الرمز يصل، والتعيين 200، والدخول بالجديدة 200", !!code && r.status === 200 && login.status === 200, `code=${code} ${r.status} ${login.status}`);
  }
  {
    const email = await mk("U");
    sink.inbox.length = 0;
    const r = await call("/api/auth/resend-code", { email, password: PW });
    const code = await waitCode(email);
    const v = await call("/api/auth/verify-email", { email, code, password: PW });
    ok("F3 إعادة الإرسال لحساب غير مؤكَّد: يصل الرمز (بعد الرد) ويؤكّد البريد 200", r.status === 200 && !!code && v.status === 200, `${r.status} code=${code} ${v.status}`);
  }
  {
    const email = await mk("N");
    await call("/api/auth/reset-password", { email, code: "000000", newPassword: "Another-Pass-2026-x" });
    const { rows } = await query(`SELECT is_decoy, consumed_at FROM email_verification_codes WHERE LOWER(email) = $1`, [email]);
    const { rows: u } = await query(`SELECT 1 FROM users WHERE LOWER(email) = $1`, [email]);
    ok("F4 الطُّعم صفّ is_decoy حيّ واحد، ولا ينشئ حساباً", rows.length === 1 && rows[0].is_decoy === true && rows[0].consumed_at === null && u.length === 0, JSON.stringify(rows));
  }
  {
    const email = await mk("V");
    for (let i = 0; i < 8; i++) await call("/api/auth/login", { email, password: WRONG });
    const locked = await call("/api/auth/login", { email, password: PW });
    ok("F5 قفل الحساب الحقيقي باقٍ: بعد 8 إخفاقات يُرفض حتى بكلمة المرور الصحيحة 429", locked.status === 429, locked.shape);
  }
} catch (e) {
  ok("!! stopped: " + (e?.stack || e).toString().split("\n").slice(0, 2).join(" / "), false);
} finally {
  for (const [l, c, x] of R) out(`${c ? "PASS" : "FAIL"}  ${l}${!c && x ? "  " + x : ""}`);
  const f = R.filter(([, c]) => !c).length;
  out(`\n${R.length - f} passed, ${f} failed`);
  server.close(); sink.close(); await pool.end();
  process.exitCode = f ? 1 : 0;
}

import { requireDedicatedDatabase } from "./test-support/guard.mjs"; // KANAF-ORD-0001 U09-2: يجب أن يبقى أول استيراد
/**
 * KANAF-ORD-0049 (A6) — تهدئة دخول الإدارة على العنوان، وتجاوز تهدئة الحساب، والاضمحلال، وثغرة الالتفاف.
 *
 * الخادم الكامل بـTRUST_PROXY_HOPS=2 (قيمة الإنتاج المقيسة): الطلب من loopback يمثّل موازن
 * الاستضافة، وX-Forwarded-For «العميل، طرف كلاودفلير»، وCF-Connecting-IP = العميل في الطريق
 * الموثّق. طريق الالتفاف (*.onrender.com) بلا CF-Connecting-IP.
 * كل العناوين من نطاقات التوثيق (RFC 5737)، والبريد @kanaf.test — لا بيانات حقيقية.
 * الزمن المحقون = إرجاع last_failed_at/locked_until في القاعدة (بدل الانتظار).
 */
requireDedicatedDatabase(import.meta.url);
import bcrypt from "bcrypt";
import crypto from "node:crypto";

process.env.PORT = "4677";
process.env.SKIP_PDF_BOOT_CHECK = "1";
process.env.ALLOWED_ORIGINS = "http://127.0.0.1:5173";
process.env.TRUST_PROXY_HOPS = "2";
const logs = []; const rl = console.log, re = console.error, rw = console.warn;
console.log = (...a) => logs.push(a.join(" ")); console.error = console.log; console.warn = console.log;
await import("./index.js");
const { query, pool } = await import("./db/pool.js");
await new Promise((r) => setTimeout(r, 300));
const B = "http://127.0.0.1:4677";
const R = []; const M = [];
const ok = (l, c, x = "") => R.push([l, !!c, x]);
const EDGE = "104.16.0.1"; // طرف كلاودفلير (يمثّل candidateByHops[1])
const J = JSON.stringify;

/* مسار موثّق: XFF «العميل، الطرف» + CF-Connecting-IP = العميل.
   bypass: بلا CF-Connecting-IP (طريق onrender.com)؛ xff يحدده الطالب. cf: قيمة صريحة للترويسة. */
async function login(email, password, { ip, bypassXff, cf } = {}) {
  const h = { "Content-Type": "application/json" };
  if (bypassXff) h["X-Forwarded-For"] = bypassXff;
  else { h["X-Forwarded-For"] = `${ip}, ${EDGE}`; h["CF-Connecting-IP"] = cf === undefined ? ip : cf; }
  if (cf === null) delete h["CF-Connecting-IP"];
  const t0 = process.hrtime.bigint();
  const r = await fetch(B + "/admin/auth/login", { method: "POST", headers: h, body: J({ email, password }) });
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  const text = await r.text();
  return { status: r.status, text, ms };
}
/* مفتاح العنوان كما يحسبه الخادم (HMAC بمفتاح مشتق من ADMIN_JWT_SECRET) — للفحص فقط */
const K = crypto.createHmac("sha256", process.env.ADMIN_JWT_SECRET).update("kanaf-admin-ip-throttle:v1").digest();
const ipKey = (ip) => crypto.createHmac("sha256", K).update(ip).digest("hex");
const ipState = async (ip) => {
  try { return (await query(`SELECT failed_count n, locked_until > now() AS locked FROM admin_ip_auth_state WHERE ip_key = $1`, [ipKey(ip)])).rows[0] || null; }
  catch { return null; }
};
const accState = async (id) => (await query(`SELECT failed_count n, locked_until > now() AS locked FROM admin_auth_state WHERE admin_user_id = $1`, [id])).rows[0] || null;
const resetAcc = (id) => query(`DELETE FROM admin_auth_state WHERE admin_user_id = $1`, [id]);
async function shiftBack(minutes) {
  for (const t of ["admin_auth_state", "admin_ip_auth_state"]) {
    try { await query(`UPDATE ${t} SET last_failed_at = last_failed_at - ($1 || ' minutes')::interval, locked_until = locked_until - ($1 || ' minutes')::interval`, [String(minutes)]); } catch {}
  }
}
const median = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
let ipN = 0; const freshIp = () => `198.51.100.${++ipN}`;

try {
  const PW = "Owner-Pass-Long-2026-x", PW_B = "Admin-Pass-Long-2026-b";
  const hash = await bcrypt.hash(PW, 12);
  const { rows: [o] } = await query(`INSERT INTO admin_users (name,email,password_hash,role) VALUES ('م','owner77@kanaf.test',$1,'owner') RETURNING id`, [hash]);
  const OWNER = "owner77@kanaf.test";

  /* ===== L1 ===== */
  const ATT = "203.0.113.66", OWN = "192.0.2.10";
  for (let i = 0; i < 5; i++) await login(OWNER, `wrong-${i}`, { ip: ATT });
  let acc = await accState(o.id), ips = await ipState(ATT);
  ok("L1 five failures from the attacker's address → the account AND the address are throttled",
    acc?.locked === true && ips?.locked === true && ips?.n === 5, J({ acc, ip: ips }));

  /* ===== L2 ===== */
  let r = await login(OWNER, PW, { ip: OWN });
  ok("L2 owner with the correct password from another (trusted) address → logs in despite the account throttle",
    r.status === 200, `${r.status} ${r.text.slice(0, 80)}`);
  ok("L2b that success cleared the account state", (await accState(o.id)) === null, J(await accState(o.id)));

  /* ===== L3 ===== */
  r = await login(OWNER, PW, { ip: ATT });
  ok("L3 attacker from the throttled address is refused even with the correct password (401 invalid_credentials)",
    r.status === 401 && r.text === '{"error":"invalid_credentials"}', `${r.status} ${r.text}`);

  /* ===== L4 ===== */
  await resetAcc(o.id);
  const ATT2 = "203.0.113.77", OWN4 = "192.0.2.40";
  const trail = [];
  for (let i = 0; i < 8; i++) {
    await login(OWNER, `drip-${i}`, { ip: ATT2 });
    trail.push((await accState(o.id))?.n ?? 0);
    await shiftBack(15);
  }
  await query(`UPDATE admin_auth_state SET locked_until = now() + interval '15 minutes' WHERE admin_user_id = $1`, [o.id]); // الحساب مقفل لحظة محاولة المالك
  const lockedBefore = (await accState(o.id))?.locked;
  r = await login(OWNER, PW, { ip: OWN4 });
  ok(`L4 one failure every 15 minutes (injected time; account counter ${trail.join("→")}) does not keep the owner out: owner logs in while the account is throttled`,
    lockedBefore === true && r.status === 200, J({ lockedBefore, status: r.status }));

  /* ===== L5 ===== */
  await resetAcc(o.id);
  const ATT3 = "203.0.113.88";
  for (let i = 0; i < 4; i++) await login(OWNER, `w-${i}`, { ip: ATT3 });
  const before5 = { acc: await accState(o.id), ip: await ipState(ATT3) };
  await shiftBack(31);
  await login(OWNER, "w-after-quiet", { ip: ATT3 });
  const after5 = { acc: await accState(o.id), ip: await ipState(ATT3) };
  ok("L5 decay: after 31 quiet minutes (> ADMIN_LOGIN_DECAY_MINUTES=30) the next failure restarts at 1 — account AND address, no throttle",
    before5.acc?.n === 4 && before5.ip?.n === 4 && after5.acc?.n === 1 && after5.ip?.n === 1 && !after5.acc.locked && !after5.ip.locked,
    J({ before5, after5 }));

  /* ===== L6 ===== */
  await resetAcc(o.id);
  const { rows: [b] } = await query(`INSERT INTO admin_users (name,email,password_hash,role) VALUES ('ب','b77@kanaf.test',$1,'admin') RETURNING id`, [await bcrypt.hash(PW_B, 12)]);
  const { rows: [c] } = await query(`INSERT INTO admin_users (name,email,password_hash,role) VALUES ('ج','c77@kanaf.test',$1,'admin') RETURNING id`, [await bcrypt.hash(PW_B, 12)]);
  const { rows: [d] } = await query(`INSERT INTO admin_users (name,email,password_hash,role) VALUES ('د','d77@kanaf.test',$1,'admin') RETURNING id`, [await bcrypt.hash(PW_B, 12)]);
  const cases = {
    unknown_email: async () => login("nobody77@kanaf.test", "x-wrong-pass", { ip: freshIp() }),
    wrong_password: async () => { await resetAcc(b.id); return login("b77@kanaf.test", "x-wrong-pass", { ip: freshIp() }); },
    throttled_account: async () => {
      await query(`INSERT INTO admin_auth_state (admin_user_id, failed_count, locked_until, last_failed_at) VALUES ($1, 7, now() + interval '10 minutes', now())
                   ON CONFLICT (admin_user_id) DO UPDATE SET locked_until = now() + interval '10 minutes'`, [c.id]);
      return login("c77@kanaf.test", "x-wrong-pass", { ip: freshIp() });
    },
    throttled_address: async () => {
      const ip = freshIp();
      try { await query(`INSERT INTO admin_ip_auth_state (ip_key, failed_count, locked_until, last_failed_at) VALUES ($1, 7, now() + interval '10 minutes', now())`, [ipKey(ip)]); } catch {}
      return login("d77@kanaf.test", PW_B, { ip }); // كلمة المرور الصحيحة من عنوان مُهدَّأ
    },
  };
  const S = 7, out = {};
  for (const k of Object.keys(cases)) out[k] = { ms: [], bodies: new Set(), statuses: new Set() };
  await cases.unknown_email(); // إحماء
  for (let i = 0; i < S; i++) for (const [k, f] of Object.entries(cases)) { const x = await f(); out[k].ms.push(x.ms); out[k].bodies.add(`${x.status} ${x.text}`); }
  const med = Object.fromEntries(Object.entries(out).map(([k, v]) => [k, Math.round(median(v.ms))]));
  const bodies = Object.fromEntries(Object.entries(out).map(([k, v]) => [k, [...v.bodies]]));
  const allBodies = new Set(Object.values(bodies).flat());
  const spread = Math.max(...Object.values(med)) - Math.min(...Object.values(med));
  const THRESH_MS = 40; // bcrypt-12 ≈ 200ms في كل الحالات؛ الفرق المسموح كتابة صف أو اثنين
  M.push(`MEASURE  L6 medians (ms, ${S} samples each): ${J(med)} · spread ${spread}ms (threshold ${THRESH_MS}ms)`);
  ok(`L6 reply identical in all four cases (unknown email · wrong password · throttled account · throttled address): ${[...allBodies][0]}`,
    allBodies.size === 1 && [...allBodies][0] === '401 {"error":"invalid_credentials"}', J(bodies));
  ok(`L6b time does not distinguish them: median spread ${spread}ms ≤ ${THRESH_MS}ms`, spread <= THRESH_MS, J(med));

  /* ===== L7 ===== */
  await resetAcc(o.id);
  const OWN7 = "192.0.2.70";
  for (let i = 0; i < 3; i++) await login(OWNER, `typo-${i}`, { ip: OWN7 });
  const pre7 = { acc: await accState(o.id), ip: await ipState(OWN7) };
  r = await login(OWNER, PW, { ip: OWN7 });
  const post7 = { acc: await accState(o.id), ip: await ipState(OWN7) };
  ok("L7 a successful login clears BOTH states (account and address)",
    pre7.acc?.n === 3 && pre7.ip?.n === 3 && r.status === 200 && post7.acc === null && post7.ip === null, J({ pre7, status: r.status, post7 }));

  /* ===== L8 ===== */
  await resetAcc(o.id);
  const OWN8 = "192.0.2.80", ATT_REAL = "203.0.113.99";
  const st8 = [];
  for (let i = 0; i < 7; i++) st8.push((await login(OWNER, `spoof-${i}`, { bypassXff: `${OWN8}, ${ATT_REAL}` })).status);
  const ip8 = await ipState(OWN8), ip8b = await ipState(ATT_REAL), acc8 = await accState(o.id);
  ok("L8a bypass path (no CF-Connecting-IP, X-Forwarded-For forged with the owner's address): nothing is recorded on the owner's address (nor on any address); the account throttle still applies",
    ip8 === null && ip8b === null && acc8?.locked === true && st8.every((s) => s === 401), J({ ip8, ip8b, acc8, st8 }));
  r = await login(OWNER, PW, { ip: OWN8 });
  ok("L8b the owner then logs in from the real address (trusted) without obstruction", r.status === 200, `${r.status} ${r.text.slice(0, 60)}`);
  await resetAcc(o.id);
  const OWN8c = "192.0.2.81"; // عنوان آخر: حد /admin/auth/login العام (10 كل ربع ساعة لكل req.ip) لا علاقة له بالبند
  for (let i = 0; i < 5; i++) await login(OWNER, `spoof2-${i}`, { bypassXff: `${OWN8c}, ${ATT_REAL}` });
  r = await login(OWNER, PW, { bypassXff: `${OWN8c}, ${ATT_REAL}` });
  ok("L8c the bypass path cannot skip the account throttle: correct password via the bypass path while the account is throttled → 401",
    r.status === 401, `${r.status} ${r.text}`);

  /* ===== L9 ===== */
  await resetAcc(o.id);
  const OWN9 = "192.0.2.90", CF_OTHER = "198.18.0.9";
  for (let i = 0; i < 6; i++) await login(OWNER, `mismatch-${i}`, { ip: OWN9, cf: CF_OTHER });
  const ip9 = await ipState(OWN9), ip9b = await ipState(CF_OTHER), acc9 = await accState(o.id);
  r = await login(OWNER, PW, { ip: OWN9, cf: CF_OTHER });
  ok("L9 CF-Connecting-IP present but ≠ req.ip → treated as absent: no address state read or written, and no bypass of the account throttle (correct password → 401)",
    ip9 === null && ip9b === null && acc9?.locked === true && r.status === 401, J({ ip9, ip9b, acc9, status: r.status }));
  const r9 = await login(OWNER, PW, { ip: "192.0.2.91" });
  ok("L9b the same owner from a trusted address still gets in", r9.status === 200, String(r9.status));

  /* ===== L10: عدّاد كبير لا يُسقط الدخول (مهاجم دائم أسرع من الاضمحلال) ===== */
  await query(`INSERT INTO admin_auth_state (admin_user_id, failed_count, last_failed_at) VALUES ($1, 500, now())
               ON CONFLICT (admin_user_id) DO UPDATE SET failed_count = 500, last_failed_at = now(), locked_until = NULL`, [o.id]);
  const ATT10 = "203.0.113.110";
  try { await query(`INSERT INTO admin_ip_auth_state (ip_key, failed_count, last_failed_at) VALUES ($1, 500, now())`, [ipKey(ATT10)]); } catch {}
  r = await login(OWNER, "x-wrong-500", { ip: ATT10 });
  const cap = (await query(`SELECT failed_count n, round(EXTRACT(EPOCH FROM (locked_until - now())) / 60) m FROM admin_auth_state WHERE admin_user_id = $1`, [o.id])).rows[0];
  ok("L10 a very large failure count (500) still answers 401 invalid_credentials and caps the throttle at 15 minutes (no overflow)",
    r.status === 401 && r.text === '{"error":"invalid_credentials"}' && cap?.n === 501 && Number(cap.m) === 15, J({ status: r.status, cap }));
  await resetAcc(o.id);

  /* ===== قياس: ما لا يغطيه شرط التوثيق ===== */
  await resetAcc(o.id);
  const OWNX = "192.0.2.111";
  for (let i = 0; i < 5; i++) {
    await fetch(B + "/admin/auth/login", { method: "POST", headers: { "Content-Type": "application/json", "X-Forwarded-For": `${OWNX}, 203.0.113.200`, "CF-Connecting-IP": OWNX }, body: J({ email: OWNER, password: `forge-${i}` }) });
  }
  M.push(`MEASURE  residual: bypass request forging BOTH X-Forwarded-For and CF-Connecting-IP = owner's address → address state ${J(await ipState(OWNX))} (the rule cannot tell this from Cloudflare; see report)`);

  /* لا عنوان في أي رد */
  ok("P no reply body carries an address", !logs.join("\n").includes("ip_key"));
} catch (e) {
  ok("unexpected exception", false, e.stack);
} finally {
  console.log = rl; console.error = re; console.warn = rw;
  await pool.end().catch(() => {});
  let f = 0;
  for (const [l, c, x] of R) { console.log(`${c ? "PASS" : "FAIL"}  ${l}${c ? "" : "  — " + x}`); if (!c) f++; }
  for (const m of M) console.log(m);
  console.log(`\n${R.length - f} passed, ${f} failed`);
  if (f) console.log(logs.slice(-12).join("\n"));
  process.exit(f ? 1 : 0);
}

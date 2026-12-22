import { requireDedicatedDatabase } from "./test-support/guard.mjs"; // يجب أن يبقى أول استيراد
/**
 * KANAF-ORD-0053 — لا رمز إنجليزي يصل المالك مكان نصّ عربي.
 *  A) كل فعل وكيان يكتبه الخادم في سجل الإجراءات له اسم عربي في صفحته، وكل فعل قراءة في «سجل الوصول».
 *  B) كل نوع رسالة نظام له اسم في «الرسائل المرسلة»، وكل رمز تسليم له نصّ.
 *  C) بحث «سجل الوصول»: بالاسم أو البريد، والمعرّف المشوّه لا يُظهر القائمة كلها كأنها نتيجته.
 */
requireDedicatedDatabase(import.meta.url);
import fs from "node:fs";
import path from "node:path";
const express = (await import("express")).default;
const cookieParser = (await import("cookie-parser")).default;
const jwt = (await import("jsonwebtoken")).default;
const { query, pool } = await import("./db/pool.js");
const { adminRouter } = await import("./admin/routes.js");
const { SYSTEM_MESSAGE_KINDS } = await import("./notifications/system-log.js");
const { SETTINGS_REGISTRY } = await import("./admin/settings.js");
const R = []; const ok = (l, c, x = "") => R.push([l, !!c, x]);
const read = (f) => fs.readFileSync(new URL(f, import.meta.url), "utf8");
const keysIn = (src) => new Set([...src.matchAll(/(?:^|[\s,{])"?([a-z][a-z_-]*)"?: ["[]/g)].map((m) => m[1]));

const files = ["admin", "auth", "billing", "payments", "notifications", "userdata", "ops"].flatMap((d) => fs.readdirSync(new URL(d, import.meta.url)).filter((f) => f.endsWith(".js")).map((f) => path.join(d, f)));
const actions = new Set(), entities = new Set(), reads = new Set();
for (const f of files) {
  const t = read(f);
  for (const m of t.matchAll(/logAdminAction\(\{?/g)) {
    const seg = t.slice(m.index, m.index + 900);
const a = (/action: ([\s\S]*?)(?:,\s*\w+[:,]|\n\s*\w+:)/.exec(seg)?.[1] || "").replace(/===\s*"[a-z_]+"/g, "");
    for (const x of a.matchAll(/"([a-z_]+)"/g)) actions.add(x[1]);
    const e = /entity: "([a-z_]+)"/.exec(seg)?.[1]; if (e) entities.add(e);
  }
  for (const m of t.matchAll(/requireReasonAndLog\("([a-z_]+)"/g)) reads.add(m[1]);
  for (const m of t.matchAll(/logSensitiveAccess\(\{[^}]*?action: "([a-z_]+)"/gs)) reads.add(m[1]);
}
const audit = keysIn(read("admin-src/src/pages/AuditLog.jsx")), access = keysIn(read("admin-src/src/pages/AccessLog.jsx")), sent = keysIn(read("admin-src/src/pages/SentMessages.jsx"));
const missing = (set, labels) => [...set].filter((x) => !labels.has(x));
ok("A1 وُجدت الأفعال فعلاً (الفحص ليس فارغاً)", actions.size > 35 && entities.size > 10 && reads.size > 8, `${actions.size}/${entities.size}/${reads.size}`);
ok("A2 لكل فعل في سجل الإجراءات اسم عربي", missing(actions, audit).length === 0, missing(actions, audit).join(" "));
ok("A3 لكل كيان اسم عربي", missing(entities, audit).length === 0, missing(entities, audit).join(" "));
ok("A4 لكل فعل في سجل الوصول اسم عربي", missing(reads, access).length === 0, missing(reads, access).join(" "));
ok("B1 لكل رسالة نظام اسم عربي", missing(new Set(SYSTEM_MESSAGE_KINDS), sent).length === 0, missing(new Set(SYSTEM_MESSAGE_KINDS), sent).join(" "));
const codes = new Set(files.filter((f) => f.startsWith("notifications")).flatMap((f) => [...read(f).matchAll(/errorCode: "([a-z_]+)"/g)].map((m) => m[1])));
ok("B2 لكل رمز تسليم نصّ عربي", codes.size > 5 && missing(codes, keysIn(read("admin-src/src/errors.js"))).length === 0, missing(codes, keysIn(read("admin-src/src/errors.js"))).join(" "));
const dev = SETTINGS_REGISTRY.filter((s) => /KANAF|§|\.js|\bnull\b|JWT|Render|TLV|wired/.test(`${s.label} ${s.note || ""}`)).map((s) => s.key);
ok("B3 ملاحظات الإعدادات بلغة المالك: بلا أرقام أوامر ولا أسماء ملفات ولا مصطلحات برمجة", dev.length === 0, dev.join(" "));

const app = express(); app.use(express.json()); app.use(cookieParser()); app.use("/admin", adminRouter);
const server = app.listen(4681);
const { rows: [o] } = await query(`INSERT INTO admin_users (name,email,password_hash,role) VALUES ('المالك','owner81@example.test','x','owner') RETURNING id`);
const { rows: [u] } = await query(`INSERT INTO users (name,email,password_hash) VALUES ('ليان','layan@example.test','x') RETURNING id`);
await query(`INSERT INTO admin_access_log (admin_user_id, target_user_id, action, reason) VALUES ($1,$2,'suspend_account','x'), ($1,NULL,'view_sent_messages','y')`, [o.id, u.id]);
const get = async (q) => (await fetch(`http://127.0.0.1:4681/admin/access-log?${q}`, { headers: { Cookie: `kanaf_admin_access=${jwt.sign({ sub: o.id, role: "owner", type: "access" }, process.env.ADMIN_JWT_SECRET, { expiresIn: "5m" })}` } })).json();
ok("C1 بلا بحث: السطران", (await get("")).total === 2);
ok("C2 باسم العضو", (await get(`targetUserId=${encodeURIComponent("ليان")}`)).total === 1);
ok("C3 ببريد المسؤول", (await get(`q=owner81`)).total === 2);
ok("C4 بمعرّف العضو", (await get(`targetUserId=${u.id}`)).total === 1);
ok("C5 معرّف مشوّه → لا نتائج، لا القائمة كلها", (await get(`targetUserId=123-abc`)).total === 0);

for (const [l, c, x] of R) console.log(`${c ? "PASS" : "FAIL"}  ${l}${c ? "" : `  → ${x}`}`);
const f = R.filter((x) => !x[1]).length; console.log(`\n${R.length - f} passed, ${f} failed`);
server.close(); await pool.end(); process.exit(f ? 1 : 0);

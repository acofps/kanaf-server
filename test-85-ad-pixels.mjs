import { requireDedicatedDatabase } from "./test-support/guard.mjs"; // يجب أن يبقى أول استيراد
/** KANAF-ORD-0062 — بكسلات الإعلانات: استخراج المعرّف، والحفظ، والقراءة العامة، والصلاحية، ونص الخصوصية. */
requireDedicatedDatabase(import.meta.url);
import fs from "node:fs";
process.env.PORT = "4685"; process.env.SKIP_PDF_BOOT_CHECK = "1"; process.env.ALLOWED_ORIGINS = "http://127.0.0.1:4685";
await import("./index.js");
const { query, pool } = await import("./db/pool.js");
const { parsePixel } = await import("./marketing/pixels.js");
const jwt = (await import("jsonwebtoken")).default;
await new Promise((r) => setTimeout(r, 300));
const R = []; const ok = (l, c, x = "") => R.push([l, !!c, x]);
const B = "http://127.0.0.1:4685";
const { rows: [adm] } = await query(`INSERT INTO admin_users (name,email,password_hash,role) VALUES ('مالك','p85@kanaf.test','x','owner') RETURNING id`);
const { rows: [low] } = await query(`INSERT INTO admin_users (name,email,password_hash,role) VALUES ('s','s85@kanaf.test','x','support') RETURNING id`);
const ck = (id, role) => `kanaf_admin_access=${jwt.sign({ sub: id, role, type: "access" }, process.env.ADMIN_JWT_SECRET, { expiresIn: "15m" })}`;
const call = async (method, p, body, cookie = ck(adm.id, "owner")) => { const r = await fetch(B + p, { method, headers: { "Content-Type": "application/json", Origin: B, ...(cookie ? { Cookie: cookie } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) }); return { status: r.status, h: r.headers, b: await r.json().catch(() => null) }; };
const pub = (origin = "https://tanfs.net") => fetch(`${B}/api/public/pixels`, { headers: { Origin: origin } }).then(async (r) => ({ status: r.status, h: r.headers, b: await r.json() }));

/* الاستخراج */
const SNAP = "12345678-90ab-cdef-1234-567890abcdef";
const good = [
  ["google", { pixelId: `<script async src="https://www.googletagmanager.com/gtag/js?id=AW-123456789"></script><script>gtag('config', 'AW-123456789');</script>`, signupEvent: "gtag('event','conversion',{'send_to':'AW-123456789/AbC-D_efG-h12'});", purchaseEvent: "PurLabel_123" }, "AW-123456789|AbC-D_efG-h12|PurLabel_123"],
  ["x", { pixelId: "twq('config','o1abc');", signupEvent: "twq('event', 'tw-o1abc-o2def', {})", purchaseEvent: "" }, "o1abc|tw-o1abc-o2def|"], ["x", { pixelId: " o1abc " }, "o1abc||"],
  ["snapchat", { pixelId: `snaptr('init', '${SNAP.toUpperCase()}', {})` }, `${SNAP}||`],
  ["meta", { pixelId: "fbq('init', '1234567890123456'); fbq('track','PageView');" }, "1234567890123456||"], ["meta", { pixelId: "1234567890123456" }, "1234567890123456||"],
  ["tiktok", { pixelId: "ttq.load('C4ABCDEFGHIJKLMNOPQR'); ttq.page();" }, "C4ABCDEFGHIJKLMNOPQR||"],
].map(([p, i, e]) => { const v = parsePixel(p, i).value; const g = v && [v.pixel_id, v.signup_event || "", v.purchase_event || ""].join("|"); return g === e ? null : `${p}: ${g}≠${e}`; }).filter(Boolean);
ok("X1 الكود الكامل أو المعرّف وحده: يُستخرج المعرّف والحدث لكل منصة", !good.length, good.join(" ; "));
const bad = [["google", { pixelId: "G-ABC123" }], ["google", { pixelId: "" }], ["meta", { pixelId: "AW-123456789" }], ["snapchat", { pixelId: "1234567890123456" }], ["tiktok", { pixelId: "<script>alert(1)</script>" }], ["x", { pixelId: "o1');alert(1)//" }],
  ["google", { pixelId: "AW-123456789", signupEvent: "AW-987654321/AbCdEfGh" }], ["x", { pixelId: "o1abc", signupEvent: "tw-zzzzz-o2def" }], ["x", { pixelId: "o1abc", purchaseEvent: "شراء" }]].filter(([p, i]) => parsePixel(p, i).value);
ok("X2 معرّف منصة أخرى أو حدث حساب آخر أو نص غريب: يُرفض", !bad.length, JSON.stringify(bad));

/* الحفظ والقراءة */
const p0 = await pub();
ok("S1 قبل الضبط: القائمة العامة فارغة، والاشتراكات مطفأة", p0.status === 200 && JSON.stringify(p0.b) === '{"purchase":false,"pixels":{}}', JSON.stringify(p0.b));
const s = await call("PUT", "/admin/pixels/google", { pixelId: "AW-123456789", signupEvent: "AW-123456789/SignUpLbl", purchaseEvent: "PurLabel_123" });
await call("PUT", "/admin/pixels/meta", { pixelId: "1234567890123456" });
const p1 = await pub();
ok("S2 يصل المعرّف للموقع، وحدث الاشتراك لا يخرج وهو مطفأ", s.status === 200 && p1.b.pixels.google.id === "AW-123456789" && p1.b.pixels.google.signup === "SignUpLbl" && p1.b.pixels.google.purchase === null && p1.b.pixels.meta.id === "1234567890123456" && !JSON.stringify(p1.b).includes("PurLabel"), JSON.stringify([s.b, p1.b]));
ok("S3 أصول الموقع وحدها تقرأ", p1.h.get("access-control-allow-origin") === "https://tanfs.net" && !(await pub("https://evil.example")).h.get("access-control-allow-origin"));
await call("PUT", "/admin/pixels/settings", { purchaseEnabled: true }); const p2 = await pub();
ok("S4 تشغيل الاشتراكات من اللوحة", p2.b.purchase === true && p2.b.pixels.google.purchase === "PurLabel_123" && (await call("PUT", "/admin/pixels/settings", { purchaseEnabled: "yes" })).status === 400);
await call("PUT", "/admin/pixels/meta", { pixelId: "1234567890123456", enabled: false });
ok("S5 الإيقاف يخفيه عن الموقع ويبقى محفوظاً", !(await pub()).b.pixels.meta && (await call("GET", "/admin/pixels")).b.pixels.meta.enabled === false);
const e = await call("PUT", "/admin/pixels/tiktok", { pixelId: "x" });
ok("S6 خطأ مفهوم، ومنصة غير معروفة 404", e.status === 400 && e.b.error === "pixel_id_invalid" && (await call("PUT", "/admin/pixels/__proto__", { pixelId: "x" })).status === 404 && (await call("PUT", "/admin/pixels/linkedin", { pixelId: "x" })).status === 404);
ok("S7 الحذف", (await call("DELETE", "/admin/pixels/meta")).status === 200 && !(await call("GET", "/admin/pixels")).b.pixels.meta);
const { rows: log } = await query(`SELECT entity_id, reason FROM admin_action_log WHERE action='ad_pixel_updated' ORDER BY created_at`);
ok("S8 كل تعديل في سجل الإجراءات وبسبب تلقائي", log.length === 5 && log.every((l) => l.reason.length > 5), JSON.stringify(log));
ok("S9 بلا دخول 401، والدعم لا يعدّل", (await call("GET", "/admin/pixels", null, "")).status === 401 && (await call("PUT", "/admin/pixels/meta", { pixelId: "1234567890123456" }, ck(low.id, "support"))).status === 403);

/* نص الخصوصية */
const SQL = fs.readFileSync("db/migrations/048_ad_pixels.sql", "utf8"); const OLD = "- لا نبيع بياناتك، ولا نؤجّرها، ولا نستخدمها في إعلانات.";
const set = (k, val) => query(`INSERT INTO app_settings (key, value, category, description) VALUES ($1, $2::jsonb, 'general', 'x') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [k, JSON.stringify(val)]);
const read = async (k) => (await query(`SELECT value #>> '{}' AS v FROM app_settings WHERE key=$1`, [k])).rows[0].v;
await set("privacy_text", `## أ\n\n- بند\n\n## ما لا نجمعه\n\n${OLD}\n\nوقد نكشف بيانات إذا ألزمنا بذلك نظام.\n\n## ب`); await set("privacy_text_updated_at", "2026-12-23T07:00:00.000Z");
await query(SQL); const t1 = await read("privacy_text"); await query(SQL);
ok("P1 البند يُضاف مرة، وجملة الإعلانات تصير دقيقة، ويتغيّر التاريخ", t1.startsWith("## أ\n\n- بند\n- قياس الإعلانات (بموافقتك وحدها): ") && t1.includes("ولا نستخدم ما تكتبه ولا بيانات حسابك في إعلانات.\n\nوإن وافقت على قياس الإعلانات، وصل إلى منصات الإعلان ما ورد في بنده أعلاه وحده.\n\nوقد نكشف") && !t1.includes("نستخدمها في إعلانات") && t1.split("قياس الإعلانات").length === 3 && (await read("privacy_text")) === t1 && (await read("privacy_text_updated_at")) > "2026-12-24", t1);
await set("privacy_text", "## نص آخر"); await query(SQL); ok("P2 نص آخر لا يُمسّ", (await read("privacy_text")) === "## نص آخر");
ok("P3 إعادة الترحيل لا تغيّر اختيار المالك", (await pub()).b.purchase === true);
await query(`DELETE FROM app_settings WHERE key LIKE 'privacy_text%'`);

for (const [l, p, x] of R) console.log(`${p ? "PASS" : "FAIL"}  ${l}${p ? "" : "  → " + x}`);
const n = R.filter((r) => !r[1]).length; console.log(`\n${R.length - n}/${R.length} passed`);
await pool.end(); process.exit(n ? 1 : 0);

import { query } from "../db/pool.js";
import { decryptSecret, encryptionConfigured } from "./crypto.js";
import { generateInvoicePdf } from "../invoicing/pdf.js";
import { getBillingSettings } from "../billing/config.js";

/* ============================================================
   الربط مع قيود — KANAF-ORD-0056، و0057: سلسلة تنفس بحرية مستقلة (TNFS-INV) عن سلسلة الأكاديمية (AC) في الحساب نفسه (التوثيق: https://apidoc.qoyod.com)

   دفعة ناجحة ← فاتورتنا برقمها ← فاتورة معتمدة في قيود بالرقم نفسه ← سداد مسجَّل عليها ← رمز QR الذي
   أصدره قيود يُطبع على تذكرتنا (KANAF-ORD-0059)، فيستلم العميل وثيقة واحدة بتصميمنا وبياناتها هي المبلَّغ بها الهيئة.

   • لا تكرار: reference في قيود فريد وهو رقم فاتورتنا، ويُبحث به قبل كل إنشاء — فإعادة المحاولة بعد
     انقطاع لا تنشئ فاتورة ثانية. والسداد لا يُسجَّل إن كان المدفوع يغطي الإجمالي.
   • لا بيانات عملاء: كل الفواتير على عميل عام واحد. الفاتورة المبسطة لا تحتاج اسم المشتري، والاشتراك
     في تطبيق دعم نفسي لا يُذاع اسم صاحبه عند طرف ثالث.
   • لا يرمي في مسار الدفع: عطل قيود لا يمسّ دفعة ولا اشتراكاً؛ تُعاد المحاولة تلقائياً.
   • الإشعار الدائن يُسجَّل «يدوياً»: توثيق قيود لا يذكر حقلاً يربطه بالفاتورة الأصلية، والربط شرط نظامي.
   ============================================================ */

const BASE = () => process.env.QOYOD_API_BASE || "https://api.qoyod.com/2.0";
export const CONTACT_NAME = "عملاء تنفس بحرية";
export const PRODUCT_SKU = "TNFS-PLUS";
const MAX_PDF = 5 * 1024 * 1024;
export const MAX_ATTEMPTS = 40;

export class QoyodError extends Error {
  constructor(code, detail = "") { super(detail ? `${code}: ${detail}` : code); this.code = code; }
}

export async function qoyodKey() {
  if (!encryptionConfigured()) return null;
  const { rows: [r] } = await query(`SELECT ciphertext, iv, auth_tag FROM integration_credentials WHERE service = 'qoyod' AND key_name = 'api_key'`);
  return r ? decryptSecret(r) : null;
}

async function call(key, path, { method = "GET", body } = {}) {
  let r;
  try {
    r = await fetch(`${BASE()}${path}`, {
      method, signal: AbortSignal.timeout(20_000),
      headers: { "API-KEY": key, Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (e) { throw new QoyodError(e?.name === "TimeoutError" ? "qoyod_timeout" : "qoyod_unreachable"); }
  const text = await r.text().catch(() => "");
  let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* ردّ غير JSON */ }
  if (r.status === 401 || r.status === 403) throw new QoyodError("qoyod_key_rejected", String(r.status));
  /* 404 على قائمة = لا نتائج (سلوك قيود مع البحث الفارغ غير موثَّق، فيُقبل الشكلان). */
  if (r.status === 404 && method === "GET") return null;
  if (!r.ok) throw new QoyodError("qoyod_rejected", `${r.status} ${text.replace(/\s+/g, " ").slice(0, 300)}`);
  return json;
}
const listOf = (j, ...names) => { for (const n of names) if (Array.isArray(j?.[n])) return j[n]; return []; };
const one = (j, name) => { const v = j?.[name]; return Array.isArray(v) ? v[0] : v; };
const q = (o) => "?" + new URLSearchParams(Object.entries(o).map(([k, v]) => [`q[${k}]`, v])).toString();

/** فحص الاتصال: قراءة واحدة. */
export async function testQoyod(key) {
  if (!key) return { ok: false, error: "missing_fields", need: ["api_key"] };
  try { await call(key, "/accounts"); return { ok: true, httpStatus: 200 }; }
  catch (e) { return { ok: false, error: e.code || "error" }; }
}

/* حسابات التحصيل: ما علّمه قيود بأنه يقبل التحصيل. الحساب الحقيقي أعاد القائمة بلا هذه العلامة (23 ديسمبر 2026)
   مع أن سندات الأكاديمية تُسجَّل على «النقدية في الخزينة 110101» — فالبديل حسابات النقد والبنوك (الرمزان 1101 و1102). */
const flagged = (v) => v === true || /^(true|1|yes)$/i.test(String(v ?? ""));
const active = (a) => !/^inactive$/i.test(String(a.status || ""));
async function collectionAccounts(key) {
  const all = listOf(await call(key, "/accounts"), "accounts").filter(active);
  const marked = all.filter((a) => flagged(a.receive_payments));
  if (marked.length) return marked;
  console.warn(`[qoyod] لا حساب معلَّماً للتحصيل. عدد الحسابات ${all.length}، والحقول: ${Object.keys(all[0] || {}).join(",")}`);
  const cash = (rows) => rows.filter((a) => /^110[12]\d/.test(String(a.code || "")));
  const local = cash(all);
  if (local.length) return local;
  const searched = cash(listOf(await call(key, `/accounts${q({ code_start: "110" })}`).catch(() => null), "accounts").filter(active));
  return searched.length ? searched : all;
}

/** ما يختار منه المالك: المستودع (الفرع)، والحساب الذي تدخل فيه المبالغ. */
export async function qoyodOptions(key) {
  const [inv, acc] = await Promise.all([call(key, "/inventories"), collectionAccounts(key)]);
  const name = (x) => x.ar_name || x.name_ar || x.name || x.name_en || String(x.id);
  return {
    inventories: listOf(inv, "inventories").map((x) => ({ id: Number(x.id), name: name(x) })),
    accounts: acc.map((a) => ({ id: Number(a.id), name: name(a), code: a.code || "" })),
  };
}

async function ensureContact(key) {
  const found = listOf(await call(key, `/customers${q({ name_eq: CONTACT_NAME })}`), "customers").find((c) => c.name === CONTACT_NAME);
  if (found) return Number(found.id);
  const made = one(await call(key, "/customers", { method: "POST", body: { contact: { name: CONTACT_NAME, status: "Active" } } }), "contact");
  if (!made?.id) throw new QoyodError("qoyod_unexpected_response", "customer");
  return Number(made.id);
}

async function ensureProduct(key, priceSar) {
  const found = listOf(await call(key, `/products${q({ sku_eq: PRODUCT_SKU })}`), "products").find((p) => p.sku === PRODUCT_SKU);
  if (found) return Number(found.id);
  const [units, cats, accs] = await Promise.all([call(key, "/product_unit_types"), call(key, "/categories"), call(key, "/accounts")]);
  const unitList = listOf(units, "product_unit_types");
  const unit = unitList.find((u) => /وحدة/.test(u.unit_name || "")) || unitList[0];
  let categoryId = listOf(cats, "categories")[0]?.id;
  if (!categoryId) categoryId = one(await call(key, "/categories", { method: "POST", body: { category: { name: "اشتراكات" } } }), "category")?.id;
  /* حقل type غير مضمون في الرد الحقيقي كعلامة التحصيل: رمز الإيرادات في شجرة قيود يبدأ بـ4. */
  const revenue = listOf(accs, "accounts").filter(active).filter((a) => a.type === "Revenue" || /^4\d{3,}/.test(String(a.code || "")));
  const sales = revenue.find((a) => /المبيعات/.test(a.name_ar || "") || /^sales$/i.test(a.name_en || "")) || revenue[0];
  if (!unit || !categoryId || !sales) throw new QoyodError("qoyod_product_needed", PRODUCT_SKU);
  const made = one(await call(key, "/products", { method: "POST", body: { product: {
    sku: PRODUCT_SKU, name_ar: "اشتراك تنفس+", name_en: "Tanaffus Plus subscription", type: "Service",
    product_unit_type_id: String(unit.id), category_id: String(categoryId), track_quantity: "0",
    sale_item: "1", selling_price: String(priceSar), sales_account_id: String(sales.id), tax_id: "1",
  } } }), "product");
  if (!made?.id) throw new QoyodError("qoyod_unexpected_response", "product");
  return Number(made.id);
}

/** يفعّل الربط بعد أن يتأكد من كل ما تحتاجه الفاتورة. لا يُرسل فاتورة. */
export async function activateQoyod({ inventoryId, accountId, madaAccountId = null, adminId }) {
  const key = await qoyodKey();
  if (!key) throw new QoyodError("qoyod_key_missing");
  const opts = await qoyodOptions(key);
  const inv = opts.inventories.find((x) => x.id === Number(inventoryId));
  const acc = opts.accounts.find((x) => x.id === Number(accountId));
  const mada = madaAccountId ? opts.accounts.find((x) => x.id === Number(madaAccountId)) : null;
  if (!inv || !acc || (madaAccountId && !mada)) throw new QoyodError("qoyod_choice_invalid");
  const { rows: [p] } = await query(`SELECT price_sar FROM subscription_plans WHERE is_active ORDER BY duration_days LIMIT 1`);
  const contactId = await ensureContact(key);
  const productId = await ensureProduct(key, p?.price_sar || "29.00");
  await query(`UPDATE qoyod_settings SET enabled = true, contact_id = $1, product_id = $2, inventory_id = $3, account_id = $4, account_name = $5, mada_account_id = $7, mada_account_name = $8,
                      activated_at = COALESCE(activated_at, now()), updated_by = $6, updated_at = now()`,
    [contactId, productId, inv.id, acc.id, acc.name, adminId, mada?.id ?? null, mada?.name ?? null]);
  return { contactId, productId, inventoryId: inv.id, accountId: acc.id, madaAccountId: mada?.id ?? null };
}
export const deactivateQoyod = (adminId) => query(`UPDATE qoyod_settings SET enabled = false, updated_by = $1, updated_at = now()`, [adminId]);

/** يُنادى داخل معاملة إصدار الوثيقة. بلا تفعيل لا يُكتب صف. */
export function enqueueQoyod(runner, { kind, documentId, reference }) {
  return runner.query(
    `INSERT INTO qoyod_documents (document_id, kind, reference, status, last_error)
     SELECT $1, $2, $3, $4, $5 FROM qoyod_settings WHERE enabled ON CONFLICT (document_id) DO NOTHING`,
    [documentId, kind, reference, kind === "invoice" ? "pending" : "manual", kind === "invoice" ? null : "credit_note_manual"]);
}
/** شرط SQL: وثيقة العميل جاهزة (غير مربوطة بقيود، أو وصل ملف قيود). */
export const documentReadySql = (idExpr) => `NOT EXISTS (SELECT 1 FROM qoyod_documents qd WHERE qd.document_id = ${idExpr} AND qd.kind = 'invoice' AND qd.status <> 'synced')`;

const riyadhDay = (d) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Riyadh", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(d));
const cents = (v) => Math.round(Number(v) * 100);

async function fetchPdf(key, qoyodId) {
  const j = await call(key, `/invoices/${qoyodId}/pdf`);
  let u; try { u = new URL(j?.pdf_file); } catch { throw new QoyodError("qoyod_pdf_unavailable"); }
  const local = process.env.QOYOD_API_BASE && process.env.NODE_ENV !== "production";
  if (!local && (u.protocol !== "https:" || !(u.hostname === "qoyod.com" || u.hostname.endsWith(".qoyod.com")))) throw new QoyodError("qoyod_pdf_host_refused");
  let buf;
  try {
    const r = await fetch(u, { signal: AbortSignal.timeout(20_000), redirect: "error" });
    if (!r.ok) throw new Error(String(r.status));
    buf = Buffer.from(await r.arrayBuffer());
  } catch { throw new QoyodError("qoyod_pdf_unavailable"); }
  if (buf.length > MAX_PDF || buf.subarray(0, 5).toString() !== "%PDF-") throw new QoyodError("qoyod_pdf_invalid");
  return buf;
}

/* رمز الفاتورة: حقول TLV بقاعدة 64. الحقل 6 (بصمة الفاتورة) وما بعده لا يوجد إلا في رمز المرحلة الثانية. */
export function readZatcaQr(text) {
  if (typeof text !== "string" || !/^[A-Za-z0-9+/=\s]{40,4000}$/.test(text)) return null;
  const b = Buffer.from(text, "base64"); const f = {};
  for (let i = 0; i < b.length;) {
    const len = b[i + 1]; const end = i + 2 + len;
    if (len === undefined || end > b.length) return null;
    f[b[i]] = b.subarray(i + 2, end); i = end;
  }
  if (!f[1] || !f[2] || !f[4]) return null;
  return { text: text.replace(/\s+/g, ""), sellerName: f[1].toString("utf8"), vatNumber: f[2].toString("utf8"), total: f[4].toString("utf8"), stamped: Boolean(f[6] && f[7]) };
}

/* قيود يختم الفاتورة ويبلّغ بها بعد اعتمادها بلحظات، فالرمز المختوم قد لا يكون في أول قراءة: نقرأ عدة مرات. */
const QR_TRIES = 7;
const qrDelay = () => (process.env.NODE_ENV !== "production" && process.env.QOYOD_QR_DELAY_MS ? Number(process.env.QOYOD_QR_DELAY_MS) : 3500);
async function fetchQr(find, amountSar) {
  let shape = "none";
  for (let n = 0; n < QR_TRIES; n++) {
    if (n) await new Promise((r) => setTimeout(r, qrDelay()));
    const row = await find();
    for (const raw of [row?.zatca_details?.qr_code, row?.qrcode_string]) {
      if (!raw) continue;
      const qr = readZatcaQr(raw);
      if (!qr) { shape = `unreadable:${String(raw).length}:${/^data:|^https?:/.exec(String(raw))?.[0] || "text"}`; continue; }
      if (cents(qr.total) !== cents(amountSar)) throw new QoyodError("qoyod_total_mismatch", `QR ${qr.total} / ${amountSar}`);
      if (qr.stamped) return { qr, shape: `stamped:try${n + 1}` };
      shape = "unstamped";
    }
  }
  return { qr: null, shape };
}

async function ticketFor(invoiceId, qr) {
  const { rows: [i] } = await query(
    `SELECT i.zatca_invoice_number, i.amount_sar, i.zatca_issued_at, st.*, sp.name AS plan_name, u.name AS user_name
       FROM invoices i JOIN invoice_state st ON st.invoice_id = i.id LEFT JOIN users u ON u.id = i.user_id
       LEFT JOIN subscription_plans sp ON sp.plan_key = i.plan_id WHERE i.id = $1`, [invoiceId]);
  if (!i) throw new QoyodError("invoice_missing");
  const line = i.line_items?.[0] || {};
  const { pdfBuffer } = await generateInvoicePdf({
    qr, settings: { ...(await getBillingSettings()), vatRate: Number(i.vat_rate), pricesIncludeVat: i.prices_include_vat },
    taxSettings: { legalName: i.seller_legal_name, vatNumber: i.seller_vat_number, address: i.seller_address },
    invoice: {
      invoiceNumber: i.zatca_invoice_number, planName: String(line.description || "").split("— ").pop() || i.plan_name, totalSar: i.amount_sar, discountSar: i.discount_sar,
      issuedAt: i.zatca_issued_at, buyerName: i.buyer_name || i.user_name, buyerEmail: i.buyer_email,
      periodStart: i.period_start, periodEnd: i.period_end, paymentMethod: line.payment_method, paymentBrand: line.payment_brand,
    },
  });
  return pdfBuffer;
}

async function pushInvoice(key, s, doc) {
  const { rows: [i] } = await query(
    `SELECT i.id, i.amount_sar, i.zatca_issued_at, sp.name AS plan_name, st.vat_rate,
            (SELECT p.card_brand FROM payments p WHERE p.invoice_id = i.id AND p.status IN ('paid', 'refunded', 'partially_refunded') ORDER BY p.captured_at DESC NULLS LAST, p.created_at DESC LIMIT 1) AS card_brand
       FROM invoices i LEFT JOIN subscription_plans sp ON sp.plan_key = i.plan_id LEFT JOIN invoice_state st ON st.invoice_id = i.id
      WHERE i.id = $1`, [doc.document_id]);
  if (!i) throw new QoyodError("invoice_missing");
  const find = async () => listOf(await call(key, `/invoices${q({ reference_eq: doc.reference })}`), "invoices").find((x) => x.reference === doc.reference);
  let inv = doc.qoyod_id ? one(await call(key, `/invoices/${doc.qoyod_id}`), "invoice") : await find();
  if (!inv) {
    const day = riyadhDay(i.zatca_issued_at);
    inv = one(await call(key, "/invoices", { method: "POST", body: { invoice: {
      contact_id: Number(s.contact_id), reference: doc.reference, description: `اشتراك تنفس+ — ${i.plan_name || ""}`.trim(),
      issue_date: day, due_date: day, status: "Approved", inventory_id: Number(s.inventory_id),
      payment_method: 48, // بطاقة بنكية (ميسر) — القيمة المجرَّبة في ربط الأكاديمية
      line_items: [{ product_id: Number(s.product_id), description: i.plan_name || "", quantity: 1, unit_price: Number(i.amount_sar),
        tax_percent: Number((Number(i.vat_rate ?? 0.15) * 100).toFixed(2)), is_inclusive: true }],
    } } }), "invoice");
  }
  if (!inv?.id) throw new QoyodError("qoyod_unexpected_response", "invoice");
  await query(`UPDATE qoyod_documents SET qoyod_id = $2, updated_at = now() WHERE document_id = $1`, [doc.document_id, inv.id]);
  if (cents(inv.total) !== cents(i.amount_sar)) throw new QoyodError("qoyod_total_mismatch", `${inv.total} / ${i.amount_sar}`);
  if (inv.status === "Draft") throw new QoyodError("qoyod_invoice_draft");
  if (cents(inv.due_amount ?? inv.total) > 0) { // المتبقي في قيود — لا يُسجَّل سداد ثانٍ
    await call(key, "/invoice_payments", { method: "POST", body: { invoice_payment: {
      reference: `PAY-${doc.reference}`, invoice_id: String(inv.id), account_id: String(/^mada$/i.test(i.card_brand || "") && s.mada_account_id ? s.mada_account_id : s.account_id),
      date: riyadhDay(i.zatca_issued_at), amount: Number(i.amount_sar).toFixed(2) } } });
  }
  /* الرمز المختوم شرط الوثيقة. إن لم يظهر حتى المحاولة الرابعة (نحو 35 دقيقة) يستلم العميل ملف قيود نفسه بدل أن ينتظر. */
  const { qr, shape } = await fetchQr(find, i.amount_sar);
  if (!qr && doc.attempts < 4) throw new QoyodError("qoyod_qr_pending", shape);
  const pdf = qr ? await ticketFor(i.id, qr) : await fetchPdf(key, inv.id);
  console.log(`[qoyod] ${doc.reference}: ${qr ? "تذكرة برمز قيود" : "ملف قيود"} (${shape})`);
  await query(`UPDATE invoices SET pdf_data = $2, updated_at = now() WHERE id = $1`, [i.id, pdf]);
}

/* أعطال لا تحلّها إعادة المحاولة وحدها: تتوقف وتظهر للمالك. */
const STOP = new Set(["qoyod_total_mismatch", "qoyod_invoice_draft", "invoice_missing"]);

/** يعالج وثيقة واحدة إن كانت مستحقّة. لا يرمي. يعيد true عند الاكتمال. */
export async function syncQoyodDocument(documentId) {
  let doc;
  try {
    const { rows: [s] } = await query(`SELECT * FROM qoyod_settings WHERE enabled`);
    if (!s) return false;
    ({ rows: [doc] } = await query(
      `UPDATE qoyod_documents SET status = 'processing', attempts = attempts + 1, next_attempt_at = now() + interval '5 minutes', updated_at = now()
        WHERE document_id = $1 AND kind = 'invoice' AND (status = 'pending' OR (status = 'processing' AND next_attempt_at < now())) RETURNING *`, [documentId]));
    if (!doc) return false;
    const key = await qoyodKey();
    if (!key) throw new QoyodError("qoyod_key_missing");
    await pushInvoice(key, s, doc);
    await query(`UPDATE qoyod_documents SET status = 'synced', last_error = NULL, updated_at = now() WHERE document_id = $1`, [documentId]);
    return true;
  } catch (e) {
    const code = e instanceof QoyodError ? e.message : "internal_error";
    console.error(`[qoyod] تعذّر إكمال الفاتورة ${doc?.reference || documentId}: ${code}`);
    if (doc) {
      const stop = STOP.has(e.code) || doc.attempts >= MAX_ATTEMPTS;
      await query(`UPDATE qoyod_documents SET status = $2, last_error = $3, next_attempt_at = now() + make_interval(mins => $4), updated_at = now() WHERE document_id = $1`,
        [documentId, stop ? "failed" : "pending", code.slice(0, 500), Math.min(360, 5 * 2 ** Math.min(doc.attempts - 1, 7))]).catch(() => {});
    }
    return false;
  }
}

/* النداء الفوري بعد الدفع: وعد واحد لكل فاتورة ينتظره بريد التأكيد بمهلة. */
const inflight = new Map();
export function kickQoyod(documentId) {
  if (!documentId) return Promise.resolve(false);
  if (!inflight.has(documentId)) inflight.set(documentId, syncQoyodDocument(documentId).finally(() => inflight.delete(documentId)));
  return inflight.get(documentId);
}
export async function waitQoyod(documentId, ms = 45_000) {
  let t; const r = await Promise.race([kickQoyod(documentId), new Promise((res) => { t = setTimeout(() => res(false), ms); })]);
  clearTimeout(t); return r;
}

let sweeping = false;
export async function sweepQoyod(limit = 20) {
  if (sweeping) return 0;
  sweeping = true;
  try {
    const { rows } = await query(`SELECT document_id FROM qoyod_documents WHERE kind = 'invoice' AND status IN ('pending', 'processing') AND next_attempt_at < now()
        AND EXISTS (SELECT 1 FROM qoyod_settings WHERE enabled) ORDER BY created_at LIMIT $1`, [limit]);
    let n = 0; for (const r of rows) if (await kickQoyod(r.document_id)) n++;
    return n;
  } catch (e) { console.error("[qoyod] تعذّر المسح:", e?.code || "error"); return 0; } finally { sweeping = false; }
}
export function startQoyodSweep(everyMs = 5 * 60_000) { const t = setInterval(() => { sweepQoyod(); }, everyMs); t.unref(); return t; }

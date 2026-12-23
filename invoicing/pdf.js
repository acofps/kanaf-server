import QRCode from "qrcode";
import { buildZatcaQrPayload } from "./zatca.js";
import { splitVat, formatVatRate, BILLING_FALLBACK } from "../billing/config.js";
import { renderHtmlToPdf } from "./render.js";
import { buildTicketHtml } from "./ticket.js";

/**
 * ============================================================
 * توليد الفاتورة الضريبية وإشعار الدائن
 * ============================================================
 *
 * ما تغيّر عن النسخة السابقة
 * --------------------------
 * كانت الوثيقة تُرسم بـpdfkit سطراً سطراً مع «تشكيل» عربي يدوي.
 * pdfkit لا يصل الحروف ولا يطبّق bidi، والحيلة اليدوية تعتمد على
 * كتلة Presentation Forms-B التي لا يحتوي عليها خط التطبيق أصلاً،
 * فخرجت الفاتورة الأولى بحروف مقطّعة مقلوبة. الآن تُبنى الوثيقة
 * HTML وتُطبع في Chromium الذي يملك تشكيلاً كاملاً — انظر
 * render.js و ticket.js.
 *
 * ما لم يتغيّر عمداً
 * ------------------
 * توقيع الدالتين ومخرجاتهما كما هي: { pdfBuffer, qrPayload,
 * subtotalSar, vatSar, totalSar }. الأرقام تُحسب بنفس splitVat
 * ونفس القيمة بالضبط تدخل في حمولة TLV وفي نص الوثيقة، فلا يقول
 * الرمز رقماً ويقول المطبوع غيره.
 *
 * الفشل يُرمى للأعلى ولا يُبتلع هنا: كل استدعاء يجري في مسار
 * مستقل بعد ترسيب معاملة المال (issueInvoiceDocument /
 * issueCreditNoteDocument)، فرمي الاستثناء لا يهدّد دفعة ولا
 * اشتراكاً — وهذا هو الترتيب الذي أُصلح بعد حادثة الدفعة المفقودة.
 */

/**
 * اسم وسيلة الدفع كما يراها العميل.
 *
 * `method` هو source.type من ميسر و`brand` هو source.company.
 * نعرض ما استُخدم فعلاً لا ما نفترضه؛ وإن لم تصلنا الوسيلة
 * (دفعة قديمة مثلاً) نعرض شرطة بدل تخمين.
 */
export function paymentInstrumentLabel(method, brand) {
  const m = String(method || "").toLowerCase().replace(/[\s_-]/g, "");
  const b = String(brand || "").toLowerCase().replace(/[\s_-]/g, "");

  if (m === "applepay") return "Apple Pay";
  if (m === "samsungpay") return "Samsung Pay";
  if (m === "googlepay") return "Google Pay";
  if (m === "stcpay") return "STC Pay";
  if (m === "sadad") return "سداد";
  if (m === "banktransfer" || m === "bank") return "تحويل بنكي";

  if (b === "mada") return "مدى";
  if (b === "visa") return "Visa";
  if (b === "master" || b === "mastercard") return "Mastercard";
  if (b === "amex" || b === "americanexpress") return "Amex";
  if (b) return brand;

  if (m === "creditcard" || m === "card") return "بطاقة";
  return null;
}

/* المطبوع بتوقيت الرياض («23 ديسمبر 2026، 4:29 م»)، ورمز QR يحمل اللحظة نفسها بصيغة UTC (KANAF-ORD-0056). */
const RIYADH = { timeZone: "Asia/Riyadh", calendar: "gregory", numberingSystem: "latn" };
const dayFmt = new Intl.DateTimeFormat("ar-SA", { ...RIYADH, day: "numeric", month: "long", year: "numeric" });
const timeFmt = new Intl.DateTimeFormat("ar-SA", { ...RIYADH, hour: "numeric", minute: "2-digit", hour12: true });
const clean = (s) => s.replace(/[\u200e\u200f\u061c]/g, "").replace(/\u202f|\u00a0/g, " ");
const dayLabel = (d) => clean(dayFmt.format(new Date(d))).replace(/ هـ| م$/, "");
const stampLabel = (d) => `${dayLabel(d)}، ${clean(timeFmt.format(new Date(d)))}`;
const qrStamp = (date) => date.toISOString().replace(/\.\d{3}Z$/, "Z");

/**
 * يرسم الوثيقة بشكل التذكرة. `qr` = رمز قيود (المرحلة الثانية) إن وُجد: { text, sellerName, vatNumber }؛
 * وبدونه يُبنى رمز المرحلة الأولى من البيانات نفسها.
 */
async function renderDocument({ kind, number, issuedAt, taxSettings, settings, totalSar, discountSar = 0, qr = null, ...rest }) {
  const { subtotal, vat, total } = splitVat(totalSar, settings);
  const qrPayload = qr?.text || buildZatcaQrPayload({
    sellerName: taxSettings.legalName, vatNumber: taxSettings.vatNumber,
    timestampIso: qrStamp(issuedAt), invoiceTotal: total, vatTotal: vat,
  });
  const html = buildTicketHtml({
    ...rest, kind, number,
    issuedAt: stampLabel(issuedAt),
    seller: { name: qr?.sellerName || taxSettings.legalName, vatNumber: qr?.vatNumber || taxSettings.vatNumber, address: taxSettings.address || null },
    vatLabel: formatVatRate(settings.vatRate),
    qrDataUrl: await QRCode.toDataURL(qrPayload, { width: 660, margin: 0, errorCorrectionLevel: "L" }),
    totals: { gross: Number(total) + Number(discountSar || 0), discount: Number(discountSar || 0), subtotal, vat, total },
  });
  return { pdfBuffer: await renderHtmlToPdf(html), qrPayload, subtotalSar: subtotal, vatSar: vat, totalSar: total };
}

/**
 * فاتورة ضريبية مبسطة.
 * `invoice`: { invoiceNumber, planName, totalSar, discountSar, issuedAt, buyerEmail, buyerName,
 *              periodStart, periodEnd, paymentMethod, paymentBrand }
 * `discountSar` هو الخصم المطبَّق قبل الوصول إلى `totalSar`؛ نعرضه ولا نطرحه مرة أخرى.
 */
export function generateInvoicePdf({ taxSettings, invoice: i, settings = BILLING_FALLBACK, qr = null }) {
  return renderDocument({
    kind: "invoice", number: i.invoiceNumber, issuedAt: new Date(i.issuedAt), taxSettings, settings, qr,
    totalSar: i.totalSar, discountSar: i.discountSar,
    buyer: { name: i.buyerName, email: i.buyerEmail },
    plan: `تنفس+ — ${i.planName}`,
    period: i.periodStart && i.periodEnd ? { from: dayLabel(i.periodStart), to: dayLabel(i.periodEnd) } : null,
    instrument: paymentInstrumentLabel(i.paymentMethod, i.paymentBrand),
  });
}

/** إشعار دائن يصحّح فاتورة صدرت: الإشارة إلى رقم الفاتورة الأصلية إلزامية. */
export function generateCreditNotePdf({ taxSettings, creditNote: c, settings = BILLING_FALLBACK }) {
  return renderDocument({
    kind: "credit_note", number: c.creditNoteNumber, issuedAt: new Date(c.issuedAt), taxSettings, settings,
    totalSar: c.totalSar, originalInvoiceNumber: c.originalInvoiceNumber, reason: c.reason || null,
    buyer: { name: c.buyerName, email: c.buyerEmail },
    plan: `تنفس+ — ${c.planName}`,
    instrument: paymentInstrumentLabel(c.paymentMethod, c.paymentBrand),
  });
}

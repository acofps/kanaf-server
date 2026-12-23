import { fontFaces } from "./fonts.js";
import { KANAF_LOGO_PNG_BASE64 } from "./assets/logo.js";

/* ============================================================
   الفاتورة الضريبية المبسطة بشكل تذكرة — KANAF-ORD-0059 (طلب المالك 23 ديسمبر 2026)

   أرقامها وضريبتها ورقمها هي نفسها المرسلة إلى قيود. ورمز QR هو رمز قيود (المرحلة الثانية) حين يكون
   الربط مفعّلاً، واسم المنشأة ورقمها الضريبي يُقرآن من الرمز نفسه، فلا يقول المطبوع غير ما يقوله الرمز.
   والإشعار الدائن بالشكل نفسه (kind = "credit_note") مع رقم الفاتورة الأصلية وسبب الاسترداد.
   ============================================================ */

const esc = (v) => String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const money = (n) => Number(n || 0).toFixed(2);

const css = () => `
${fontFaces()}
@page{size:120mm 248mm;margin:0}
*{box-sizing:border-box;margin:0;padding:0}
html{-webkit-print-color-adjust:exact;print-color-adjust:exact}
body{font-family:"Kanaf","IBM Plex Sans Arabic",sans-serif;background:#ECE6F2;color:#2E2638;font-size:10pt;line-height:1.6;min-height:248mm;padding:8mm 9mm;display:flex;justify-content:center;align-items:center}
.n{direction:ltr;unicode-bidi:isolate;font-variant-numeric:tabular-nums;display:inline-block}
.ticket{width:102mm;background:#fff;border-radius:6mm;overflow:hidden}
.top{background:#735890;color:#fff;padding:6mm 7mm 6.5mm}
.brand{display:flex;justify-content:space-between;align-items:center}
.brand span.lg{background:#fff;border-radius:3mm;padding:1.6mm 3mm;display:inline-flex}
.brand img{height:9.5mm;display:block}
.brand div{display:flex;align-items:center;gap:3mm;font-size:12pt;font-weight:700}
.paid{border:1px solid rgba(255,255,255,.65);border-radius:99px;padding:.6mm 3.4mm;font-size:8.6pt;font-weight:700}
.top h1{font-size:12.5pt;font-weight:700;margin-top:5mm;line-height:1.4}
.top .no{font-size:10pt;opacity:.92}
.sum{display:flex;justify-content:space-between;align-items:flex-end;margin-top:4mm}
.sum small{font-size:8.6pt;opacity:.92;line-height:1.5}
.sum b{font-size:25pt;line-height:1;font-weight:700}
.sum b i{font-style:normal;font-size:10.5pt;font-weight:400;margin-right:1.6mm}
.sec{padding:4.6mm 7mm}
.row{display:flex;justify-content:space-between;gap:5mm;padding:1.05mm 0}
.row dt{color:#6E647C;white-space:nowrap}
.row dd{font-weight:700;text-align:left;overflow-wrap:anywhere}
.row.total{margin-top:1.4mm;padding-top:2.2mm;border-top:1px solid #E4DCEC;font-size:11.5pt}
.row.total dt{color:#2E2638;font-weight:700}
.row.total dd{color:#735890}
.cut{position:relative;height:0;border-top:.55mm dashed #CFC3DB;margin:0 6.5mm}
.cut::before,.cut::after{content:"";position:absolute;top:-3.7mm;width:7mm;height:7mm;border-radius:50%;background:#ECE6F2}
.cut::before{right:-10mm}.cut::after{left:-10mm}
.stub{display:flex;gap:5mm;align-items:center;padding:5.4mm 7mm 6mm}
.stub img{width:33mm;height:33mm;flex:none;display:block}
.stub p{font-size:9pt;line-height:1.65;overflow-wrap:anywhere}
.stub strong{display:block;font-size:10.5pt;line-height:1.5;margin-bottom:1mm}
.stub .m{color:#6E647C}
`;

const row = (label, value, num = false) => (value ? `<div class="row"><dt>${esc(label)}</dt><dd>${num ? `<span class="n">${esc(value)}</span>` : esc(value)}</dd></div>` : "");

/**
 * doc: { kind, number, issuedAt, seller{name,vatNumber,address}, buyer{name,email}, plan, period{from,to}, instrument,
 *        originalInvoiceNumber, reason, vatLabel, qrDataUrl, totals{gross,discount,subtotal,vat,total} }
 */
export function buildTicketHtml(doc) {
  const t = doc.totals;
  const credit = doc.kind === "credit_note";
  const totalLabel = credit ? "المبلغ المسترد شامل الضريبة" : "الإجمالي شامل الضريبة";
  return `<!doctype html>
<html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${credit ? "إشعار دائن" : "فاتورة"} ${esc(doc.number)}</title><style>${css()}</style></head>
<body><main class="ticket">
<div class="top">
  <div class="brand"><div><span class="lg"><img src="data:image/png;base64,${KANAF_LOGO_PNG_BASE64}" alt="تنفس بحرية"></span>تنفس بحرية</div><span class="paid">${credit ? "مسترد" : "مدفوعة"}</span></div>
  <h1>${credit ? "إشعار دائن لفاتورة ضريبية مبسطة" : "فاتورة ضريبية مبسطة"}</h1>
  <div class="no"><span class="n">${esc(doc.number)}</span></div>
  <div class="sum"><small>${credit ? "المبلغ المسترد" : "الإجمالي"}<br>شامل الضريبة</small><b><span class="n">${money(t.total)}</span><i>ريال</i></b></div>
</div>
<dl class="sec">
  ${row("العميل", doc.buyer.name || doc.buyer.email)}
  ${credit ? row("الفاتورة الأصلية", doc.originalInvoiceNumber, true) + row("السبب", doc.reason) : ""}
  ${row("الاشتراك", doc.plan)}
  ${row("من", doc.period?.from)}
  ${row("إلى", doc.period?.to)}
  ${row("تاريخ الإصدار", doc.issuedAt)}
  ${row("وسيلة الدفع", doc.instrument)}
</dl>
<div class="cut"></div>
<dl class="sec">
  ${Number(t.discount) > 0 ? row("السعر", `${money(t.gross)}`, true) + row("الخصم", `${money(t.discount)}`, true) : ""}
  ${row("المبلغ قبل الضريبة", money(t.subtotal), true)}
  ${row(`ضريبة القيمة المضافة ${doc.vatLabel}`, money(t.vat), true)}
  <div class="row total"><dt>${totalLabel}</dt><dd><span class="n">${money(t.total)}</span> ريال</dd></div>
</dl>
<div class="cut"></div>
<div class="stub">
  <img src="${esc(doc.qrDataUrl)}" alt="رمز الفاتورة الضريبية">
  <p><strong>${esc(doc.seller.name)}</strong><span class="m">الرقم الضريبي</span><br><span class="n">${esc(doc.seller.vatNumber)}</span>${doc.seller.address ? `<br><span class="m">${esc(doc.seller.address)}</span>` : ""}</p>
</div>
</main></body></html>`;
}

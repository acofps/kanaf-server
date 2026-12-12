import React, { useState } from "react";
import { AlertTriangle } from "lucide-react";
import { api } from "./api.js";
import { C } from "./theme.js";
import { Button, ErrorBar, Field, Input, Modal } from "./ui.jsx";

/* ============================================================
   نافذة الاسترداد — مصدر واحد (KANAF-ORD-0035/5).

   نُقلت كما هي من pages/Billing.jsx لتستعملها «المالية ← المدفوعات»
   و«الفواتير» معاً، لا نسخة ثانية. الاسترداد مربوط **بالدفعة** لا
   بالفاتورة، والنداء الوحيد هو POST /admin/billing/payments/:id/refund
   (api.refundPayment) — المسار نفسه ومنطق الإشعار الدائن نفسه في الخادم.

   payment: { id, amount, currency, user_email, refundable }
   ============================================================ */

export const money = (v, cur = "SAR") => `${Number(v || 0).toFixed(2)} ${cur === "SAR" ? "ر.س" : cur}`;

export function RefundModal({ payment, onClose, onDone }) {
  const [amount, setAmount] = useState("");
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  React.useEffect(() => { setAmount(""); setConfirm(false); setErr(""); setBusy(false); }, [payment?.id]);
  if (!payment) return null;
  const n = amount === "" ? payment.refundable : Number(amount);
  const kind = amount === "" || n >= payment.refundable ? "كامل المتبقّي" : "جزئي";
  const submit = async () => {
    if (busy) return;
    if (!(n > 0) || n > payment.refundable) { setErr(`المبلغ بين 0.01 و${payment.refundable.toFixed(2)}.`); return; }
    if (!confirm) { setErr("أكّد أنك تفهم أثر الاسترداد."); return; }
    setBusy(true); setErr("");
    try { const res = await api.refundPayment(payment.id, amount === "" ? undefined : n); onDone(res); onClose(); }
    catch (e) { setErr(e?.arabic || "تعذّر الاسترداد."); }
    finally { setBusy(false); }
  };
  return (
    <Modal open={!!payment} onClose={busy ? () => {} : onClose} title="استرداد مبلغ">
      <p className="text-xs leading-6 mb-3" style={{ color: C.textMuted }}>
        {payment.user_email} · الدفعة <span dir="ltr">{money(payment.amount, payment.currency)}</span> · المتبقّي القابل للاسترداد <b dir="ltr">{money(payment.refundable, payment.currency)}</b>
      </p>
      <div className="rounded-xl p-3 mb-3 text-[11px] leading-6" style={{ background: C.crisisSoft, color: C.crisis }}>
        <AlertTriangle size={12} className="inline ml-1" />
        يُنفَّذ لدى المزوّد فعلاً ويُرجع المال لوسيلة الدفع، ويصدر إشعاراً دائناً بترقيم رسمي لا يُحذف. الاسترداد الكامل يقطع وصول المستخدم فوراً.
        لا يُتراجع عنه من هنا. إن رفض المزوّد لا يتغيّر شيء عندنا.
      </div>
      <Field label="المبلغ بالريال" hint="اتركه فارغاً لاسترداد كامل المتبقّي.">
        <Input type="number" step="0.01" min="0.01" max={payment.refundable} value={amount} onChange={(e) => setAmount(e.target.value)} placeholder={payment.refundable.toFixed(2)} dir="ltr" />
      </Field>
      <label className="flex items-center gap-2 text-xs mt-2" style={{ color: C.text }}>
        <input type="checkbox" checked={confirm} onChange={(e) => setConfirm(e.target.checked)} />
        أؤكد استرداد <b dir="ltr">{Number.isFinite(n) ? money(n, payment.currency) : "—"}</b> ({kind}).
      </label>
      <ErrorBar error={err} />
      <div className="flex gap-2 mt-4">
        <Button variant="danger" onClick={submit} busy={busy} disabled={busy}>تنفيذ الاسترداد</Button>
        <Button variant="ghost" onClick={onClose} disabled={busy}>إلغاء</Button>
      </div>
    </Modal>
  );
}

import React, { useState } from "react";
import {
  Download, RotateCcw, RefreshCw, Eye, AlertTriangle, CheckCircle2, BadgeCheck, UserPlus, UserMinus, CalendarX, Coins, Undo2, Wallet, CircleCheck,
  CircleX, Percent, Webhook, ShieldQuestion, CreditCard, Archive,
} from "lucide-react";
import { api } from "../api.js";
import { BILLING_TABS as TABS } from "../sections.js";
import { Link, useQueryState } from "../router.js";
import { UserLink } from "./Users.jsx";
import { C, can, fmtDate, fmtDateTime } from "../theme.js";
import {
  Card, PageTitle, Button, Badge, Spinner, Empty, ErrorBar, Table, Td, Pager, useAsync,
  Field, Input, Select, SearchBox, Modal, Screen, ConfirmPrompt, Tabs, Tiles,
} from "../ui.jsx";

/* ============================================================
   المالية — KANAF-ORD-0001 R15-09

   مسارات /admin/billing/* كانت مبنية ومختبرة في الخادم منذ المرحلة 3
   بلا شاشة واحدة: الاشتراكات، المدفوعات، الاسترداد، المطابقة،
   الاستردادات، المؤشرات، تقرير التكامل، أحداث الدفع وإعادة تشغيلها.

   قواعد هذه الشاشة:
   • لا منطق حسابات هنا: كل رقم من الخادم (نفس الاستعلامات التي يستعملها
     التصدير)، ولا تعديل يدوي لفاتورة أو دفعة.
   • كل تبويب يظهر بصلاحيته، وكل زر بصلاحيته — والخادم يفرض بمعزل عنها.
   • كل إجراء يحرّك مالاً أو يغيّر حالة: تأكيد بنقرة، ويُسجَّل (في سجل
     التدقيق)، ونص يشرح أثره قبل التنفيذ، وزر يتعطّل أثناء التنفيذ.
   • الحمولة الخام لأحداث الدفع للمالك وحده (webhooks:view_payload)،
     والسر منزوع منها عند التخزين أصلاً — لا يُعرض حتى للمالك.
   ============================================================ */


const SUB_STATUS = { active: "نشط", trialing: "تجربة", canceling: "ينتهي بنهاية المدة", past_due: "تعثّر سداد", expired: "منتهٍ", canceled: "ملغى" };
const PAY_STATUS = { paid: "مدفوعة", failed: "فاشلة", refunded: "مستردة", partially_refunded: "مستردة جزئياً", initiated: "بدأت", pending: "معلّقة", voided: "ملغاة" };
const EVT_STATUS = { processed: "عولج", failed: "فشل", ignored: "تُجوهل", received: "استُلم", processing: "قيد المعالجة" };
/* نتيجة معالجة الحدث كما يعيدها الخادم (payments/) — ما ليس هنا يُعرض رمزه كما هو. */
const OUTCOME = {
  subscription_activated: "فُعّل الاشتراك", renewal_activated: "جُدّد الاشتراك", payment_already_recorded: "الدفعة مسجّلة من قبل", unmatched_invoice: "لا فاتورة تطابقه",
  unmatched_payment: "لا دفعة تطابقه", payment_voided: "أُلغيت الدفعة", refund_already_recorded: "الاسترداد مسجّل من قبل", refund_verified: "تأكّد الاسترداد",
  refunded_full: "استُرد كامل المبلغ", refunded_partial: "استُرد جزء من المبلغ", payment_failed_no_entitlement_granted: "فشلت الدفعة ولم يُفعّل شيء", renewal_failed_marked_past_due: "فشل التجديد وصار متأخر الدفع",
  ignored_out_of_order_after_success: "وصل متأخراً بعد نجاح الدفعة فتُجوهل", paid_but_unknown_plan_needs_reconciliation: "دُفع لباقة غير معروفة — يحتاج مطابقة",
  provider_unavailable: "تعذّر الوصول إلى المزوّد", renewed: "جُدّد", stopped: "توقّف التجديد", unknown: "النتيجة غير مؤكدة", not_claimed: "عولج من طلب آخر", error: "خطأ", ignored: "لا يعنينا هذا الحدث",
};
const outcomeAr = (o) => (o ? OUTCOME[o] || (String(o).startsWith("held:") ? "حُجز لعدم المطابقة" : <span dir="ltr">{o}</span>) : "—");
const outcomeText = (o) => OUTCOME[o] || (String(o).startsWith("held:") ? "حُجز لعدم المطابقة" : o);
const money = (v, cur = "SAR") => `${Number(v || 0).toFixed(2)} ${cur === "SAR" ? "ر.س" : cur}`;

export default function Billing({ me, toast, route = [] }) {
  const tabs = TABS.filter((t) => can(me, t.perm));
  /* KANAF-ORD-0013 §3: التبويب في المسار /billing/<tab>، وحمولة الحدث صفحة /billing/events/<id> */
  if (route[0] === "events" && route[1] && can(me, "webhooks:view_payload")) return <PayloadScreen id={route[1]} />;
  const tab = tabs.some((t) => t.key === route[0]) ? route[0] : (tabs[0]?.key || "kpis");
  if (!tabs.length) return <Empty>صلاحيتك لا تشمل أي شاشة مالية.</Empty>;
  return (
    <div>
      <PageTitle title="المالية" subtitle="المدفوعات والاستردادات والمؤشرات. لا تُعدَّل دفعة يدوياً، وكل إجراء مالي يُسجَّل باسم من نفّذه." />
      <Tabs label="أقسام المالية" items={tabs.map((t) => ({ key: t.key, to: `/billing/${t.key}`, label: t.label, icon: t.icon, on: tab === t.key }))} />
      {tab === "kpis" && <Kpis />}
      {tab === "subscriptions" && <Subscriptions me={me} />}
      {tab === "payments" && <Payments me={me} toast={toast} />}
      {tab === "refunds" && <Refunds />}
      {tab === "events" && <Events me={me} toast={toast} />}
      {tab === "holds" && <Holds me={me} toast={toast} />}
      {tab === "integrity" && <Integrity />}
    </div>
  );
}

/* ---------------- المؤشرات ---------------- */
function Kpis() {
  const [from, setFrom] = useQueryState("from", "");
  const [to, setTo] = useQueryState("to", "");
  const state = useAsync(() => api.billingKpis({ from, to }), [from, to]);
  const d = state.data;
  const k = d?.kpis || {};
  const defs = d?.definitions || {};
  const items = [
    ["grossRevenue", "الإيراد الإجمالي", Coins, "carts", true], ["refunds", "الاستردادات", Undo2, "amber", true], ["netRevenue", "صافي الإيراد", Wallet, "green", true],
    ["activeSubscriptions", "اشتراكات فعّالة الآن", BadgeCheck, "subscribers"], ["newSubscriptionsInRange", "اشتراكات جديدة في الفترة", UserPlus, "users"],
    ["canceledInRange", "إلغاءات في الفترة", UserMinus, "crisis"], ["scheduledToCancel", "ستنتهي بنهاية مدتها", CalendarX, "amber"],
    ["successfulPayments", "دفعات ناجحة", CircleCheck, "green"], ["failedPayments", "دفعات فاشلة", CircleX, "crisis"], ["paymentSuccessRate", "نسبة نجاح الدفع %", Percent, "invoices"],
  ];
  return (
    <Card>
      <div className="flex gap-3 mb-4 flex-wrap items-end">
        <Field label="من"><Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></Field>
        <Field label="إلى"><Input type="date" value={to} onChange={(e) => setTo(e.target.value)} /></Field>
        {d && <span className="text-[12px] pb-3" style={{ color: C.textMuted }}>الفترة: من <bdi dir="ltr">{d.range.from}</bdi> إلى <bdi dir="ltr">{d.range.to}</bdi> بتوقيت الرياض</span>}
      </div>
      <ErrorBar error={state.error} />
      {state.loading ? <div className="py-8 flex justify-center"><Spinner /></div> : d && (
        <Tiles wide items={items.map(([key, label, icon, tone, isMoney]) => ({
          key, label, icon, tone, hint: defs[key],
          value: k[key] === null || k[key] === undefined ? "—" : isMoney ? money(k[key], d.currency) : k[key],
        }))} />
      )}
    </Card>
  );
}

/* ---------------- الاشتراكات ---------------- */
function Subscriptions({ me }) {
  const [page, setPage] = useQueryState("page", 1);
  const [search, setSearch] = useQueryState("q", "");
  const [status, setStatus] = useQueryState("status", "all");
  const params = { page, search, status };
  const state = useAsync(() => api.billingSubscriptions(params), [page, search, status]);
  const rows = state.data?.subscriptions || [];
  return (
    <Card>
      <div className="filters flex gap-2 mb-4 flex-wrap items-center">
        <div className="flex-1 min-w-[200px]"><SearchBox value={search} onChange={(v) => { setSearch(v); setPage(1); }} placeholder="بحث بالاسم أو البريد أو المعرّف" /></div>
        <Select value={status} onChange={(e) => { setStatus(e.target.value); setPage(1); }}>
          <option value="all">كل الحالات</option>
          {Object.entries(SUB_STATUS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
        </Select>
        {can(me, "exports:billing") && <a href={api.exportUrl("subscriptions", { search, status })}><Button size="sm" variant="ghost"><Download size={14} /> تصدير المعروض</Button></a>}
      </div>
      <ErrorBar error={state.error} />
      {state.loading ? <div className="py-8 flex justify-center"><Spinner /></div> : rows.length === 0 ? <Empty icon={BadgeCheck}>لا اشتراكات بهذا الاختيار.</Empty> : (
        <Table head={["المستخدم", "الباقة", "الحالة الفعلية", "يتجدد / ينتهي", "السعر", "أُنشئ"]}>
          {rows.map((s) => (
            <tr key={s.id}>
              <Td><div><UserLink id={s.user_id} name={s.user_name} email={s.user_email} /></div><div className="text-[11px]" style={{ color: C.textFaint }} dir="ltr">{s.user_email}</div></Td>
              <Td>{s.plan_name || s.plan_id}</Td>
              <Td><Badge color={s.entitled ? "green" : "textMuted"}>{SUB_STATUS[s.status] || s.status}</Badge></Td>
              <Td>{s.renewal_date ? fmtDate(s.renewal_date) : "—"}</Td>
              <Td dir="ltr">{s.plan_price_sar ? money(s.plan_price_sar, s.currency) : "—"}</Td>
              <Td>{fmtDate(s.created_at)}</Td>
            </tr>
          ))}
        </Table>
      )}
      <Pager page={page} totalPages={state.data?.totalPages} total={state.data?.total} onPage={setPage} />
    </Card>
  );
}

/* ---------------- المدفوعات + الاسترداد + المطابقة ---------------- */
function Payments({ me, toast }) {
  const [page, setPage] = useQueryState("page", 1);
  const [search, setSearch] = useQueryState("q", "");
  const [status, setStatus] = useQueryState("status", "all");
  const state = useAsync(() => api.billingPayments({ page, search, status }), [page, search, status]);
  const [refundOf, setRefundOf] = useState(null);
  const [pending, setPending] = useState(null);
  const rows = state.data?.payments || [];
  const t = state.data?.totals;
  const canRefund = can(me, "payments:refund");
  const canReconcile = can(me, "payments:reconcile");

  return (
    <Card>
      <div className="filters flex gap-2 mb-4 flex-wrap items-center">
        <div className="flex-1 min-w-[200px]"><SearchBox value={search} onChange={(v) => { setSearch(v); setPage(1); }} placeholder="بحث بالبريد أو رقم المعاملة أو المعرّف" /></div>
        <Select value={status} onChange={(e) => { setStatus(e.target.value); setPage(1); }}>
          <option value="all">كل الحالات</option>
          {Object.entries(PAY_STATUS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
        </Select>
        {can(me, "exports:billing") && <a href={api.exportUrl("payments", { search, status })}><Button size="sm" variant="ghost"><Download size={14} /> تصدير المعروض</Button></a>}
      </div>
      {t && (
        <Tiles items={[
          { key: "g", label: "الإجمالي", hint: "بالاختيار أعلاه", value: money(t.gross), icon: Coins, tone: "carts" },
          { key: "r", label: "المسترد", value: money(t.refunded), icon: Undo2, tone: "amber" },
          { key: "n", label: "الصافي", value: money(t.net), icon: Wallet, tone: "green" },
        ]} />
      )}
      <ErrorBar error={state.error} />
      {state.loading ? <div className="py-8 flex justify-center"><Spinner /></div> : rows.length === 0 ? <Empty icon={CreditCard}>لا مدفوعات بهذا الاختيار.</Empty> : (
        <Table head={["المستخدم", "المبلغ", "الحالة", "المسترد", "الوسيلة", "الفاتورة", "التاريخ", ""]}>
          {rows.map((p) => {
            const refundable = Number(p.amount) - Number(p.refunded_amount || 0);
            return (
              <tr key={p.id}>
                <Td><div><UserLink id={p.user_id} name={p.user_name} email={p.user_email} /></div><div className="text-[11px]" style={{ color: C.textFaint }} dir="ltr">{p.user_email}</div></Td>
                <Td dir="ltr">{money(p.amount, p.currency)}</Td>
                <Td><Badge color={p.status === "paid" ? "green" : p.status === "failed" ? "crisis" : "amber"}>{PAY_STATUS[p.status] || p.status}</Badge>
                  {p.failure_reason && <div className="text-[10px] mt-1" style={{ color: C.textFaint }}>{p.failure_reason}</div>}</Td>
                <Td dir="ltr">{Number(p.refunded_amount) > 0 ? money(p.refunded_amount, p.currency) : "—"}</Td>
                <Td>{[p.card_brand, p.card_last4 && `•${p.card_last4}`].filter(Boolean).join(" ") || p.method || "—"}</Td>
                <Td dir="ltr">{p.invoice_number || "—"}</Td>
                <Td>{fmtDateTime(p.captured_at || p.created_at)}</Td>
                <Td>
                  <div className="flex gap-1.5 justify-end">
                    {canReconcile && p.transaction_id && (
                      <Button size="sm" variant="ghost" onClick={() => setPending({
                        title: "مطابقة الدفعة مع المزوّد",
                        description: "يسأل المزوّد عن حالة هذه الدفعة الآن ويطبّقها هنا إن اختلفت (مثلاً: دفعة نجحت ولم يصلنا حدثها). لا يخصم ولا يسترد شيئاً. إن كانت الحالتان متطابقتين لا يتغيّر شيء.",
                        confirmLabel: "مطابقة",
                        run: async () => { const res = await api.reconcilePayment(p.id); toast(`حالة الدفعة لدى المزوّد: ${PAY_STATUS[res.providerStatus] || res.providerStatus} · ${outcomeText(res.outcome)}`); state.reload(); },
                      })}><RefreshCw size={14} /> مطابقة</Button>
                    )}
                    {canRefund && ["paid", "partially_refunded"].includes(p.status) && refundable > 0 && (
                      <Button size="sm" variant="danger" onClick={() => setRefundOf({ ...p, refundable })}><RotateCcw size={14} /> استرداد</Button>
                    )}
                  </div>
                </Td>
              </tr>
            );
          })}
        </Table>
      )}
      <Pager page={page} totalPages={state.data?.totalPages} total={state.data?.total} onPage={setPage} />
      <RefundModal payment={refundOf} onClose={() => setRefundOf(null)} onDone={(res) => { toast(`تم الاسترداد: ${res.amount} ر.س${res.creditNoteNumber ? ` · إشعار دائن ${res.creditNoteNumber}` : ""}`); state.reload(); }} />
      <ConfirmPrompt open={!!pending} title={pending?.title || ""} description={pending?.description}
        confirmLabel={pending?.confirmLabel} onConfirm={() => pending.run()} onClose={() => setPending(null)} />
    </Card>
  );
}

function RefundModal({ payment, onClose, onDone }) {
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

/* ---------------- الاستردادات ---------------- */
function Refunds() {
  const [page, setPage] = useQueryState("page", 1);
  const state = useAsync(() => api.billingRefunds({ page }), [page]);
  const rows = state.data?.refunds || [];
  return (
    <Card>
      <ErrorBar error={state.error} />
      {state.loading ? <div className="py-8 flex justify-center"><Spinner /></div> : rows.length === 0 ? <Empty icon={Undo2}>لم يُسترد أي مبلغ.</Empty> : (
        <Table head={["المستخدم", "المبلغ", "النوع", "الحالة", "الإشعار الدائن", "السبب", "من", "التاريخ"]}>
          {rows.map((r) => (
            <tr key={r.id}>
              <Td><UserLink id={r.user_id} name={r.user_name} email={r.user_email} /><div className="text-[11px]" dir="ltr" style={{ color: C.textFaint }}>{r.user_email}</div></Td>
              <Td dir="ltr">{money(r.amount, r.currency)}</Td>
              <Td>{r.kind === "full" ? "كامل" : r.kind === "partial" ? "جزئي" : r.kind}</Td>
              <Td>
                <Badge color={r.status === "succeeded" ? "green" : r.status === "failed" ? "crisis" : "amber"}>
                  {r.status === "pending" && /^outcome_unknown/.test(r.error || "") ? "غير مؤكد — طابِق الدفعة" : ({ succeeded: "نجح", failed: "فشل", pending: "قيد التنفيذ" }[r.status] || r.status)}
                </Badge>
                {r.error && <div className="text-[10px] mt-1" style={{ color: C.textFaint }} dir="ltr">{r.error}</div>}
              </Td>
              <Td dir="ltr">{r.credit_note_number || "—"}</Td>
              <Td className="max-w-xs"><span style={{ color: C.textMuted }}>{r.reason || "—"}</span></Td>
              <Td>{r.initiated_by === "admin" ? "الإدارة" : r.initiated_by === "provider" ? "لوحة المزوّد" : r.initiated_by || "—"}</Td>
              <Td>{fmtDateTime(r.created_at)}</Td>
            </tr>
          ))}
        </Table>
      )}
      <Pager page={page} totalPages={state.data?.totalPages} total={state.data?.total} onPage={setPage} />
    </Card>
  );
}

/* ---------------- أحداث الدفع + إعادة التشغيل ---------------- */
function Events({ me, toast }) {
  const [page, setPage] = useQueryState("page", 1);
  const [status, setStatus] = useQueryState("status", "all");
  const state = useAsync(() => api.webhookEvents({ page, status }), [page, status]);
  const [pending, setPending] = useState(null);
  const rows = state.data?.events || [];
  const summary = state.data?.summary || {};
  return (
    <Card>
      <div className="filters flex gap-2 mb-4 flex-wrap items-center">
        <Select value={status} onChange={(e) => { setStatus(e.target.value); setPage(1); }}>
          <option value="all">كل الحالات</option>
          {Object.entries(EVT_STATUS).map(([k, l]) => <option key={k} value={k}>{l}{summary[k] !== undefined ? ` (${summary[k]})` : ""}</option>)}
        </Select>
        <span className="text-[12px]" style={{ color: C.textMuted }}>ما أرسله مزوّد الدفع إلى الخادم عن كل عملية.</span>
      </div>
      <ErrorBar error={state.error} />
      {state.loading ? <div className="py-8 flex justify-center"><Spinner /></div> : rows.length === 0 ? <Empty icon={Webhook}>لا أحداث بهذه الحالة.</Empty> : (
        <Table head={["النوع", "الحالة", "النتيجة", "المحاولات", "وصل", ""]}>
          {rows.map((e) => (
            <tr key={e.id}>
              <Td dir="ltr">{e.event_type}</Td>
              <Td><Badge color={e.status === "processed" ? "green" : e.status === "failed" ? "crisis" : "textMuted"}>{EVT_STATUS[e.status] || e.status}</Badge>{e.error && <div className="text-[10px] mt-1" style={{ color: C.textFaint }}>{e.error}</div>}</Td>
              <Td>{outcomeAr(e.outcome)}</Td>
              <Td>{e.attempts}</Td>
              <Td>{fmtDateTime(e.received_at)}</Td>
              <Td>
                <div className="flex gap-1.5 justify-end">
                  {can(me, "webhooks:view_payload") && <Link to={`/billing/events/${e.id}`}><Button size="sm" variant="ghost"><Eye size={14} /> البيانات</Button></Link>}
                  {can(me, "webhooks:replay") && (
                    <Button size="sm" variant="warn" onClick={() => setPending({
                      title: "إعادة معالجة حدث دفع",
                      description: "يعيد تمرير هذا الحدث المسجَّل على منطق الدفع نفسه. آمن من التكرار: الدفعة والفاتورة والاشتراك لا تُنشأ مرتين (قيود فريدة). يُستعمل بعد إصلاح سبب فشل (مثل إعداد ضريبي ناقص). لا يتصل بالمزوّد ولا يحرّك مالاً.",
                      confirmLabel: "إعادة المعالجة",
                      run: async () => { const res = await api.replayWebhookEvent(e.id); toast(`أُعيدت المعالجة: ${outcomeText(res.outcome)}`); state.reload(); },
                    })}><RotateCcw size={14} /> إعادة المعالجة</Button>
                  )}
                </div>
              </Td>
            </tr>
          ))}
        </Table>
      )}
      <Pager page={page} totalPages={state.data?.totalPages} total={state.data?.total} onPage={setPage} />
      <ConfirmPrompt open={!!pending} title={pending?.title || ""} description={pending?.description}
        confirmLabel={pending?.confirmLabel} onConfirm={() => pending.run()} onClose={() => setPending(null)} />
    </Card>
  );
}

/* أحداث الدفع المحجوزة — ORD-0003 N-02.
   حدث «مدفوع» لا يطابق الفاتورة (مبلغ/عملة/هوية/حالة) أو تعذّر التحقق منه لا يفعّل اشتراكاً
   ولا يصدر وثيقة؛ يُحجز هنا بسببه وبالمتوقع والوارد. الإجراءان الوحيدان: «إعادة الفحص» (يمر بنفس
   المحقق — لا يتجاوزه) و«إغلاق بلا أثر مالي». لا زر «اعتبرها مدفوعة»: القبول لا يكون إلا بدليل يطابق. */
const HOLD_STATUS = { open: "مفتوح", resolved: "حُلّ بالتحقق", dismissed: "أُغلق بلا أثر مالي" };
const HOLD_SOURCE = { webhook: "حدث المزوّد", replay: "إعادة معالجة", reconcile: "مطابقة", recheck: "إعادة فحص" };
const fmtMoneyObj = (o) => {
  if (!o) return "—";
  /* المبالغ عند المزوّد وفي التوقع بالهللة؛ تُعرض كما هي مع تحويلها للريال للقراءة فقط. */
  const amt = typeof o.amount === "number" ? `${o.amount} هللة (${(o.amount / 100).toFixed(2)})` : o.amount != null ? String(o.amount) : null;
  return [amt, o.currency, o.status].filter(Boolean).join(" · ") || "—";
};

function Holds({ me, toast }) {
  const [status, setStatus] = useQueryState("status", "open");
  const state = useAsync(() => api.paymentHolds(status), [status]);
  const [pending, setPending] = useState(null);
  const rows = state.data?.holds || [];
  const canAct = can(me, "payments:reconcile");
  return (
    <Card>
      <div className="filters flex gap-2 mb-4 flex-wrap items-center">
        <Select value={status} onChange={(e) => setStatus(e.target.value)} data-testid="holds-status">
          {Object.entries(HOLD_STATUS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          <option value="all">الكل</option>
        </Select>
        <span className="text-[11px]" style={{ color: C.textFaint }}>حدث دفع لم يطابق فاتورته أو لم يُتحقق منه: لا تفعيل ولا وثيقة حتى يطابق الدليل. «إعادة الفحص» تقرأ الدفعة من المزوّد الآن.</span>
      </div>
      <ErrorBar error={state.error} />
      {state.loading ? <div className="py-8 flex justify-center"><Spinner /></div> : rows.length === 0 ? <Empty icon={ShieldQuestion}>لا أحداث محجوزة بهذه الحالة.</Empty> : (
        <Table head={["السبب", "المصدر", "الحدث", "المتوقع", "الوارد", "الحالة", "التكرار", "أول ظهور", ""]}>
          {rows.map((h) => (
            <tr key={h.id} data-testid="hold-row" data-reason={h.reason}>
              <Td><Badge color={h.kind === "mismatch" ? "crisis" : "amber"}>{h.reasonLabel}</Badge>{h.nextStep && <div className="text-[10px] mt-1" style={{ color: C.textFaint }}>{h.nextStep}</div>}</Td>
              <Td>{HOLD_SOURCE[h.source] || h.source}</Td>
              <Td dir="ltr">{h.eventType}{h.providerPaymentId && <div className="text-[10px]" style={{ color: C.textFaint }}>{h.providerPaymentId}</div>}</Td>
              <Td dir="ltr">{fmtMoneyObj(h.expected)}</Td>
              <Td dir="ltr">{fmtMoneyObj(h.received)}</Td>
              <Td>{HOLD_STATUS[h.status] || h.status}</Td>
              <Td>{h.seenCount}</Td>
              <Td>{fmtDateTime(h.createdAt)}</Td>
              <Td>
                {canAct && h.status === "open" && (
                  <div className="flex gap-1.5 justify-end">
                    <Button size="sm" variant="ghost" onClick={() => setPending({
                      title: "إعادة فحص حدث دفع محجوز",
                      description: "يقرأ هذه الدفعة من المزوّد الآن ويمرّرها على المحقق نفسه: إن طابقت مبلغ الفاتورة وعملتها وحالتها تُطبَّق كأي دفعة سليمة (تفعيل ووثيقة) ويُغلق الحجز؛ وإن لم تطابق أو تعذّر الوصول للمزوّد يبقى محجوزاً. لا يخصم ولا يسترد ولا يتجاوز التحقق.",
                      confirmLabel: "إعادة الفحص",
                      run: async () => { const res = await api.recheckPaymentHold(h.id); toast(res.held ? `ما زال محجوزاً: ${res.holdReason}` : `طابق: ${outcomeText(res.outcome)}`); state.reload(); },
                    })}><RefreshCw size={14} /> إعادة الفحص</Button>
                    <Button size="sm" variant="ghost" onClick={() => setPending({
                      title: "إغلاق الحدث المحجوز بلا أثر مالي",
                      description: "يغلق السجل فقط (مثلاً: حدث مزيّف أو مكرر ثبت ذلك لدى المزوّد). لا يفعّل اشتراكاً ولا يصدر وثيقة ولا يسترد. إن كان مال قد حُصِّل فعلاً فالاسترداد يتم من المزوّد بإجراء منفصل.",
                      confirmLabel: "إغلاق",
                      run: async () => { await api.dismissPaymentHold(h.id); toast("أُغلق بلا أثر مالي"); state.reload(); },
                    })}><Archive size={14} /> إغلاق</Button>
                  </div>
                )}
              </Td>
            </tr>
          ))}
        </Table>
      )}
      <ConfirmPrompt open={!!pending} title={pending?.title || ""} description={pending?.description}
        confirmLabel={pending?.confirmLabel} onConfirm={() => pending.run()} onClose={() => setPending(null)} />
    </Card>
  );
}

function PayloadScreen({ id }) {
  const state = useAsync(() => (id ? api.webhookEvent(id) : Promise.resolve(null)), [id]);
  return (
    <Screen title="بيانات الحدث كما وصلت" back="/billing/events" backLabel="أحداث الدفع">
      <p className="text-[11px] mb-2" style={{ color: C.textFaint }}>للتشخيص فقط. المفتاح السرّي يُحذف قبل الحفظ ولا يظهر هنا.</p>
      <ErrorBar error={state.error} />
      {state.loading ? <Spinner /> : state.data && (
        <pre dir="ltr" className="text-[11px] p-3 rounded-xl overflow-auto max-h-[60vh]" style={{ background: C.surfaceAlt, color: C.text }}>
          {JSON.stringify(state.data.event?.payload, null, 2)}
        </pre>
      )}
    </Screen>
  );
}

/* ---------------- تقرير التكامل ---------------- */
function Integrity() {
  const state = useAsync(() => api.billingIntegrity(), []);
  const d = state.data;
  const SEV = { critical: ["حرج", "crisis"], high: ["عالٍ", "crisis"], medium: ["متوسط", "amber"], low: ["منخفض", "textMuted"] };
  return (
    <Card>
      <div className="flex items-center justify-between mb-3">
        {d && (d.ok
          ? <span className="text-[14px] font-bold flex items-center gap-2" style={{ color: C.green }}><CheckCircle2 size={18} /> كل الفحوص سليمة</span>
          : <span className="text-[14px] font-bold flex items-center gap-2" style={{ color: C.crisis }}><AlertTriangle size={14} /> حالات تحتاج نظرك: {d.totalIssues}</span>)}
        <Button size="sm" variant="ghost" onClick={state.reload}><RefreshCw size={14} /> إعادة الفحص</Button>
      </div>
      <ErrorBar error={state.error} />
      {state.loading ? <div className="py-8 flex justify-center"><Spinner /></div> : d && (
        <Table head={["الفحص", "الخطورة", "العدد"]}>
          {d.checks.map((c) => (
            <tr key={c.key}>
              <Td className="max-w-md"><div>{c.description}</div><div className="text-[10px]" style={{ color: C.textFaint }} dir="ltr">{c.key}</div></Td>
              <Td><Badge color={(SEV[c.severity] || [])[1] || "textMuted"}>{(SEV[c.severity] || [c.severity])[0]}</Badge></Td>
              <Td><b style={{ color: c.count ? C.crisis : C.textMuted }}>{c.count}</b></Td>
            </tr>
          ))}
        </Table>
      )}
      {d && <p className="text-[11px] mt-3" style={{ color: C.textFaint }}>آخر فحص: {fmtDateTime(d.checkedAt)}. التقرير للقراءة، والتصحيح يكون من «المدفوعات» و«أحداث الدفع».</p>}
    </Card>
  );
}

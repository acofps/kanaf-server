import React, { useState } from "react";
import { KeyRound, PlugZap, Trash2, ShieldCheck, Mail, MessageSquare, MessageCircle, Calculator, CreditCard, WalletCards, Plug, AlertTriangle, Link2, CheckCircle2, Clock, RefreshCw, Hand } from "lucide-react";
import { api } from "../api.js";
import { C, fmtDateTime } from "../theme.js";
import { Card, PageTitle, Button, Badge, Spinner, ErrorBar, Screen, Field, Input, Select, Tiles, Empty, useAsync, ConfirmPrompt, IconChip, Notice } from "../ui.jsx";
import { navigate } from "../router.js";
import { ERROR_AR } from "../errors.js";

/* ============================================================
   التكاملات — صفحة اعتمادات، لا تكامل (KANAF-ORD-0008 §7)

   واتساب وقيود وحدهما يقرآن مفاتيحهما من هنا. البريد والدفع يعملان من إعداد
   الخادم، والباقي غير مربوط؛ وكل بطاقة تقول ذلك (use في integrations/catalog.js).
   المفاتيح مشفَّرة في الخادم، ولا يصل إلى هذه الصفحة منها إلا آخر
   أربعة محارف. للمالك وحده.
   ============================================================ */

const LOOK = {
  mailgun: [Mail, "sent"], sms: [MessageSquare, "carts"], whatsapp: [MessageCircle, "green"], qoyod: [Calculator, "billing"], moyasar: [CreditCard, "invoices"], tamara: [WalletCards, "discounts"],
};

export default function Integrations({ toast, route = [] }) {
  const state = useAsync(() => api.listIntegrations(), []);
  /* KANAF-ORD-0013 §3.2: ضبط مفتاح صفحة /integrations/<service>/<key> */
  if (route[0] && route[1]) {
    if (state.loading) return <div className="py-10 flex justify-center"><Spinner /></div>;
    const svc = (state.data?.services || []).find((x) => x.service === route[0]);
    const f = svc?.fields?.find((x) => x.key === route[1]);
    if (!f || !state.data?.encryptionConfigured) return <Screen title="التكاملات" back="/integrations"><ErrorBar error={state.error || (f ? "الحفظ معطّل: INTEGRATIONS_ENC_KEY غير مضبوط." : "المفتاح غير معروف.")} /></Screen>;
    return <SetModal target={{ service: svc.service, key: f.key, label: f.label }} onClose={() => navigate("/integrations")}
      onDone={() => { toast?.("حُفظ مشفَّراً."); navigate("/integrations"); }} />;
  }
  if (route[0] === "qoyod") return <QoyodScreen toast={toast} />; // KANAF-ORD-0056
  return <IntegrationList toast={toast} state={state} />;
}

function IntegrationList({ toast, state }) {
  const [del, setDel] = useState(null);
  const [test, setTest] = useState(null);     // service
  const [results, setResults] = useState({});
  const d = state.data;

  return (
    <div>
      <PageTitle title="التكاملات" subtitle="مفاتيح الخدمات الخارجية. تُحفظ مشفَّرة ولا يظهر منها إلا آخر أربعة أحرف." />
      {d && !d.encryptionConfigured && (
        <Notice tone="amber" icon={AlertTriangle}>
          الحفظ متوقّف: مفتاح التشفير <code dir="ltr">INTEGRATIONS_ENC_KEY</code> غير مضبوط على الخادم، ولا نحفظ مفتاحاً بلا تشفير.
        </Notice>
      )}
      <ErrorBar error={state.error} />
      {state.loading ? <div className="py-8 flex justify-center"><Spinner /></div> : (
        <div className="grid gap-4 lg:grid-cols-2">
          {(d?.services || []).map((s) => (
            <Card key={s.service}>
              <div className="flex items-start gap-3 mb-3">
                <IconChip icon={(LOOK[s.service] || [Plug])[0]} tone={(LOOK[s.service] || [Plug, "integrations"])[1]} size={44} />
                <div className="min-w-0 flex-1">
                  <h3 className="text-[15px] font-bold" style={{ color: C.text }}>{s.label}</h3>
                  <p className="text-[12px] leading-6" style={{ color: C.textMuted }}>{s.use}</p>
                </div>
                {s.testAvailable && s.fields.some((f) => f.configured) && <Button size="sm" variant="soft" onClick={() => setTest(s.service)}><PlugZap size={14} /> فحص</Button>}
                {s.service === "qoyod" && s.fields.some((f) => f.configured) && <Button size="sm" onClick={() => navigate("/integrations/qoyod")}><Link2 size={14} /> الربط</Button>}
              </div>
              {results[s.service] && (
                <div className="mb-3"><Badge color={results[s.service].ok ? "green" : "crisis"}>
                  {results[s.service].ok ? "الاتصال سليم" : `فشل: ${results[s.service].httpStatus || results[s.service].error}`}
                </Badge></div>
              )}
              <div className="grid gap-2">
                {s.fields.map((f) => (
                  <div key={f.key} className="flex items-center justify-between gap-2 rounded-xl px-3 py-2" style={{ background: C.surfaceAlt }}>
                    <div className="min-w-0">
                      <p className="text-[12px] font-bold">{f.label}</p>
                      <p className="text-[11px]" style={{ color: C.textFaint }}>
                        {f.configured ? <><bdi dir="ltr">{f.masked}</bdi> · {fmtDateTime(f.updatedAt)} · {f.updatedBy}</> : "غير مضبوط"}
                      </p>
                    </div>
                    <div className="flex gap-1 shrink-0">
                      <Button size="sm" variant="ghost" disabled={!d.encryptionConfigured} onClick={() => navigate(`/integrations/${s.service}/${f.key}`)}>
                        <KeyRound size={14} /> {f.configured ? "استبدال" : "ضبط"}
                      </Button>
                      {f.configured && <Button size="sm" variant="danger" onClick={() => setDel({ service: s.service, key: f.key, label: f.label })}><Trash2 size={14} /> حذف</Button>}
                    </div>
                  </div>
                ))}
              </div>
            </Card>
          ))}
        </div>
      )}

      <ConfirmPrompt open={!!del} title={`حذف «${del?.label || ""}»`} description="تتوقف الخدمة التي تستعمله، ولا يمكن استرجاعه: ستحتاج نسخه من جديد من موقع المزوّد." danger onClose={() => setDel(null)}
        onConfirm={async () => { await api.deleteIntegrationKey(del.service, del.key); setDel(null); state.reload(); }} />
      <ConfirmPrompt open={!!test} title="فحص الاتصال" description="قراءة واحدة من المزوّد. تُسجَّل النتيجة في سجل الإجراءات بلا أي مفتاح."
        onClose={() => setTest(null)}
        onConfirm={async () => { const r = await api.testIntegration(test); setResults((x) => ({ ...x, [test]: r })); setTest(null); }} />
    </div>
  );
}

function SetModal({ target, onClose, onDone }) {
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const close = () => { setValue(""); setErr(""); onClose(); };
  const submit = async () => {
    setBusy(true); setErr("");
    try { await api.setIntegrationKey(target.service, target.key, value); setValue(""); onDone(); }
    catch (e) { setErr(e?.arabic || e?.code || "تعذّر الحفظ."); } finally { setBusy(false); }
  };
  return (
    <Screen title={target ? `ضبط: ${target.label}` : ""} back="/integrations" backLabel="التكاملات">
      <div className="grid gap-3" style={{ maxWidth: 620 }}>
        <div className="flex items-start gap-2 text-[12px] leading-6" style={{ color: C.textMuted }}>
          <ShieldCheck size={16} className="shrink-0 mt-1" />
          تُشفَّر القيمة في الخادم قبل التخزين، ولا تعود إلى أي شاشة بعد الحفظ — يظهر آخر أربعة محارف فقط.
        </div>
        <Field label="القيمة"><Input type="password" autoComplete="off" value={value} onChange={(e) => setValue(e.target.value)} dir="ltr" /></Field>
        <ErrorBar error={err} />
        <div className="flex gap-2"><Button onClick={submit} busy={busy} disabled={!value.trim()}>حفظ مشفَّراً</Button><Button variant="ghost" onClick={close}>إلغاء</Button></div>
      </div>
    </Screen>
  );
}

/* ============================================================
   ربط قيود — KANAF-ORD-0056. يختار المالك المستودع والحساب ثم يفعّل؛ والباقي تلقائي.
   ============================================================ */
const QOYOD_REASON = {
  qoyod_rejected: "رفض قيود الفاتورة. هذا نص ردّه:",
  credit_note_manual: "سجّل هذا الإشعار الدائن في قيود بنفسك واربطه بفاتورته الأصلية.",
  qoyod_total_mismatch: "الإجمالي في قيود يخالف المدفوع. راجع الفاتورة في قيود.",
  qoyod_invoice_draft: "الفاتورة مسودة في قيود. اعتمدها هناك ثم أعد المحاولة.",
  qoyod_pdf_unavailable: "الفاتورة في قيود، وملفها لم يجهز بعد. تُعاد المحاولة تلقائياً.",
  qoyod_pdf_invalid: "ملف الفاتورة من قيود غير صالح. تُعاد المحاولة تلقائياً.",
  qoyod_pdf_host_refused: "رابط ملف قيود من موقع غير معروف، فلم نفتحه.",
  invoice_missing: "الفاتورة غير موجودة عندنا.", internal_error: "خطأ عندنا. راجع «أخطاء النظام».",
};
const qoyodReason = (e) => { const code = String(e || "").split(":")[0]; return e ? QOYOD_REASON[code] || ERROR_AR[code] || "تعذّر الإرسال. تُعاد المحاولة تلقائياً." : "بانتظار الإرسال."; };

function QoyodScreen({ toast }) {
  const st = useAsync(() => api.qoyodStatus(), []);
  const opt = useAsync(() => api.qoyodOptions(), []);
  const [inventoryId, setInventoryId] = useState("");
  const [accountId, setAccountId] = useState("");
  const [madaId, setMadaId] = useState("");
  const [busy, setBusy] = useState("");
  const [err, setErr] = useState("");
  const [stop, setStop] = useState(false);
  const s = st.data?.settings, c = st.data?.counts, inv = opt.data?.inventories || [], acc = opt.data?.accounts || [];
  const invVal = inventoryId || String(s?.inventory_id || (inv.length === 1 ? inv[0].id : ""));
  /* حسابات ميسر تُعرف من اسمها في قيود، فتأتي مختارة ويبقى التغيير متاحاً */
  const byName = (re) => acc.find((x) => /ميسر/.test(x.name) && re.test(x.name))?.id;
  const accVal = accountId || String(s?.account_id || byName(/فيزا|ماستر/) || (acc.length === 1 ? acc[0].id : ""));
  const madaVal = madaId || String((s?.enabled ? s.mada_account_id : byName(/مدى/)) || "");
  const run = async (name, fn, msg) => {
    setBusy(name); setErr("");
    try { const r = await fn(); toast?.(msg(r)); st.reload(); } catch (e) { setErr(e?.arabic || e?.code || "تعذّر التنفيذ."); } finally { setBusy(""); }
  };
  return (
    <Screen title="ربط الفواتير بقيود" back="/integrations" backLabel="التكاملات">
      <ErrorBar error={st.error || err} />
      {st.loading ? <div className="py-10 flex justify-center"><Spinner /></div> : (
        <div className="grid gap-4" style={{ gridTemplateColumns: "minmax(0, 1fr)" }}>
          <Notice tone={s?.enabled ? "green" : "amber"} icon={s?.enabled ? CheckCircle2 : AlertTriangle}>
            {s?.enabled ? <>الربط مفعّل. كل فاتورة جديدة تصدر في قيود، والمبلغ يُسجَّل في «{s.account_name}»{s.mada_account_name && <>، ودفعات مدى في «{s.mada_account_name}»</>}.</> : "الربط غير مفعّل. راجع المستودع والحسابين ثم اضغط «تفعيل الربط»."}
          </Notice>
          {s?.enabled && c && (
            <Tiles items={[
              { label: "وصلت إلى قيود", value: c.synced, icon: CheckCircle2, tone: "green" },
              { label: "بانتظار الإرسال", value: c.pending, icon: Clock, tone: "amber" },
              { label: "تحتاج مراجعتك", value: c.failed, icon: AlertTriangle, tone: "crisis" },
              { label: "إشعارات تُسجَّل يدوياً", value: c.manual, icon: Hand, tone: "invoices" },
            ]} />
          )}
          <Card>
            <h3 className="text-[15px] font-bold mb-3" style={{ color: C.text }}>الإعداد</h3>
            <ErrorBar error={opt.error} />
            {opt.loading ? <Spinner /> : !opt.error && (
              <div className="grid gap-3" style={{ maxWidth: 520 }}>
                <Field label="المستودع أو الفرع في قيود">
                  <Select value={invVal} onChange={(e) => setInventoryId(e.target.value)}><option value="">اختر…</option>{inv.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</Select>
                </Field>
                <Field label="حساب بطاقات فيزا وماستركارد وغيرها">
                  <Select value={accVal} onChange={(e) => setAccountId(e.target.value)}><option value="">اختر…</option>{acc.map((x) => <option key={x.id} value={x.id}>{x.name} — {x.code}</option>)}</Select>
                </Field>
                <Field label="حساب بطاقات مدى">
                  <Select value={madaVal} onChange={(e) => setMadaId(e.target.value)}><option value="">اختر…</option>{acc.map((x) => <option key={x.id} value={x.id}>{x.name} — {x.code}</option>)}</Select>
                </Field>
                <p className="text-[12px] leading-6" style={{ color: C.textMuted }}>
                  فواتير تنفس بحرية لها تسلسل خاص بها يبدأ من <bdi dir="ltr" className="font-bold">{st.data?.firstNumber}</bdi>، ولا يدخل في تسلسل فواتير الأكاديمية. ننشئ في قيود خدمة باسم «اشتراك تنفس+» وعميلاً عاماً باسم «عملاء تنفس بحرية». لا نرسل أسماء المشتركين ولا بريدهم. الفواتير الصادرة قبل التفعيل لا تُرسل.
                </p>
                <div className="flex gap-2 flex-wrap">
                  <Button busy={busy === "on"} disabled={!invVal || !accVal || !madaVal || !!busy} onClick={() => run("on", () => api.qoyodActivate({ inventoryId: Number(invVal), accountId: Number(accVal), madaAccountId: Number(madaVal) }), () => "فُعّل الربط مع قيود.")}>{s?.enabled ? "حفظ الإعداد" : "تفعيل الربط"}</Button>
                  {s?.enabled && <Button variant="ghost" disabled={!!busy} onClick={() => setStop(true)}>إيقاف الربط</Button>}
                </div>
              </div>
            )}
          </Card>
          {(s?.enabled || st.data?.open?.length > 0) && (
            <Card>
              <div className="flex items-center justify-between gap-2 mb-3">
                <h3 className="text-[15px] font-bold" style={{ color: C.text }}>لم تكتمل بعد</h3>
                {s?.enabled && (c?.pending > 0 || c?.failed > 0) && <Button size="sm" variant="soft" busy={busy === "retry"} disabled={!!busy} onClick={() => run("retry", api.qoyodRetry, (r) => `اكتملت ${r.done} فاتورة.`)}><RefreshCw size={14} /> أعد المحاولة الآن</Button>}
              </div>
              {!st.data?.open?.length ? <Empty>كل الفواتير وصلت إلى قيود.</Empty> : (
                <div className="grid gap-2">
                  {st.data.open.map((d) => (
                    <div key={d.document_id} className="rounded-xl px-3 py-2" style={{ background: C.surfaceAlt }}>
                      <p className="text-[13px] font-bold"><bdi dir="ltr">{d.reference}</bdi> <span className="text-[11px] font-normal" style={{ color: C.textFaint }}>{fmtDateTime(d.updated_at)}</span></p>
                      <p className="text-[12px] leading-6" style={{ color: C.textMuted }}>{qoyodReason(d.last_error)}</p>
                      {/^qoyod_rejected/.test(d.last_error || "") && <p className="text-[11px] break-all" dir="ltr" style={{ color: C.textFaint }}>{d.last_error}</p>}
                    </div>
                  ))}
                </div>
              )}
            </Card>
          )}
        </div>
      )}
      <ConfirmPrompt open={stop} title="إيقاف الربط مع قيود" description="الفواتير الجديدة لن تصل إلى قيود ولا إلى الهيئة حتى تفعّله من جديد." danger onClose={() => setStop(false)}
        onConfirm={async () => { await api.qoyodDeactivate(); setStop(false); st.reload(); }} />
    </Screen>
  );
}

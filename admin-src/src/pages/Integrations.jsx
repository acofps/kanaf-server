import React, { useState } from "react";
import { KeyRound, PlugZap, Trash2, ShieldCheck, Mail, MessageSquare, MessageCircle, Calculator, CreditCard, WalletCards, Plug, AlertTriangle } from "lucide-react";
import { api } from "../api.js";
import { C, fmtDateTime } from "../theme.js";
import { Card, PageTitle, Button, Badge, Spinner, ErrorBar, Screen, Field, Input, useAsync, ConfirmPrompt, IconChip, Notice } from "../ui.jsx";
import { navigate } from "../router.js";

/* ============================================================
   التكاملات — صفحة اعتمادات، لا تكامل (KANAF-ORD-0008 §7)

   واتساب وحده يقرأ مفاتيحه من هنا (notifications/channels.js). البريد والدفع يعملان من إعداد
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

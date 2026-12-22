import React, { useState } from "react";
import { Plus, Pencil, Power, CreditCard, CalendarDays, CalendarRange, Check } from "lucide-react";
import { api } from "../api.js";
import { Link, navigate } from "../router.js";
import { C, can } from "../theme.js";
import {
  PageTitle, Button, Badge, Field, Input, Textarea, Spinner, Empty, ErrorBar, Screen, ConfirmPrompt, IconChip, useAsync,
} from "../ui.jsx";

/* ============================================================
   الباقات (البيانات الضريبية في «الإعدادات»).

   السعر هنا هو ما يُحصَّل فعلاً، فأي تعديل عليه يظهر في الفاتورة
   القادمة مباشرة. ومفتاح الباقة (`plan_key`) لا يُعدَّل بعد
   الإنشاء عمداً — فواتير صادرة تشير إليه، وتغييره يجعل وثيقة
   ضريبية تشير إلى شيء غير موجود.
   ============================================================ */

export default function Plans({ me, toast, route = [] }) {
  /* KANAF-ORD-0013 §3.2: إنشاء الباقة وتعديلها صفحتان: /plans/new و /plans/<plan_key>/edit */
  if (route[0]) return <PlanEditorScreen planKey={route[0] === "new" ? null : route[0]} toast={toast} />;
  return <PlanList me={me} toast={toast} />;
}

function PlanEditorScreen({ planKey, toast }) {
  const st = useAsync(() => (planKey ? api.listPlans() : Promise.resolve({ plans: [] })), [planKey]);
  if (st.loading) return <div className="py-10 flex justify-center"><Spinner /></div>;
  const plan = planKey ? (st.data?.plans || []).find((p) => p.plan_key === planKey) : {};
  if (!plan) return <Screen title="الباقة" back="/plans"><ErrorBar error={st.error || "الباقة غير موجودة."} /></Screen>;
  return <PlanEditor plan={plan} onClose={() => navigate("/plans")} onSaved={() => { toast("حُفظت الباقة."); navigate("/plans"); }} />;
}

function PlanList({ me, toast }) {
  const canEdit = can(me, "plans:edit");
  const state = useAsync(() => api.listPlans(), []);
  const [busyId, setBusyId] = useState(null);

  const plans = state.data?.plans || [];

  /* تشغيل الباقة أو إيقافها بتأكيد بنقرة. السبب يولّده الخادم (ملحق KANAF-ORD-0013، قرار المالك 1). */
  const [toggling, setToggling] = useState(null);
  const toggle = (p) => setToggling(p);
  const runToggle = async () => {
    const p = toggling;
    setBusyId(p.id);
    try { await api.togglePlanActive(p.id, !p.is_active); state.reload(); toast(p.is_active ? "أُوقفت الباقة." : "فُعّلت الباقة."); }
    finally { setBusyId(null); }
  };

  return (
    <div>
      <PageTitle title="الباقات" subtitle="السعر المعروض هنا هو ما يُحصَّل ويظهر في الفاتورة.">
        {canEdit && <Link to="/plans/new"><Button><Plus size={16} /> باقة جديدة</Button></Link>}
      </PageTitle>

      <ErrorBar error={state.error} />
      {state.loading && !state.data ? <div className="py-8 flex justify-center"><Spinner /></div>
        : plans.length === 0 ? <div className="panel"><Empty icon={CreditCard}>لا باقات بعد.</Empty></div>
        : (
          <div className="cards">
            {plans.map((p) => (
              <article key={p.id} className="row-card" data-bar data-testid="plan-card" style={{ "--bar": p.is_active ? C.green : C.line }}>
                <div className="flex items-start gap-3">
                  <IconChip icon={p.duration_days >= 300 ? CalendarRange : CalendarDays} tone={p.duration_days >= 300 ? "content" : "plans"} size={46} />
                  <div className="min-w-0 flex-1">
                    <h3 className="text-base font-bold" style={{ color: C.text }}>{p.name}</h3>
                    <p className="text-[12px]" style={{ color: C.textMuted }}>المدة: {p.duration_days} يوم</p>
                  </div>
                  <Badge color={p.is_active ? "green" : "textMuted"}>{p.is_active ? "معروضة للبيع" : "موقوفة"}</Badge>
                </div>
                <p className="my-4" style={{ color: C.text }}><b className="text-[30px] leading-none">{Number(p.price_sar).toLocaleString("en-US")}</b> <span className="text-[13px]" style={{ color: C.textMuted }}>ر.س</span></p>
                <ul className="grid gap-2 mb-4">
                  {(Array.isArray(p.features) ? p.features : []).map((x) => (
                    <li key={x} className="flex items-start gap-2 text-[13px] leading-6" style={{ color: C.textMuted }}><Check size={16} color={C.green} className="shrink-0 mt-1" /> {x}</li>
                  ))}
                </ul>
                {canEdit && (
                  <div className="flex gap-2 pt-3 mt-auto" style={{ borderTop: `1px solid ${C.lineSoft}` }}>
                    <Link to={`/plans/${encodeURIComponent(p.plan_key)}`}><Button size="sm" variant="soft"><Pencil size={14} /> تعديل</Button></Link>
                    <Button size="sm" variant={p.is_active ? "warn" : "good"} busy={busyId === p.id} onClick={() => toggle(p)}><Power size={14} /> {p.is_active ? "إيقاف البيع" : "عرض للبيع"}</Button>
                  </div>
                )}
              </article>
            ))}
          </div>
        )}
      <ConfirmPrompt open={!!toggling}
        title={toggling?.is_active ? `إيقاف باقة «${toggling?.name}»` : `تفعيل باقة «${toggling?.name || ""}»`}
        description={toggling?.is_active ? "الباقة الموقوفة تختفي من صفحة الاشتراك للمستخدمين الجدد. الاشتراكات القائمة والفواتير الصادرة لا تتأثر." : "الباقة المفعّلة تظهر في صفحة الاشتراك بسعرها الحالي."}
        confirmLabel={toggling?.is_active ? "إيقاف" : "تفعيل"} danger={!!toggling?.is_active}
        onConfirm={runToggle} onClose={() => setToggling(null)} />
    </div>
  );
}

function PlanEditor({ plan, onClose, onSaved }) {
  const isNew = !plan.id;
  const [planKey, setPlanKey] = useState(plan.plan_key || "");
  const [name, setName] = useState(plan.name || "");
  const [priceSar, setPriceSar] = useState(plan.price_sar ?? "");
  const [durationDays, setDurationDays] = useState(plan.duration_days ?? 30);
  const [features, setFeatures] = useState((Array.isArray(plan.features) ? plan.features : []).join("\n"));
  const [displayOrder, setDisplayOrder] = useState(plan.display_order ?? 0);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  const save = async () => {
    if (String(priceSar).trim() === "") { setErr("السعر مطلوب."); return; }   // Number("") = 0 — باقة مجانية بلا قصد
    setBusy(true); setErr("");
    const body = {
      name: name.trim(),
      priceSar: Number(priceSar),
      durationDays: Number(durationDays),
      features: features.split("\n").map((s) => s.trim()).filter(Boolean),
      displayOrder: Number(displayOrder) || 0,
      };
    try {
      if (isNew) await api.createPlan({ ...body, planKey: planKey.trim() });
      else await api.updatePlan(plan.id, body);
      onSaved();
    } catch (e) { setErr(e?.arabic || "تعذّر الحفظ."); }
    finally { setBusy(false); }
  };

  return (
    <Screen title={isNew ? "باقة جديدة" : `تعديل: ${plan.name}`} back="/plans" backLabel="الباقات">
      <div className="grid gap-3" style={{ maxWidth: 680 }}>
        <Field label="مفتاح الباقة"
          hint={isNew ? "حروف إنجليزية صغيرة وأرقام وشرطة سفلية فقط. لا يمكن تعديله بعد الإنشاء."
                      : "غير قابل للتعديل — فواتير صادرة تشير إليه."}>
          <Input value={planKey} disabled={!isNew} onChange={(e) => setPlanKey(e.target.value)} />
        </Field>
        <Field label="الاسم"><Input value={name} onChange={(e) => setName(e.target.value)} /></Field>
        <div className="grid sm:grid-cols-3 gap-3">
          <Field label="السعر (ر.س)">
            <Input type="number" step="0.01" min="0" value={priceSar} onChange={(e) => setPriceSar(e.target.value)} />
          </Field>
          <Field label="المدة (أيام)">
            <Input type="number" min="1" value={durationDays} onChange={(e) => setDurationDays(e.target.value)} />
          </Field>
          <Field label="الترتيب">
            <Input type="number" value={displayOrder} onChange={(e) => setDisplayOrder(e.target.value)} />
          </Field>
        </div>
        {/* KANAF-ORD-0038 §2-4: السعر مجمَّد على موافقة كل مشترك بالتجديد التلقائي (billing/autorenew.js). */}
        <p data-testid="plan-price-freeze-note" className="text-xs leading-6 rounded-xl px-3 py-2" style={{ background: C.amberSoft, color: C.amber }}>
          تغيير السعر — رفعاً أو خفضاً — لا يمسّ المشتركين القائمين: من فعّل التجديد التلقائي يتجدّد بالمبلغ الذي وافق عليه
          حتى يوقفه بنفسه. السعر الجديد للاشتراكات الجديدة وللتجديد اليدوي.
        </p>
        <Field label="المزايا" hint="ميزة في كل سطر.">
          <Textarea rows={4} value={features} onChange={(e) => setFeatures(e.target.value)} />
        </Field>
        <ErrorBar error={err} />
        <div className="flex gap-2">
          <Button onClick={save} busy={busy}>حفظ</Button>
          <Button variant="ghost" onClick={onClose} disabled={busy}>إلغاء</Button>
        </div>
      </div>
    </Screen>
  );
}

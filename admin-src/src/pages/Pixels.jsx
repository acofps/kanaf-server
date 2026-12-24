import React, { useState } from "react";
import { Search, Ghost, Instagram, Music2, X as XIcon, ExternalLink, CheckCircle2, CircleDashed, PauseCircle, ShieldCheck, Trash2, Save, AlertTriangle } from "lucide-react";
import { api } from "../api.js";
import { C, fmtDateTime } from "../theme.js";
import { Card, Button, Field, Textarea, Input, Spinner, ErrorBar, PageTitle, Notice, Badge, ConfirmPrompt, useAsync } from "../ui.jsx";

/* ============================================================
   بكسلات الإعلانات — KANAF-ORD-0062. يُلصق المعرّف أو كود المنصة كاملاً، والخادم يستخرج المعرّف وحده.
   ============================================================ */
const P = [
  { key: "google", name: "Google", icon: Search, tone: "users", site: "https://ads.google.com", id: "كود الوسم أو معرّفه", ex: "AW-123456789", events: true, ev: "AW-123456789/AbC-D_efG" },
  { key: "x", name: "X (تويتر)", icon: XIcon, tone: "settings", site: "https://ads.x.com", id: "كود البكسل أو معرّفه", ex: "o1abc", events: true, ev: "tw-o1abc-o2def" },
  { key: "snapchat", name: "سناب شات", icon: Ghost, tone: "carts", site: "https://ads.snapchat.com", id: "كود البكسل أو معرّفه", ex: "12345678-90ab-cdef-1234-567890abcdef" },
  { key: "meta", name: "إنستقرام وفيسبوك (Meta)", icon: Instagram, tone: "discounts", site: "https://business.facebook.com/events_manager2", id: "كود البكسل أو معرّفه", ex: "1234567890123456" },
  { key: "tiktok", name: "تيك توك", icon: Music2, tone: "content", site: "https://ads.tiktok.com", id: "كود البكسل أو معرّفه", ex: "C4ABCDEFGHIJKLMNOPQR" },
];

function PixelCard({ p, row, canEdit, onSaved, toast }) {
  const [v, setV] = useState({ pixelId: row?.pixel_id || "", signupEvent: row?.signup_event || "", purchaseEvent: row?.purchase_event || "" });
  const [busy, setBusy] = useState(false); const [err, setErr] = useState(""); const [del, setDel] = useState(false);
  const put = (k) => (e) => setV((x) => ({ ...x, [k]: e.target.value }));
  const run = async (fn, msg) => { setBusy(true); setErr(""); try { const all = await fn(); const r = all.pixels[p.key]; setV({ pixelId: r?.pixel_id || "", signupEvent: r?.signup_event || "", purchaseEvent: r?.purchase_event || "" }); onSaved(all); toast(msg); } catch (e) { setErr(e?.arabic || e?.code || "تعذّر الحفظ."); } finally { setBusy(false); } };
  const missing = p.events && row && !row.signup_event;
  const state = !row ? ["textMuted", CircleDashed, "غير مضبوط"] : !row.enabled ? ["amber", PauseCircle, "موقوف"] : missing ? ["amber", AlertTriangle, "يعدّ الزيارات فقط"] : ["green", CheckCircle2, "مفعّل"];
  const S = state[1];
  return (
    <Card>
      <div className="flex items-start gap-3 mb-4">
        <span aria-hidden="true" className="tile-ic" style={{ background: `color-mix(in srgb, var(--sec-${p.tone}) var(--sec-tint), transparent)` }}><p.icon size={20} color={`var(--sec-${p.tone})`} /></span>
        <div className="flex-1 min-w-0">
          <h3 className="text-sm font-bold" style={{ color: C.text }}>{p.name}</h3>
          <a href={p.site} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-[12px] font-bold" style={{ color: C.teal, minHeight: 28 }}>فتح حساب الإعلانات <ExternalLink size={12} /></a>
        </div>
        <Badge color={state[0]}><span className="inline-flex items-center gap-1" data-testid={`px-${p.key}`}><S size={13} /> {state[2]}</span></Badge>
      </div>
      <div className="grid gap-3">
        <Field label={p.id} hint={<>الصق الكود كاملاً كما تعطيه المنصة، أو المعرّف وحده مثل <code dir="ltr">{p.ex}</code></>}>
          <Textarea rows={2} dir="ltr" value={v.pixelId} onChange={put("pixelId")} disabled={!canEdit} aria-label={`${p.name}: ${p.id}`} />
        </Field>
        {p.events && <>
          <Field label="حدث التسجيل" hint={<>من إجراء تحويل «تسجيل»: الكود أو الرمز مثل <code dir="ltr">{p.ev}</code></>}><Input dir="ltr" value={v.signupEvent} onChange={put("signupEvent")} disabled={!canEdit} aria-label={`${p.name}: حدث التسجيل`} /></Field>
          <Field label="حدث الاشتراك المدفوع" hint="لا يُرسل إلا إذا شغّلت إرسال الاشتراكات أسفل الصفحة."><Input dir="ltr" value={v.purchaseEvent} onChange={put("purchaseEvent")} disabled={!canEdit} aria-label={`${p.name}: حدث الاشتراك المدفوع`} /></Field>
        </>}
        <ErrorBar error={err} />
        {canEdit && (
          <div className="flex gap-2 flex-wrap">
            <Button onClick={() => run(() => api.savePixel(p.key, { ...v, enabled: row?.enabled !== false }), "حُفظ. يصل إلى الموقع خلال خمس دقائق.")} busy={busy} disabled={!v.pixelId.trim()}><Save size={15} /> حفظ</Button>
            {row && <Button variant="ghost" disabled={busy} onClick={() => run(() => api.savePixel(p.key, { pixelId: row.pixel_id, signupEvent: row.signup_event, purchaseEvent: row.purchase_event, enabled: !row.enabled }), row.enabled ? "أُوقف." : "شُغّل.")}>{row.enabled ? "إيقاف" : "تشغيل"}</Button>}
            {row && <Button variant="danger" disabled={busy} onClick={() => setDel(true)}><Trash2 size={15} /> حذف</Button>}
          </div>
        )}
        {row && <p className="text-[11px]" style={{ color: C.textFaint }}>آخر حفظ: {fmtDateTime(row.updated_at)}{row.updated_by ? ` · ${row.updated_by}` : ""}</p>}
      </div>
      <ConfirmPrompt open={del} title={`حذف بكسل ${p.name}`} description="يتوقف عدّ نتائج حملات هذه المنصة." danger onClose={() => setDel(false)} onConfirm={async () => { await run(() => api.deletePixel(p.key), "حُذف."); setDel(false); }} />
    </Card>
  );
}

export default function Pixels({ toast }) {
  const s = useAsync(() => api.pixels(), []); const [fresh, setFresh] = useState(null); const [busy, setBusy] = useState(false); const [err, setErr] = useState("");
  const d = fresh ? { ...s.data, ...fresh } : s.data;
  if (s.error) return <ErrorBar error={s.error} />;
  if (!d) return <div className="py-16 flex justify-center"><Spinner /></div>;
  const toggle = async () => { setBusy(true); setErr(""); try { setFresh(await api.savePixelSettings(!d.purchaseEnabled)); toast(d.purchaseEnabled ? "أُوقف إرسال الاشتراكات." : "شُغّل إرسال الاشتراكات."); } catch (e) { setErr(e?.arabic || e?.code || "تعذّر الحفظ."); } finally { setBusy(false); } };
  return (
    <div className="mx-auto" style={{ maxWidth: 1400 }}>
      <PageTitle title="بكسلات الإعلانات" subtitle="تخبر منصة الإعلان أن الزائر وصل أو سجّل، فتعرف أي حملة نجحت." />
      <Notice icon={ShieldCheck} tone="green">يعمل البكسل بعد موافقة الزائر فقط، ومعزولاً عن الموقع: لا يصل للمنصات اسم ولا بريد ولا ما يكتبه الزائر ولا الأقسام التي يفتحها.</Notice>
      <div className="grid gap-4 mb-4 items-start" style={{ gridTemplateColumns: "repeat(auto-fit,minmax(min(100%,360px),1fr))" }}>
        {P.map((p) => <PixelCard key={p.key} p={p} row={d.pixels[p.key]} canEdit={d.canEdit} onSaved={setFresh} toast={toast} />)}
        <Card>
          <h3 className="text-sm font-bold mb-2" style={{ color: C.text }}>إرسال الاشتراكات المدفوعة</h3>
          <p className="text-[12px] leading-6 mb-3" style={{ color: C.textMuted }}>يخبر المنصات بأن الزائر اشترك وبكم. وهو مطفأ لأن نظام حماية البيانات الشخصية (المادة 26) لا يجيز استعمال البيانات الصحية والنفسية في التسويق، وقد يُعدّ الاشتراك في خدمة نفسية منها. اسأل مستشاراً قانونياً قبل تشغيله.</p>
          <ErrorBar error={err} />
          <div className="flex items-center gap-3">
            <Badge color={d.purchaseEnabled ? "green" : "textMuted"}>{d.purchaseEnabled ? "يُرسل" : "مطفأ"}</Badge>
            {d.canEdit && <Button variant="ghost" busy={busy} onClick={toggle}>{d.purchaseEnabled ? "إيقاف الإرسال" : "تشغيل الإرسال"}</Button>}
          </div>
        </Card>
      </div>
    </div>
  );
}

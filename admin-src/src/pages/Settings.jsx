import React, { useState } from "react";
import {
  Save, AlertTriangle, Pencil, Sparkles, LifeBuoy, AtSign, BellRing, RefreshCw, ShieldCheck, SlidersHorizontal, Coins, Landmark, Globe,
} from "lucide-react";
import { api } from "../api.js";
import { C, fmtDateTime } from "../theme.js";
import {
  Card, PageTitle, Button, Badge, Field, Input, Select, Textarea, Spinner, ErrorBar, useAsync, Screen, IconChip, Notice,
} from "../ui.jsx";
import { Link, navigate } from "../router.js";
import SiteFront from "./SiteFront.jsx";

/* ============================================================
   الإعدادات.

   ------------------------------------------------------------
   لماذا شاشة واحدة لثلاثة جداول
   ------------------------------------------------------------
   الإعدادات كانت موزّعة بلا منطق: الإعداد المالي (نسبة الضريبة
   والمنطقة الزمنية المحاسبية) **بلا شاشة إطلاقاً** رغم أن مساره
   مختبَر منذ المرحلة 3 — تغيير النسبة كان يحتاج نداءً مباشراً.
   والبيانات الضريبية داخل صفحة «الباقات»، وهو موضع غريب.

   جمعها هنا يجعل سؤال «ما الذي يمكن ضبطه في تنفس بحرية؟» له مكان واحد
   يُجاب فيه.

   ------------------------------------------------------------
   وشارة «لا يؤثر بعد» ليست تجميلاً
   ------------------------------------------------------------
   البند 6 يطلب تحديد ما هو UI-only وما هو مربوط فعلياً. والسبب أن
   الإعداد الذي يظهر في شاشة ولا يقرؤه أحد **أخطر من الغائب**:
   المسؤول يغيّره، ويرى «حُفظ»، ويبني على أنه سرى.

   وهو نفس نمط العطب الذي كلّف هذا المشروع مرتين — البث الذي كان
   يعيد dev-mock ويُحسب نجاحاً، والوثيقة التي وصفت استعلاماً بغير
   ما يفعل.

   الحالة تأتي من الخادم (`registry` في admin/settings.js) لا من
   قائمة مكتوبة هنا، فلا تتقادم.
   ============================================================ */

export default function Settings({ me, toast, route = [] }) {
  const state = useAsync(() => api.settingsOverview(), []);
  const d = state.data;

  if (state.loading) return <div className="py-16 flex justify-center"><Spinner /></div>;
  if (state.error) return <ErrorBar error={state.error} />;

  const registryFor = (key) => (d?.registry || []).find((r) => r.key === key);

  /* KANAF-ORD-0022 ب-4: «واجهة الموقع» صفحة /settings/site-front بصلاحية إعدادات التشغيل */
  if (route[0] === "site-front") {
    if (!d.sections?.app) return <Screen title="واجهة الموقع" back="/settings"><ErrorBar error="صلاحيتك لا تسمح بهذا الإجراء." /></Screen>;
    return <SiteFront toast={toast} />;
  }

  /* KANAF-ORD-0013 §3.2: تعديل إعداد تشغيل صفحة /settings/app/<key> لا نافذة */
  if (route[0] === "app" && route[1]) {
    const setting = (d.sections?.app?.values || []).find((r) => r.key === route[1]);
    if (!setting || !d.sections?.app?.canEdit) return <Screen title="الإعداد" back="/settings"><ErrorBar error="الإعداد غير موجود أو لا تملك تعديله." /></Screen>;
    return <EditAppSetting setting={setting} entry={registryFor(setting.key)}
      onClose={() => navigate("/settings")} onDone={() => { toast("حُفظ الإعداد."); state.reload(); navigate("/settings"); }} />;
  }

  return (
    <div>
      <PageTitle
        title="الإعدادات"
        subtitle="كل ما يمكن ضبطه في تنفس بحرية. يسري فور الحفظ، ويُسجَّل باسمك."
      />

      {d.sections?.billing && (
        <BillingSection section={d.sections.billing} registryFor={registryFor} toast={toast} onSaved={state.reload} />
      )}
      {d.sections?.tax && (
        <TaxSection section={d.sections.tax} registryFor={registryFor} toast={toast} onSaved={state.reload} />
      )}
      {d.sections?.app && (
        <Card className="mb-4">
          <div className="flex items-center gap-3 flex-wrap">
            <IconChip icon={Globe} tone="messages" size={42} />
            <div className="min-w-0" style={{ flex: "1 1 260px" }}>
              <h3 className="text-[15px] font-bold" style={{ color: C.text }}>واجهة الموقع</h3>
              <p className="text-[12px] leading-6" style={{ color: C.textMuted }}>روابط صفحات tanfs.net (المتجران والحسابات والبريد)، ونصّا سياسة الخصوصية وشروط الاستخدام.</p>
            </div>
            <Link to="/settings/site-front"><Button variant="soft"><Pencil size={15} /> {d.sections.app.canEdit ? "تعديل" : "عرض"}</Button></Link>
          </div>
        </Card>
      )}
      {d.sections?.app && (
        <AppSection section={d.sections.app} registryFor={registryFor} />
      )}
    </div>
  );
}

/** لا شارة لما يعمل — العمل هو الأصل. الشارة لما لا يغيّر شيئاً بعد. */
function WiredBadge({ entry }) {
  return entry && !entry.wired ? <Badge color="amber">لا يؤثر</Badge> : null;
}

function SectionHead({ icon, tone, title, children }) {
  return (
    <div className="flex items-start gap-3 mb-4">
      <IconChip icon={icon} tone={tone} size={42} />
      <div className="min-w-0"><h3 className="text-[15px] font-bold" style={{ color: C.text }}>{title}</h3><p className="text-[12px] leading-6" style={{ color: C.textMuted }}>{children}</p></div>
    </div>
  );
}

/* ============================================================
   الإعداد المالي — محصور بالمالك
   ============================================================ */
function BillingSection({ section, registryFor, toast, onSaved }) {
  const v = section.values;
  const [vatRate, setVatRate] = useState(String(v.vat_rate ?? ""));
  const [includes, setIncludes] = useState(!!v.prices_include_vat);
  const [currency, setCurrency] = useState(v.currency || "SAR");
  const [tz, setTz] = useState(v.reporting_timezone || "Asia/Riyadh");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  const save = async () => {
    if (String(vatRate).trim() === "") { setErr("النسبة مطلوبة: 0.15 لخمسة عشر بالمئة."); return; }   // Number("") = 0
    const r = Number(vatRate);
    if (!Number.isFinite(r) || r < 0 || r >= 1) {
      setErr("النسبة تُكتب ككسر عشري: 0.15 لخمسة عشر بالمئة، لا 15."); return;
    }
    setBusy(true); setErr("");
    try {
      await api.saveBillingSettings({
        vatRate: r, pricesIncludeVat: includes, currency, reportingTimezone: tz, });
 toast("حُفظ الإعداد المالي."); onSaved();
    } catch (e) { setErr(e?.arabic || "تعذّر الحفظ."); }
    finally { setBusy(false); }
  };

  return (
    <Card className="mb-4">
      <SectionHead icon={Coins} tone="billing" title="الإعداد المالي">يسري على كل فاتورة تصدر بعد الحفظ. الفواتير الصادرة لا تتغيّر.</SectionHead>

      <div className="grid gap-3" style={{ gridTemplateColumns: "repeat(auto-fit,minmax(220px,1fr))" }}>
        <Field label={<span className="inline-flex items-center gap-2">نسبة الضريبة <WiredBadge entry={registryFor("vat_rate")} /></span>}
          hint="كسر عشري: 0.15 = خمسة عشر بالمئة.">
          <Input value={vatRate} disabled={!section.canEdit} inputMode="decimal"
            onChange={(e) => setVatRate(e.target.value)} />
        </Field>

        <Field label={<span className="inline-flex items-center gap-2">العملة <WiredBadge entry={registryFor("currency")} /></span>}>
          <Input value={currency} disabled={!section.canEdit} onChange={(e) => setCurrency(e.target.value.toUpperCase())} />
        </Field>

        <Field label={<span className="inline-flex items-center gap-2">المنطقة الزمنية المحاسبية <WiredBadge entry={registryFor("reporting_timezone")} /></span>}
          hint="كل حدود التقارير محسوبة بها لا بتوقيت الخادم.">
          <Select value={tz} disabled={!section.canEdit} onChange={(e) => setTz(e.target.value)}>
            {["Asia/Riyadh", "UTC", "Asia/Dubai", "Africa/Cairo"].map((z) => <option key={z} value={z}>{z}</option>)}
          </Select>
        </Field>
      </div>

      <label className="flex items-center gap-2 text-xs mt-3" style={{ color: C.textMuted }}>
        <input type="checkbox" checked={includes} disabled={!section.canEdit}
          onChange={(e) => setIncludes(e.target.checked)} />
        الأسعار المعلنة شاملة الضريبة
      </label>

      {section.canEdit ? (
        <div className="mt-4 grid gap-3">
          <ErrorBar error={err} onClose={() => setErr("")} />
          <div><Button onClick={save} busy={busy}><Save size={15} /> حفظ</Button></div>
        </div>
      ) : (
        <p className="text-[11px] mt-4 flex items-center gap-1.5" style={{ color: C.textFaint }}>
          <AlertTriangle size={11} /> للعرض فقط — التعديل يحتاج صلاحية المالك.
        </p>
      )}
    </Card>
  );
}

/* ============================================================
   البيانات الضريبية
   ============================================================ */
function TaxSection({ section, registryFor, toast, onSaved }) {
  const v = section.values || {};
  const [legalName, setLegalName] = useState(v.legal_name || "");
  const [vatNumber, setVatNumber] = useState(v.vat_number || "");
  const [address, setAddress] = useState(v.address || "");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  const save = async () => {
    if (!/^\d{15}$/.test(vatNumber.trim())) { setErr("الرقم الضريبي خمسة عشر رقماً."); return; }
    setBusy(true); setErr("");
    try {
      await api.saveTaxSettings({ legalName: legalName.trim(), vatNumber: vatNumber.trim(), address: address.trim() });
      toast("حُفظت البيانات الضريبية."); onSaved();
    } catch (e) { setErr(e?.arabic || "تعذّر الحفظ."); }
    finally { setBusy(false); }
  };

  return (
    <div data-section="tax">
    <Card className="mb-4">
      <SectionHead icon={Landmark} tone="invoices" title="البيانات الضريبية للبائع">تظهر في كل فاتورة تصدر بعد الحفظ.</SectionHead>
      <Notice tone="amber" icon={AlertTriangle}>اكتب الاسم النظامي والرقم الضريبي كما في شهادة التسجيل الضريبي حرفاً بحرف: يدخلان في رمز QR، وأي اختلاف يجعل الفاتورة مخالفة.</Notice>

      <div className="grid gap-3">
        <Field label={<span className="inline-flex items-center gap-2">الاسم النظامي <WiredBadge entry={registryFor("legal_name")} /></span>}>
          <Input value={legalName} disabled={!section.canEdit} onChange={(e) => setLegalName(e.target.value)} />
        </Field>
        <Field label="الرقم الضريبي" hint="خمسة عشر رقماً.">
          <Input value={vatNumber} disabled={!section.canEdit} inputMode="numeric"
            onChange={(e) => setVatNumber(e.target.value.replace(/\D/g, ""))} />
        </Field>
        <Field label="العنوان">
          <Textarea rows={2} value={address} disabled={!section.canEdit} onChange={(e) => setAddress(e.target.value)} />
        </Field>
      </div>

      {section.canEdit ? (
        <div className="mt-4 grid gap-3">
          <ErrorBar error={err} onClose={() => setErr("")} />
          <div><Button onClick={save} busy={busy}><Save size={15} /> حفظ</Button></div>
        </div>
      ) : (
        <p className="text-[11px] mt-4 flex items-center gap-1.5" style={{ color: C.textFaint }}>
          <AlertTriangle size={11} /> للعرض فقط — التعديل يحتاج صلاحية المالك.
        </p>
      )}
      {v.updated_at && (
        <p className="text-[10px] mt-3" style={{ color: C.textFaint }}>آخر تعديل: {fmtDateTime(v.updated_at)}</p>
      )}
    </Card>
    </div>
  );
}

/* ============================================================
   إعدادات التشغيل
   ============================================================ */
/* قيمة الإعداد كما يقرؤها المالك: المنطقية «مفعّل/مطفأ»، والفارغة «غير مضبوط»، والرمز باسمه العربي. */
const POLICY = { plus_only: "المشتركون فقط", all_verified: "كل حساب مفعّل" };
function SettingValue({ value }) {
  if (typeof value === "boolean") return <Badge color={value ? "green" : "textMuted"}>{value ? "مفعّل" : "مطفأ"}</Badge>;
  if (value === null || value === undefined || value === "") return <Badge>غير مضبوط</Badge>;
  if (typeof value === "string") return <b className="text-[14px] break-words" style={{ color: C.text }}><bdi>{POLICY[value] || value}</bdi></b>;
  return <b className="text-[14px]" style={{ color: C.text }}>{typeof value === "number" ? value.toLocaleString("en-US") : JSON.stringify(value)}</b>;
}

/* مجموعات الإعدادات بمعناها عند المالك. ما لا مجموعة له يظهر في «أخرى» ولا يختفي. */
const GROUPS = [
  { title: "سند", icon: Sparkles, tone: "content", keys: ["assistant_access_policy", "assistant_global_daily_cap"] },
  { title: "الدعم وواتساب", icon: LifeBuoy, tone: "messages", keys: ["support_email", "support_hours", "whatsapp_enabled", "whatsapp_number"] },
  { title: "الحسابات والمتجران", icon: AtSign, tone: "users", keys: ["social_x_handle", "social_instagram_handle", "social_tiktok_handle", "app_store_url", "google_play_url"] },
  { title: "التذكير والبريد", icon: BellRing, tone: "notifications", keys: ["daily_reminder_time", "marketing_email_footer"] },
  { title: "التجديد التلقائي", icon: RefreshCw, tone: "subscribers", keys: ["autorenew_notice_days", "autorenew_max_attempts", "autorenew_retry_hours"] },
  { title: "اللوحة والاسم", icon: ShieldCheck, tone: "settings", keys: ["admin_session_minutes", "app_public_name"] },
];

function AppSection({ section, registryFor }) {
  const rows = section.values || [];
  const known = new Set(GROUPS.flatMap((g) => g.keys));
  const groups = [...GROUPS, { title: "أخرى", icon: SlidersHorizontal, tone: "settings", keys: rows.map((r) => r.key).filter((k) => !known.has(k)) }];
  return (
    <div className="grid gap-4 xl:grid-cols-2 items-start">
      {groups.map((g) => {
        const items = g.keys.map((k) => rows.find((r) => r.key === k)).filter(Boolean);
        if (!items.length) return null;
        return (
          <section key={g.title} className="panel">
            <h3 className="flex items-center gap-3 px-4 py-3 text-[15px] font-bold" style={{ color: C.text, borderBottom: `1px solid ${C.line}` }}>
              <IconChip icon={g.icon} tone={g.tone} size={36} /> {g.title}
            </h3>
            {items.map((r) => {
              const entry = registryFor(r.key);
              return (
                <div key={r.key} className="flex items-start gap-3 px-4 py-3" data-setting={r.key} style={{ borderTop: `1px solid ${C.lineSoft}` }}>
                  <div className="min-w-0 flex-1">
                    <p className="flex items-center gap-2 flex-wrap text-[13px] font-bold" style={{ color: C.textMuted }}>{entry?.label || r.key} <WiredBadge entry={entry} /></p>
                    <p className="mt-1"><SettingValue value={r.value} /></p>
                    {entry?.note && <p className="text-[12px] leading-6 mt-1" style={{ color: C.textFaint }}>{entry.note}</p>}
                  </div>
                  {section.canEdit && <Link to={`/settings/app/${encodeURIComponent(r.key)}`} aria-label={`تعديل ${entry?.label || r.key}`}><Button size="sm" variant="ghost"><Pencil size={14} /> تعديل</Button></Link>}
                </div>
              );
            })}
          </section>
        );
      })}
    </div>
  );
}

/* ما يجوز تركه فارغاً: الفراغ يُرسل null، وهو في الخادم «غير مضبوط» فيختفي أثره. */
const NULLABLE = new Set(["whatsapp_number", "marketing_email_footer", "social_x_handle", "social_instagram_handle", "social_tiktok_handle", "app_store_url", "google_play_url"]);

function EditAppSetting({ setting, entry, onClose, onDone }) {
  const isNumber = typeof setting.value === "number";
  /* ------------------------------------------------------------
     القيمة المنطقية تحتاج مفتاحاً لا حقل نص.

     ⚠️ بلا هذا الفرع كان محرّر الإعدادات يرسل السلسلة "true"
     لمفتاح زر واتساب، فيردّها الخادم بـvalue_must_be_boolean —
     أي أن الزر **لا يمكن تشغيله من اللوحة إطلاقاً**. وكل إعداد
     كان نصّاً قبل هذه المرحلة، فلم يظهر النقص.

     ولا يُستنتج النوع من السجلّ بل من القيمة الحالية نفسها: هي
     في الجدول من نوعها الصحيح (JSONB)، والسجلّ لا يصف الأنواع.
     ------------------------------------------------------------ */
  const isBool = typeof setting.value === "boolean";
  const [boolValue, setBoolValue] = useState(setting.value === true);
  const [value, setValue] = useState(isNumber ? String(setting.value) : String(setting.value ?? ""));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  const nullable = NULLABLE.has(setting.key);
  const isPolicy = setting.key === "assistant_access_policy";
  const save = async (forceClear = false) => {
    const clearing = nullable && (forceClear || !String(value).trim());
    if (!isBool && !clearing && !String(value).trim()) { setErr("القيمة لا تكون فارغة."); return; }
    setBusy(true); setErr("");
    try {
      const payload = clearing ? null : isBool ? boolValue : (isNumber ? Number(value) : value);
      await api.updateAppSetting(setting.key, payload);
      onDone();
    } catch (e) { setErr(e?.arabic || "تعذّر الحفظ."); }
    finally { setBusy(false); }
  };

  return (
    <Screen title={entry?.label || setting.key} back="/settings" backLabel="الإعدادات">
      <div style={{ maxWidth: 560 }}>
        {entry && !entry.wired && (
          <Notice tone="amber" icon={AlertTriangle}>{entry.note}</Notice>
        )}
        <div className="grid gap-3">
          {/* KANAF-ORD-0022 ملحق §2-3: ملاحظة الإعداد المربوط (ومنها لأي موضع هو) تحت حقله. */}
          <Field label="القيمة" hint={entry?.wired ? entry?.note : undefined}>
            {isBool ? (
              <div className="flex gap-2">
                {[[true, "مفعّل"], [false, "مطفأ"]].map(([v, label]) => (
                  <button key={String(v)} type="button" onClick={() => setBoolValue(v)}
                    className="px-4 py-2 rounded-xl text-xs font-bold flex-1"
                    style={{
                      background: boolValue === v ? C.tealSoft : C.surfaceAlt,
                      color: boolValue === v ? C.teal : C.textMuted,
                      border: `1px solid ${boolValue === v ? C.teal : C.line}`,
                    }}>
                    {label}
                  </button>
                ))}
              </div>
            ) : isPolicy ? (
              <Select value={value} onChange={(e) => setValue(e.target.value)}>
                {Object.entries(POLICY).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
              </Select>
            ) : String(setting.value ?? "").length > 60 || setting.key === "marketing_email_footer"
              ? <Textarea rows={3} value={value} onChange={(e) => setValue(e.target.value)} />
              : <Input value={value} dir={/_url$|_handle$|_email$|_number$|_time$/.test(setting.key) ? "ltr" : undefined} type={setting.key === "daily_reminder_time" ? "time" : "text"} inputMode={isNumber ? "numeric" : undefined} onChange={(e) => setValue(e.target.value)} />}
          </Field>
          <ErrorBar error={err} onClose={() => setErr("")} />
          <div className="flex gap-2">
            <Button onClick={() => save(false)} busy={busy}><Save size={15} /> حفظ</Button>
            {nullable && setting.value !== null && setting.value !== "" && (
              <Button variant="warn" onClick={() => save(true)} disabled={busy}>مسح القيمة</Button>
            )}
            <Button variant="ghost" onClick={onClose} disabled={busy}>إلغاء</Button>
          </div>
        </div>
      </div>
    </Screen>
  );
}

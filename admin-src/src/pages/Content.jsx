import React, { useState } from "react";
import {
  Check, X, CalendarClock, Pencil, History, Rocket, Wrench, Route, Layers, NotebookPen, BookOpen, Eye, EyeOff, Hourglass, LayoutGrid, ShieldCheck, Tag, Sparkles,
} from "lucide-react";
import { api } from "../api.js";
import { Link, navigate, useQueryState, href } from "../router.js";
import { C, CONTENT_TYPE_LABEL, REVIEW_LABEL, can, fmtDateTime, toIsoWithOffset, toLocalInput } from "../theme.js";
import {
  PageTitle, Button, Badge, Field, Input, Select, SearchBox, Spinner, Empty, ErrorBar, Modal, Screen, ConfirmPrompt, Pager,
  Tiles, Tabs, Switch, MoreMenu, IconChip, Notice, useAsync,
} from "../ui.jsx";

/* ============================================================
   إدارة المحتوى.

   هذه الشاشة هي ما كانت المرحلة 4 تعد به: زر ينشر محتوى فيراه
   المستخدم فعلاً. قبلها كانت الصفحة تقرأ جدولاً فارغاً لا يقرأه
   التطبيق، وكان النشر يتم بأمر في الطرفية.

   شرطان مستقلان يحكمان الظهور، ولهما زران منفصلان عمداً:
     • الاعتماد السريري — قرار على المحتوى نفسه.
     • مفتاح الإطلاق   — كاسر دائرة يوقف محتوى حياً فوراً بلا
       إعادة مراجعة، ويعيده بضغطة.

   الإيقاف الطارئ لا ينبغي أن يكلّف دورة مراجعة كاملة لاستعادته.
   ============================================================ */

const TYPES = ["", "journey", "overlay", "notebook", "cbt_tool", "library_article"];

export default function Content({ me, toast, route = [] }) {
  /* KANAF-ORD-0013 §3.2: التحرير والجدولة والسجل صفحات: /content/<type>/<key>/<edit|schedule|history> */
  if (route.length >= 3) return <ContentItemScreen type={route[0]} ckey={route[1]} action={route[2]} me={me} toast={toast} />;
  return <ContentList me={me} toast={toast} />;
}

function ContentItemScreen({ type, ckey, action, me, toast }) {
  const st = useAsync(() => api.getContentItem(type, ckey), [type, ckey]);
  const item = st.data?.item;
  const done = (msg) => { toast(msg); navigate("/content"); };
  const close = () => navigate("/content");
  if (st.loading) return <div className="py-10 flex justify-center"><Spinner /></div>;
  if (!item) return <Screen title="المحتوى" back="/content"><ErrorBar error={st.error || "العنصر غير موجود."} /></Screen>;
  if (action === "edit") return <EditPresentation item={item} me={me} onClose={close} onDone={() => done("حُدّث العرض.")} />;
  if (action === "schedule") return <ScheduleContent item={item} onClose={close} onDone={() => done("حُفظت الجدولة.")} />;
  return <HistoryScreen item={item} onClose={close} />;
}

/* النوع: اسمه جمعاً وأيقونته ولونه — في التبويب وفي بطاقة العنصر معاً. */
const TYPE_LOOK = {
  cbt_tool: { plural: "الأدوات", icon: Wrench, tone: "messages" },
  journey: { plural: "الرحلات", icon: Route, tone: "content" },
  overlay: { plural: "النسخ السياقية", icon: Layers, tone: "users" },
  notebook: { plural: "الدفاتر", icon: NotebookPen, tone: "carts" },
  library_article: { plural: "المقالات", icon: BookOpen, tone: "invoices" },
};
const lookOf = (t) => TYPE_LOOK[t] || { plural: t, icon: BookOpen, tone: "content" };
const nameOf = (it) => it.title || CONTENT_TYPE_LABEL[it.content_type] || "بلا عنوان";
const pathOf = (it, action) => `/content/${encodeURIComponent(it.content_type)}/${encodeURIComponent(it.content_key)}/${action}`;

function ContentList({ me, toast }) {
  const [type] = useQueryState("type", "");
  const [view, setView] = useQueryState("state", "");
  const [search, setSearch] = useQueryState("q", "");
  const [page, setPage] = useQueryState("page", 1);
  const pageSize = 24;

  const [pending, setPending] = useState(null);   // { title, description, danger, confirmLabel, run }
  const [bulk, setBulk] = useState(false);

  const canReview = can(me, "content:review");
  const canLaunch = can(me, "content:toggle_launch");
  const canBulk = can(me, "content:bulk_publish");
  const canSchedule = can(me, "content:schedule");
  const canEdit = can(me, "content:edit_presentation");

  const list = useAsync(
    () => api.listContent({ type: type || undefined, state: view || undefined, search: search.trim() || undefined, limit: pageSize, offset: (page - 1) * pageSize }),
    [type, view, search, page]
  );
  const items = list.data?.items || [];
  const total = list.data?.total || 0;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));

  const byType = list.data?.counts;
  const sum = (k) => byType && Object.entries(byType).filter(([t]) => !type || t === type).reduce((n, [, c]) => n + c[k], 0);
  const pick = (v) => { setView(v); setPage(1); };
  const query = (t) => href("/content", { type: t, state: view, q: search });

  /* الخطأ يبقى داخل نافذة التأكيد (ConfirmPrompt يعرضه)، والنجاح يُحدّث القائمة. */
  const ask = (p, fn, okMsg) => setPending({ ...p, run: async () => { await fn(); toast(okMsg); list.reload(); } });
  const askReject = (it) => ask({ title: `رفض «${nameOf(it)}»`, description: "يختفي من التطبيق فوراً إن كان ظاهراً، ولا يعيده النشر الجماعي. تقدر تعتمده لاحقاً من هنا.", confirmLabel: "رفض", danger: true },
    () => api.reviewContent(it.id, "rejected"), "رُفض المحتوى.");
  const askApprove = (it) => ask({ title: `اعتماد «${nameOf(it)}»`, description: "الاعتماد يعني أن هذا النص مناسب لشخص قد يكون في ضائقة. بعده تقدر تُظهره في التطبيق.", confirmLabel: "اعتماد" },
    () => api.reviewContent(it.id, "approved"), "اعتُمد المحتوى.");
  const askToggle = (it) => ask(it.launch_enabled
    ? { title: `إخفاء «${nameOf(it)}»`, description: "سيختفي من التطبيق فوراً لكل المستخدمين.", confirmLabel: "إخفاء", danger: true }
    : { title: `إظهار «${nameOf(it)}»`, description: "سيظهر في التطبيق فوراً لكل من تشمله باقته، ما لم تكن له جدولة لاحقة.", confirmLabel: "إظهار" },
    () => api.toggleContentLaunch(it.id, !it.launch_enabled), it.launch_enabled ? "أُخفي المحتوى." : "ظهر المحتوى.");

  return (
    <div>
      <PageTitle title="المحتوى" subtitle="ما يراه المستخدم في التطبيق. كل تغيير هنا يظهر عنده فوراً.">
        {canBulk && <Button variant="soft" onClick={() => setBulk(true)}><Rocket size={16} /> نشر جماعي</Button>}
      </PageTitle>

      <Tiles label="تصفية بالحالة" items={[
        { key: "all", label: "كل العناصر", value: sum("all"), icon: BookOpen, tone: "content", active: !view, onClick: () => pick("") },
        { key: "live", label: "ظاهر في التطبيق", value: sum("live"), icon: Eye, tone: "green", active: view === "live", onClick: () => pick("live") },
        { key: "hidden", label: "مخفي", value: sum("hidden"), icon: EyeOff, tone: "settings", active: view === "hidden", onClick: () => pick("hidden") },
        { key: "review", label: "ينتظر المراجعة", value: sum("review"), icon: Hourglass, tone: "amber", active: view === "review", onClick: () => pick("review") },
      ]} />

      <Tabs label="تصفية بالنوع" items={[
        { key: "", to: query(""), label: "كل الأنواع", icon: LayoutGrid, on: !type },
        ...Object.keys(TYPE_LOOK).filter((t) => byType?.[t]).map((t) => ({ key: t, to: query(t), label: lookOf(t).plural, icon: lookOf(t).icon, on: type === t, count: byType[t].all })),
      ]} />

      <div className="mb-4" style={{ maxWidth: 420 }}><SearchBox value={search} onChange={(v) => { setSearch(v); setPage(1); }} placeholder="ابحث بعنوان العنصر…" /></div>

      <ErrorBar error={list.error} />
      {list.loading && !list.data ? <div className="py-8 flex justify-center"><Spinner /></div>
        : items.length === 0 ? <div className="panel"><Empty icon={BookOpen}>{view === "review" ? "لا عناصر تنتظر مراجعتك." : "لا عناصر تطابق ما اخترته."}</Empty></div>
        : (
          <div className="cards">
            {items.map((it) => {
              const look = lookOf(it.content_type);
              const approved = it.clinical_review_status === "approved";
              return (
                <article key={it.id} className="row-card" data-testid="content-card">
                  <div className="flex items-start gap-3">
                    <IconChip icon={look.icon} tone={look.tone} size={44} />
                    <div className="min-w-0 flex-1">
                      <h3 className="text-[15px] font-bold leading-6" style={{ color: C.text }}>{nameOf(it)}</h3>
                      <p className="text-[12px]" style={{ color: C.textMuted }}>{CONTENT_TYPE_LABEL[it.content_type] || it.content_type}</p>
                    </div>
                    <Badge color={it.subscription_tier === "plus" ? "gold" : "textMuted"}>{it.subscription_tier === "plus" ? "تنفس+" : "مجاني"}</Badge>
                  </div>

                  <div className="flex items-center justify-between gap-2 my-3 flex-wrap" style={{ minHeight: 40 }}>
                    {approved && canLaunch
                      ? <Switch on={it.launch_enabled} label={`${it.launch_enabled ? "إخفاء" : "إظهار"} «${nameOf(it)}»`} onClick={() => askToggle(it)} />
                      : <Badge color={approved ? (it.is_live ? "green" : "textMuted") : it.clinical_review_status === "rejected" ? "crisis" : "amber"}>{approved ? (it.is_live ? "ظاهر" : "مخفي") : REVIEW_LABEL[it.clinical_review_status]}</Badge>}
                    {approved && !it.is_live && it.launch_enabled && <span className="text-[12px]" style={{ color: C.amber }}>{it.hidden_reason}</span>}
                    {canReview && !approved && (
                      <span className="flex gap-1.5">
                        <Button size="sm" variant="good" onClick={() => askApprove(it)}><Check size={14} /> اعتماد</Button>
                        {it.clinical_review_status !== "rejected" && <Button size="sm" variant="danger" onClick={() => askReject(it)}><X size={14} /> رفض</Button>}
                      </span>
                    )}
                  </div>

                  <div className="flex items-center gap-1.5 pt-3 mt-auto" style={{ borderTop: `1px solid ${C.lineSoft}` }}>
                    {canEdit && <Link to={pathOf(it, "edit")}><Button size="sm" variant="soft"><Pencil size={14} /> تعديل</Button></Link>}
                    {canSchedule && <Link to={pathOf(it, "schedule")}><Button size="sm" variant="ghost"><CalendarClock size={14} /> جدولة</Button></Link>}
                    <Link to={pathOf(it, "history")}><Button size="sm" variant="ghost"><History size={14} /> السجل</Button></Link>
                    <span className="mr-auto">{canReview && approved && <MoreMenu label={`المزيد لـ«${nameOf(it)}»`} items={[{ label: "رفض المحتوى", icon: X, danger: true, onClick: () => askReject(it) }]} />}</span>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      <Pager page={page} totalPages={totalPages} total={total} onPage={setPage} />

      <ConfirmPrompt open={!!pending} title={pending?.title || ""} description={pending?.description} confirmLabel={pending?.confirmLabel}
        danger={pending?.danger} onConfirm={() => pending.run()} onClose={() => setPending(null)} />
      <BulkPublish open={bulk} onClose={() => setBulk(false)}
        onDone={(n) => { setBulk(false); list.reload(); toast(n ? `ظهر في التطبيق: ${n}.` : "لا جديد: كل ما في النطاق ظاهر من قبل."); }} />
    </div>
  );
}

/* ------------------------------------------------------------
   تحرير العرض — العنوان والتصنيف والترتيب والطبقة.

   الطبقة محصورة بصلاحية مدير لأنها **قرار مالي**: تحويل رحلة إلى
   مجانية يلغي سبب اشتراك. الحقل يُعطَّل بصرياً لمن دونها بدل أن
   يرسل ويُرفض.
   ------------------------------------------------------------ */
function EditPresentation({ item, me, onClose, onDone }) {
  const [title, setTitle] = useState(item.title || "");
  const [category, setCategory] = useState(item.category || "");
  const [order, setOrder] = useState(item.display_order ?? 0);
  const [tier, setTier] = useState(item.subscription_tier || "free");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const canTier = can(me, "content:change_tier");

  const save = async () => {
    setBusy(true); setErr("");
    try {
      const patch = { title, category, displayOrder: Number(order) };
      if (canTier && tier !== item.subscription_tier) patch.subscriptionTier = tier;
      await api.updateContentPresentation(item.content_type, item.content_key, patch);
      onDone();
    } catch (e) { setErr(e?.arabic || "تعذّر الحفظ."); }
    finally { setBusy(false); }
  };

  return (
    <Screen title={`تعديل «${nameOf(item)}»`} back="/content" backLabel="المحتوى">
      <div className="space-y-3" style={{ maxWidth: 620 }}>
        <Field label="العنوان"><Input value={title} onChange={(e) => setTitle(e.target.value)} /></Field>
        <Field label="التصنيف" hint="رمز يجمع العناصر المتشابهة. اتركه كما هو إن لم تكن متأكداً."><Input value={category} onChange={(e) => setCategory(e.target.value)} /></Field>
        <Field label="ترتيب العرض"><Input type="number" value={order} onChange={(e) => setOrder(e.target.value)} /></Field>
        <Field label="لمن يظهر" hint={canTier ? "تحويله بين مجاني وتنفس+ قرار مالي، ويُسجَّل باسمك في سجل الإجراءات." : "يحتاج صلاحية مدير."}>
          <Select value={tier} disabled={!canTier} onChange={(e) => setTier(e.target.value)}>
            <option value="free">مجاني للجميع</option>
            <option value="plus">لمشتركي تنفس+</option>
          </Select>
        </Field>
        <p className="text-[12px] leading-6" style={{ color: C.textFaint }}>المعرّف التقني: <code dir="ltr">{item.content_key}</code> · الإصدار {item.content_version}</p>
        <ErrorBar error={err} />
        <div className="flex gap-2 pt-1">
          <Button onClick={save} busy={busy}>حفظ</Button>
          <Button variant="ghost" onClick={onClose} disabled={busy}>إلغاء</Button>
        </div>
      </div>
    </Screen>
  );
}

/* ------------------------------------------------------------
   الجدولة.

   لا وظيفة خلفية تحوّل «مجدول» إلى «منشور» — الخادم يقارن التاريخين
   بالوقت الحالي في كل قراءة. فيستحيل أن يظهر عنصر قبل وقته،
   ويستحيل أن يتأخر لأن وظيفة ما لم تعمل.

   المتصفح يرسل الوقت بإزاحة جهازك الصريحة، والخادم يخزّنه لحظةً
   مطلقة. لا تُخزَّن أوقات محلية بلا إزاحة إطلاقاً.
   ------------------------------------------------------------ */
function ScheduleContent({ item, onClose, onDone }) {
  const [pub, setPub] = useState(toLocalInput(item.publish_at));
  const [unpub, setUnpub] = useState(toLocalInput(item.unpublish_at));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  const save = async () => {
    setBusy(true); setErr("");
    try {
      await api.scheduleContent(item.content_type, item.content_key, {
        publishAt: toIsoWithOffset(pub),
        unpublishAt: toIsoWithOffset(unpub),
      });
      onDone();
    } catch (e) { setErr(e?.arabic || "تعذّرت الجدولة."); }
    finally { setBusy(false); }
  };

  return (
    <Screen title={`جدولة «${nameOf(item)}»`} back="/content" backLabel="المحتوى">
      <div className="space-y-3" style={{ maxWidth: 620 }}>
        <Notice icon={CalendarClock}>الجدولة وحدها لا تُظهر العنصر: لا بد أن يكون معتمداً، ومفتاح «ظاهر» في صفحة المحتوى مفتوحاً.</Notice>
        <Field label="يظهر ابتداءً من" hint="اتركه فارغاً ليظهر فور التفعيل.">
          <Input type="datetime-local" value={pub} onChange={(e) => setPub(e.target.value)} />
        </Field>
        <Field label="يختفي عند" hint="اتركه فارغاً ليبقى بلا نهاية.">
          <Input type="datetime-local" value={unpub} onChange={(e) => setUnpub(e.target.value)} />
        </Field>
        <ErrorBar error={err} />
        <div className="flex gap-2 pt-1">
          <Button onClick={save} busy={busy}>حفظ الجدولة</Button>
          <Button variant="ghost" onClick={() => { setPub(""); setUnpub(""); }} disabled={busy}>مسح التواريخ</Button>
          <Button variant="ghost" onClick={onClose} disabled={busy}>إلغاء</Button>
        </div>
      </div>
    </Screen>
  );
}

/** سجل تغييرات العنصر — يُكتب صف لكل تغيير ولا يُعدَّل ولا يُحذف. */
function HistoryScreen({ item, onClose }) {
  const h = useAsync(() => api.getContentItem(item.content_type, item.content_key), [item.content_key]);
  const rows = h.data?.history || [];
  const KIND = {
    review: ["مراجعة", ShieldCheck, "green"], publish: ["إظهار", Eye, "green"], unpublish: ["إخفاء", EyeOff, "amber"],
    schedule: ["جدولة", CalendarClock, "users"], tier_change: ["تغيير بين مجاني وتنفس+", Tag, "discounts"],
    presentation: ["تعديل العنوان أو الترتيب", Pencil, "content"], seed: ["إضافة أولى", Sparkles, "messages"],
  };
  return (
    <Screen title={`سجل «${nameOf(item)}»`} back="/content" backLabel="المحتوى">
      {h.loading ? <div className="py-6 flex justify-center"><Spinner /></div>
        : rows.length === 0 ? <Empty icon={History}>لا تغييرات مسجّلة على هذا العنصر.</Empty>
        : (
          <div className="space-y-2">
            {rows.map((r, i) => { const [label, Icon, tone] = KIND[r.change_kind] || [r.change_kind, History, "content"]; return (
              <div key={i} className="rounded-xl p-3 flex items-start gap-3" style={{ background: C.surfaceAlt }}>
                <IconChip icon={Icon} tone={tone} size={36} />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <b className="text-[13px]" style={{ color: C.text }}>{label}</b>
                    <span className="text-[11px]" style={{ color: C.textFaint }}>{fmtDateTime(r.created_at)}</span>
                  </div>
                  <p className="text-[12px] leading-6" style={{ color: C.textMuted }}>{r.changed_by_name || "النظام"}{r.note ? ` — ${r.note}` : ""}</p>
                </div>
              </div>
            ); })}
          </div>
        )}
    </Screen>
  );
}

/* ------------------------------------------------------------
   النشر الجماعي — أخطر فعل في هذه اللوحة.

   لا يعمل بالافتراض: لا بد من تحديد نوع أو تأكيد «كل المحتوى»
   صراحةً. ولا يمسّ المرفوض سريرياً إطلاقاً.
   ------------------------------------------------------------ */
function BulkPublish({ open, onClose, onDone }) {
  const [scope, setScope] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  const submit = async () => {
    setBusy(true); setErr("");
    try {
      const body = {};
      if (scope) body.type = scope; else body.all = true;
      const r = await api.bulkPublish(body);
      onDone(r.published ?? 0);
    } catch (e) { setErr(e?.arabic || "تعذّر النشر."); }
    finally { setBusy(false); }
  };

  return (
    <Modal open={open} onClose={onClose} title="نشر جماعي">
      <div className="rounded-xl p-3 mb-3" style={{ background: C.amberSoft }}>
        <p className="text-xs leading-6" style={{ color: C.amber }}>
          يعتمد كل المحتوى في النطاق المحدد ويُظهره للمستخدمين دفعة واحدة وفوراً.
          <br /><b>المرفوض لا يتغيّر</b>: يُراجَع كل عنصر منه وحده.
        </p>
      </div>
      <div className="space-y-3">
        <Field label="النطاق">
          <Select value={scope} onChange={(e) => setScope(e.target.value)}>
            <option value="">كل المحتوى</option>
            {TYPES.filter(Boolean).map((t) => <option key={t} value={t}>{lookOf(t).plural}</option>)}
          </Select>
        </Field>
        <ErrorBar error={err} />
        <div className="flex gap-2">
          <Button onClick={submit} busy={busy}>تأكيد النشر</Button>
          <Button variant="ghost" onClick={onClose} disabled={busy}>إلغاء</Button>
        </div>
      </div>
    </Modal>
  );
}

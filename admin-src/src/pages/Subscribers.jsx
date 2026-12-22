import React from "react";
import { Megaphone, BadgeCheck, RefreshCw, Users as UsersIcon, CalendarDays, CalendarRange, HelpCircle } from "lucide-react";
import { api } from "../api.js";
import { C, can, fmtDate } from "../theme.js";
import { Card, PageTitle, Button, Badge, Field, Select, Spinner, Empty, ErrorBar, Table, Td, Pager, Screen, Tiles, InitialAvatar, Notice, useAsync } from "../ui.jsx";
import { Link, navigate, useQueryState, href } from "../router.js";
import { UserLink, RENEWAL_STATUS } from "./Users.jsx";
import { Compose } from "./Notifications.jsx";

/* ============================================================
   الاشتراكات — KANAF-ORD-0013 §6

   المشتركون فعلياً (السارية اشتراكاتهم)، بفلترة الباقة والمدة. ومعنى «ساري»
   يُعرض في الصفحة كما يعيده الخادم، لا يُترك ضمنياً (§6.1).

   المراسلة الجماعية ترسل إلى المعروض بفلاتره لا إلى الجميع (§6.2): المستلمون
   يُجمَّدون من الخادم بالفلاتر نفسها، والعدد يُعرض ويُؤكَّد قبل الإرسال، والخادم
   يرفض (409) إن تغيّر بين العرض والإرسال. وتمرّ على آلية الحملات نفسها (§6.3).
   ============================================================ */

const RENEWAL = { manual: { label: "يدوي", color: "textMuted" }, automatic: { label: "تلقائي", color: "teal" } };

export default function Subscribers({ me, toast, route = [] }) {
  const [plan, setPlan] = useQueryState("plan", "");
  const [duration, setDuration] = useQueryState("duration", "");
  if (route[0] === "message") return <BulkMessage plan={plan} duration={duration} toast={toast} />;
  if (route[0] === "autorenew") return <AutoRenewCycles />;
  return <SubscriberList me={me} plan={plan} setPlan={setPlan} duration={duration} setDuration={setDuration} />;
}

function SubscriberList({ me, plan, setPlan, duration, setDuration }) {
  const [page, setPage] = useQueryState("page", 1);
  const state = useAsync(() => api.listSubscribers({ plan, duration, page }), [plan, duration, page]);
  const d = state.data;
  const rows = d?.subscribers || [];
  const canMessage = can(me, "notifications:create") && can(me, "notifications:send");

  return (
    <div>
      <PageTitle title="الاشتراكات" subtitle="من يسري اشتراكه الآن: فترته لم تنتهِ بعد. الملغى والمنتهي ليسا هنا.">
        <div className="flex gap-2 flex-wrap"><Link to="/subscribers/autorenew"><Button variant="ghost"><RefreshCw size={15} /> التجديد التلقائي</Button></Link>
        {canMessage && d?.total > 0 && (
          <Link to={href("/subscribers/message", { plan, duration })}>
            <Button><Megaphone size={16} /> راسل المعروضين ({d.total})</Button>
          </Link>
        )}</div>
      </PageTitle>
      <Tiles label="تصفية بالباقة" items={[
        { key: "", label: "كل المشتركين", value: d?.byPlan?.reduce((n, x) => n + x.n, 0), icon: UsersIcon, tone: "subscribers", active: !plan, onClick: () => { setPlan(""); setPage(1); } },
        ...(d?.byPlan || []).map((x) => ({ key: x.plan_key, label: x.name, value: x.n, icon: x.duration_days >= 300 ? CalendarRange : CalendarDays, tone: x.duration_days >= 300 ? "content" : "plans", active: plan === x.plan_key, onClick: () => { setPlan(x.plan_key); setPage(1); } })),
      ]} />
      <Card>
        <div className="grid gap-3 sm:grid-cols-2 mb-4" style={{ maxWidth: 520 }}>
          <Field label="نوع الباقة">
            <Select value={plan} onChange={(e) => { setPlan(e.target.value); setPage(1); }}>
              <option value="">كل الباقات</option>
              {(d?.options?.plans || []).map((p) => <option key={p.plan_key} value={p.plan_key}>{p.name}</option>)}
            </Select>
          </Field>
          <Field label="مدة الاشتراك">
            <Select value={duration} onChange={(e) => { setDuration(e.target.value); setPage(1); }}>
              <option value="">كل المدد</option>
              {(d?.options?.durations || []).map((x) => <option key={x} value={x}>{x} يوم</option>)}
            </Select>
          </Field>
        </div>
        <ErrorBar error={state.error} />
        {state.loading ? <div className="py-8 flex justify-center"><Spinner /></div>
          : rows.length === 0 ? <Empty icon={BadgeCheck}>لا مشتركين بهذا الاختيار.</Empty>
          : (
            <>
              <Table head={["المشترك", "الباقة", "المدة", "ينتهي", "التجديد"]}>
                {rows.map((s) => (
                  <tr key={s.user_id}>
                    <Td>
                      <div className="flex items-center gap-2.5">
                        <InitialAvatar id={s.user_id} name={s.name} size={36} />
                        <div className="min-w-0"><UserLink id={s.user_id} name={s.name} email={s.email} /><div className="text-[12px]" dir="ltr" style={{ color: C.textMuted, textAlign: "right" }}>{s.email}</div></div>
                      </div>
                    </Td>
                    <Td>{s.plan_name || s.plan_id}{s.status !== "active" && <span className="text-[10px]" style={{ color: C.amber }}> · {{ trialing: "تجريبي", past_due: "متأخر الدفع" }[s.status] || s.status}</span>}</Td>
                    <Td>{s.duration_days ? `${s.duration_days} يوم` : "—"}</Td>
                    <Td>{fmtDate(s.current_period_end)}</Td>
                    <Td><Badge color={(RENEWAL[s.renewal_mode] || RENEWAL.manual).color}>{(RENEWAL[s.renewal_mode] || RENEWAL.manual).label}</Badge></Td>
                  </tr>
                ))}
              </Table>
              <Pager page={d.page} totalPages={d.totalPages} total={d.total} onPage={setPage} />
            </>
          )}
      </Card>
    </div>
  );
}

/* مراسلة المعروض: المستلمون مجمَّدون من الخادم بالفلاتر نفسها، والعدد يُعرض ويُؤكَّد. */
function BulkMessage({ plan, duration, toast }) {
  const back = href("/subscribers", { plan, duration });
  const rec = useAsync(() => api.subscriberRecipients({ plan, duration }), [plan, duration]);
  if (rec.loading) return <div className="py-10 flex justify-center"><Spinner /></div>;
  if (rec.error || !rec.data?.count) return <Screen title="مراسلة المشتركين" back={back}><ErrorBar error={rec.error || "لا مستلمين بهذا الفلتر."} /></Screen>;
  const label = `المشتركون المعروضون (${rec.data.count})${duration ? ` · المدة: ${duration} يوم` : ""} — يُتحقق من العدد عند الإرسال.`;
  return (
    <Compose open fixedUserIds={rec.data.userIds} fixedLabel={label} back={back} title={`مراسلة المشتركين (${rec.data.count})`}
      onClose={() => navigate(back)} onDone={(m) => { toast(m); navigate(back); }} />
  );
}

/* KANAF-ORD-0013 §7.8 — دورات التجديد التلقائي عبر كل الأعضاء: المجهولة والمتوقفة والمتعثّرة أولاً. */
function AutoRenewCycles() {
  const [status, setStatus] = useQueryState("status", "");
  const [page, setPage] = useQueryState("page", 1);
  const state = useAsync(() => api.listAutorenewCycles({ status, page }), [status, page]);
  const d = state.data;
  return (
    <Screen title="التجديد التلقائي" back="/subscribers" backLabel="الاشتراكات">
      {d && (
        <>
          <Notice tone={d.enabled ? "green" : "amber"} icon={RefreshCw}>
            {d.enabled ? "التجديد التلقائي مفعَّل." : "التجديد التلقائي موقوف: لا يُخصم من أحد تلقائياً، وكل مشترك يجدّد بنفسه."}
            {" "}عند تفعيله يصل المشترك تنبيه قبل الخصم بـ{d.settings.noticeDays} أيام، ويُعاد الخصم المتعثّر حتى {d.settings.maxAttempts} مرات كل {d.settings.retryHours} ساعة. تُضبط من «الإعدادات».
          </Notice>
          <Tiles items={[
            { key: "c", label: "وافقوا على التجديد", value: d.counts.active_consents, icon: BadgeCheck, tone: "green" },
            { key: "u", label: "نتائج تنتظر مراجعتك", value: d.counts.unknown_cycles, icon: HelpCircle, tone: "amber" },
          ]} />
        </>
      )}
      <div className="mb-3" style={{ maxWidth: 260 }}>
        <Select value={status} onChange={(e) => { setStatus(e.target.value); setPage(1); }}>
          <option value="">كل الحالات</option>
          {Object.entries(RENEWAL_STATUS).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}
        </Select>
      </div>
      <ErrorBar error={state.error} />
      {state.loading ? <div className="py-8 flex justify-center"><Spinner /></div>
        : !d?.cycles.length ? <Empty icon={RefreshCw}>لم يُجدَّد أي اشتراك تلقائياً بعد.</Empty>
        : (
          <>
            <Table head={["العميل", "الباقة", "المبلغ", "نهاية الفترة", "الحالة", "المحاولات", "الفاتورة", "ملاحظة"]}>
              {d.cycles.map((c) => (
                <tr key={c.cycle_key}>
                  <Td>{c.user_deleted ? <span style={{ color: C.textFaint }}>حساب محذوف</span> : <UserLink id={c.user_id} name={c.user_name} />}</Td>
                  <Td>{c.plan_key}</Td>
                  <Td>{Number(c.amount_sar).toFixed(2)}</Td>
                  <Td dir="ltr">{fmtDate(c.period_end)}</Td>
                  <Td><Badge color={RENEWAL_STATUS[c.status]?.color}>{RENEWAL_STATUS[c.status]?.label || c.status}</Badge></Td>
                  <Td>{c.attempts}</Td>
                  <Td dir="ltr">{c.invoice_number || "—"}</Td>
                  <Td className="text-[11px]" dir="ltr">{c.last_error || ""}</Td>
                </tr>
              ))}
            </Table>
            <Pager page={d.page} totalPages={d.totalPages} total={d.total} onPage={setPage} />
          </>
        )}
    </Screen>
  );
}

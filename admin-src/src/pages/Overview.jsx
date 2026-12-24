import React, { useState } from "react";
import { Users, CreditCard, Mail, LifeBuoy, AlertTriangle, Activity, Flag, ChevronLeft, CheckCircle2, RefreshCw } from "lucide-react";
import { api } from "../api.js";
import { C, can, canAny, sectionTone } from "../theme.js";
import { Link } from "../router.js";
import { LiveVisitors } from "./Visitors.jsx";
import { Card, Spinner, ErrorBar, Empty, useAsync } from "../ui.jsx";

/* ============================================================
   نظرة عامة.

   الأرقام هنا محسوبة في الخادم، لا مجموعة في المتصفح. وإشارات
   الأزمة تُعرض **مجمّعة حسب المصدر فقط** — بلا هوية ولا نص. عدّ
   الحوادث معلومة تشغيلية، ومَن مرّ بها ليست معلومة إدارية.

   KANAF-ORD-0035/7 — إعادة التصميم: الرسوم SVG مكتوبة باليد هنا (لا
   مكتبة رسوم)، وكل شريط يرسم رقماً يصل من GET /admin/overview كما هو.
   لا مقياس جديد ولا نسبة مشتقّة: «اشتراكات فعّالة» و«إجمالي المستخدمين»
   لا يُرسمان جزءاً من كلّ، لأن الأول يُعدّ على أحدث اشتراك لكل مستخدم
   (بمن فيهم المحذوفون) والثاني يستثني المحذوفين — مجتمعان مختلفان.

   KANAF-ORD-0052 — واجهة بمؤشرات: ترحيب وما ينتظر المالك، أربع بطاقات،
   حركة 30 يوماً (مقياس واحد في كل مرة، لا محوران)، واستخدام سند من حدّه.
   كل رقم من GET /admin/overview؛ والرسوم SVG هنا بلا مكتبة. الزمن في الأعمدة
   من اليسار (الأقدم) إلى اليمين (اليوم)، ومكتوب عند الطرفين.
   ============================================================ */

const SOURCE_LABEL = {
  /* المصادر التي يخزّنها /api/crisis-signal فعلاً (CRISIS_SOURCES في index.js) — كانت تظهر
     بمفاتيحها الإنجليزية لأن القائمة هنا بأسماء أخرى (KANAF-ORD-0002). الأسماء القديمة باقية لأي صف قديم. */
  phq9_item9: "مقياس PHQ-9 (البند 9)",
  chat_keyword: "عبارة في سند",
  journal_keyword: "عبارة في اليوميات",
  manual_button: "زر «أحتاج مساعدة عاجلة»",
  screening_band: "نتيجة مقياس",
  chat: "محادثة",
  screening: "مقياس",
  daily_log: "تدوين يومي",
  manual: "زر الأزمة",
  notebook: "دفتر",
  cbt: "أداة تنفس بحرية",
};

const num = (n) => Number(n || 0).toLocaleString("en-US");
const sar = (n) => `${Number(n || 0).toLocaleString("en-US", { maximumFractionDigits: 2 })} ر.س`;

/* tone = لون القسم (sectionTone) — يتكرر في القائمة وفي بطاقة الرقم.
   color = لون معنى (تحذير/أزمة) حين تحمل البطاقة إشارة لا تموضعاً. */
function Stat({ icon: Icon, label, value, hint, color = "teal", tone, to, spark }) {
  const fg = tone ? tone.fg : (C[color] || C.textMuted);
  const soft = tone ? tone.soft : (C[`${color}Soft`] || C.surfaceAlt);
  const body = (
    <Card className="ov-tile h-full flex flex-col">
      <div className="ov-tile-head flex items-center gap-2.5">
        <span className="rounded-xl p-2.5 shrink-0" style={{ background: soft }}>
          <Icon size={18} strokeWidth={1.75} color={fg} />
        </span>
        <p className="text-xs font-bold flex-1 min-w-0" style={{ color: C.textMuted }}>{label}</p>
        {to && <ChevronLeft size={15} color={C.textFaint} aria-hidden="true" />}
      </div>
      <div className="flex items-end justify-between gap-3 mt-3">
        <p className="text-[32px] leading-none font-bold tabular-nums" style={{ color: C.text }}>{value}</p>
        {spark}
      </div>
      {hint && <p className="text-[11px] mt-2.5 leading-5" style={{ color: C.textFaint }}>{hint}</p>}
    </Card>
  );
  return to ? <Link to={to} className="block h-full ov-link">{body}</Link> : body;
}

/* خطّ صغير بلا محاور: الشكل وحده، والرقم بجانبه. */
function Spark({ values, color }) {
  const max = Math.max(...values), min = Math.min(...values), span = max - min || 1;
  const W = 92, H = 34, P = 4;
  const pts = values.map((v, i) => [P + (i / (values.length - 1)) * (W - 2 * P), max === min ? H / 2 : H - P - ((v - min) / span) * (H - 2 * P)]);
  const line = pts.map(([x, y], i) => `${i ? "L" : "M"}${x.toFixed(1)} ${y.toFixed(1)}`).join("");
  const [ex, ey] = pts[pts.length - 1];
  return (
    <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} aria-hidden="true" className="shrink-0 hidden sm:block">
      <path d={`${line}L${ex} ${H}L${P} ${H}Z`} fill={color} opacity="0.1" />
      <path d={line} fill="none" stroke={color} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx={ex} cy={ey} r="4" fill={color} stroke={C.surface} strokeWidth="2" />
    </svg>
  );
}

/* ------------------------------------------------------------
   شريط أفقي واحد — SVG باليد.
   يبدأ من اليمين (بداية السطر في صفحة dir=rtl) فيُقرأ مع النص.
   المسار رمادي خافت بعرض كامل، والقيمة فوقه بنهاية مستديرة 4px.
   الرقم بجانبه بلون النص لا بلون الشريط (التباين لا يتعلّق بالشريط)،
   و<title> يعطي الرقم نفسه عند المرور بالمؤشر ولقارئ الشاشة.
   ------------------------------------------------------------ */
function HBar({ label, value, max, display, color, marker }) {
  const pct = max > 0 ? Math.max(0, Math.min(100, (value / max) * 100)) : 0;
  /* قيمة موجبة صغيرة جداً تبقى مرئية (2%) — لا تختفي فتُقرأ صفراً. */
  const shown = value > 0 ? Math.max(pct, 2) : 0;
  return (
    <div className="grid items-center gap-x-3 py-1.5" style={{ gridTemplateColumns: "minmax(88px,34%) 1fr auto" }}>
      {/* الاسم يلتفّ على سطرين في الجوال بدل أن يُقصّ — اسم المصدر هو المعنى. */}
      <span className="text-xs leading-5 flex items-center gap-1.5 min-w-0" style={{ color: C.textMuted }}>
        {marker}
        <span className="min-w-0 break-words">{label}</span>
      </span>
      <svg width="100%" height="12" role="img" aria-label={`${label}: ${display}`} style={{ display: "block", overflow: "visible" }}>
        <title>{`${label}: ${display}`}</title>
        <rect x="0" y="0" width="100%" height="12" rx="4" fill={C.surfaceAlt} />
        {shown > 0 && <rect x={`${100 - shown}%`} y="0" width={`${shown}%`} height="12" rx="4" fill={color} />}
      </svg>
      <span className="text-xs font-bold tabular-nums text-left" style={{ color: C.text, minWidth: 64 }}>{display}</span>
    </div>
  );
}

function RevenueCard({ rev, timezone }) {
  const gross = Number(rev.grossRevenue || 0);
  const refunds = Number(rev.refunds || 0);
  const net = Number(rev.netRevenue || 0);
  const failed = Number(rev.failedPayments || 0);
  const empty = gross === 0 && refunds === 0;
  /* مقياس واحد للأشرطة الثلاثة (كلها ر.س): الأطول هو الإجمالي. */
  const max = Math.max(gross, refunds, Math.abs(net));
  return (
    <Card>
      <h3 className="text-sm font-bold" style={{ color: C.text }}>الإيراد — آخر 30 يوماً</h3>
      <p className="text-[11px] mb-3" style={{ color: C.textFaint }}>
        بتوقيت {timezone || "Asia/Riyadh"} — لا بتوقيت الخادم.
      </p>
      {empty ? (
        <Empty>لا مدفوعات محصّلة في آخر 30 يوماً.</Empty>
      ) : (
        <>
          <div className="mb-3">
            <p className="text-[11px]" style={{ color: C.textMuted }}>الصافي</p>
            <p className="text-2xl font-bold tabular-nums" style={{ color: C.text }}>{sar(net)}</p>
          </div>
          <HBar label="الإجمالي" value={gross} max={max} display={sar(gross)} color={C.teal} />
          <HBar label="المستردّ" value={refunds} max={max} display={refunds > 0 ? `− ${sar(refunds)}` : sar(0)} color={C.amber} />
          <HBar label="الصافي" value={Math.max(net, 0)} max={max} display={sar(net)} color={C.green} />
        </>
      )}
      {/* عدد لا مبلغ — وحدة أخرى، فلا يُرسم على مقياس الريال. */}
      <div className="flex items-center justify-between pt-2 mt-2 text-xs" style={{ borderTop: `1px solid ${C.line}` }}>
        <span className="flex items-center gap-1.5" style={{ color: C.textMuted }}>
          {failed > 0 && <AlertTriangle size={13} color={C.crisis} aria-hidden="true" />}
          مدفوعات فاشلة
        </span>
        <span className="font-bold tabular-nums" style={{ color: failed > 0 ? C.crisis : C.textFaint }}>{num(failed)}</span>
      </div>
    </Card>
  );
}

function CrisisCard({ crisis, total }) {
  /* الأكثر أولاً؛ والمقياس من أكبر مصدر لا من المجموع، فتُقارن المصادر ببعضها. */
  const rows = [...crisis].map((r) => ({ key: r.trigger_source, n: Number(r.n || 0) })).sort((a, b) => b.n - a.n);
  const max = rows.reduce((m, r) => Math.max(m, r.n), 0);
  return (
    <Card>
      <h3 className="text-sm font-bold mb-1" style={{ color: C.text }}>إشارات الأزمة حسب المصدر</h3>
      <p className="text-[11px] mb-3 leading-6" style={{ color: C.textFaint }}>
        عدد فقط. لا هوية ولا نص، ولا مسار في اللوحة يصل إلى التفاصيل.
      </p>
      {rows.length === 0 ? <Empty>لا إشارات في آخر 30 يوماً.</Empty> : (
        <>
          <div className="mb-3">
            <p className="text-[11px]" style={{ color: C.textMuted }}>المجموع — آخر 30 يوماً</p>
            <p className="text-2xl font-bold tabular-nums" style={{ color: C.text }}>{num(total)}</p>
          </div>
          {rows.map((r) => (
            <HBar key={r.key} label={SOURCE_LABEL[r.key] || r.key} value={r.n} max={max} display={num(r.n)} color={C.crisisSignal} />
          ))}
        </>
      )}
    </Card>
  );
}

/* ------------------------------------------------------------
   ما ينتظرك: روابط لما يحتاج فعلاً، لا أرقام للزينة. لا شيء ← يُقال صراحة.
   ------------------------------------------------------------ */
function Hero({ me, d, failed, onRefresh, busy }) {
  const tz = d.range?.timezone || "Asia/Riyadh";
  const now = new Date();
  const hour = Number(new Intl.DateTimeFormat("en-GB", { hour: "2-digit", hourCycle: "h23", timeZone: tz }).format(now));
  const greet = hour >= 4 && hour < 12 ? "صباح الخير" : "مساء الخير";
  const date = new Intl.DateTimeFormat("ar-SA-u-ca-gregory-nu-latn", { weekday: "long", day: "numeric", month: "long", timeZone: tz }).format(now);
  const todo = [
    d.unreadMessages > 0 && can(me, "messages:view") && { to: "/messages", icon: Mail, n: d.unreadMessages, label: "رسائل غير مقروءة" },
    d.openSanadReports > 0 && { to: "/sanad-reports", icon: Flag, n: d.openSanadReports, label: "بلاغات سند لم تُراجَع" },
    failed > 0 && canAny(me, ["payments:view", "billing:view", "invoices:view"]) && { to: "/billing", icon: AlertTriangle, n: failed, label: "مدفوعات فاشلة (30 يوماً)" },
  ].filter(Boolean);
  return (
    <section className="ov-hero rounded-3xl p-5 lg:p-7 mb-4">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-xs" style={{ color: "#EADFF5" }}>{date}</p>
          <h2 className="text-2xl font-bold mt-1 leading-snug">{greet}، {me?.name}</h2>
          <p className="text-xs mt-1.5 leading-6" style={{ color: "#EADFF5" }}>الأرقام محسوبة لحظة فتح الصفحة.</p>
        </div>
        <button type="button" onClick={onRefresh} disabled={busy} className="ov-chip shrink-0" aria-label="تحديث الأرقام">
          <RefreshCw size={14} className={busy ? "animate-spin" : ""} /> <span className="hidden sm:inline">تحديث</span>
        </button>
      </div>
      <div className="flex flex-wrap gap-2 mt-5" data-testid="ov-todo">
        {todo.map((t) => (
          <Link key={t.to} to={t.to} className="ov-chip"><t.icon size={14} /> <b className="text-sm">{num(t.n)}</b> {t.label} <ChevronLeft size={13} /></Link>
        ))}
        {todo.length === 0 && <span className="inline-flex items-center gap-1.5 text-xs font-bold"><CheckCircle2 size={15} /> لا شيء ينتظرك الآن</span>}
      </div>
    </section>
  );
}

/* أعلى المحور رقم نظيف (1/2/5×10ⁿ) لا القيمة العظمى نفسها، وعدده زوجي أو واحد فيكون المنتصف صحيحاً. */
function niceMax(v) {
  if (v <= 1) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 4, 6, 8, 10]) if (v <= m * p) return m * p;
  return 10 * p;
}
const shortDay = (iso) => { const [, m, dd] = iso.split("-"); return `${Number(dd)}/${Number(m)}`; };

function TrendCard({ daily, revenue }) {
  const METRICS = [
    { key: "signups", label: "مسجلون جدد", values: daily.map((x) => x.signups), fmt: num },
    { key: "sanad", label: "طلبات سند", values: daily.map((x) => x.sanad), fmt: num, note: "بدأ عدّ طلبات سند في 22/12/2026؛ ما قبله صفر لأنه لم يكن يُعدّ." },
    ...(revenue ? [{ key: "revenue", label: "صافي الإيراد", values: revenue, fmt: sar }] : []),
  ];
  const [key, setKey] = useState("signups");
  const [hover, setHover] = useState(null);
  const m = METRICS.find((x) => x.key === key) || METRICS[0];
  const total = m.values.reduce((a, b) => a + b, 0);
  const max = niceMax(Math.max(...m.values));
  const at = hover === null ? null : { day: daily[hover].day, v: m.values[hover] };
  const move = (e) => {
    const r = e.currentTarget.getBoundingClientRect();
    setHover(Math.max(0, Math.min(daily.length - 1, Math.floor(((e.clientX - r.left) / r.width) * daily.length))));
  };
  const keyNav = (e) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    setHover((h) => Math.max(0, Math.min(daily.length - 1, (h === null ? daily.length - 1 : h + (e.key === "ArrowRight" ? 1 : -1)))));
  };
  return (
    <Card className="ov-span2">
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div>
          <h3 className="text-sm font-bold" style={{ color: C.text }}>الحركة اليومية — آخر 30 يوماً</h3>
          <p className="mt-1.5" aria-live="polite">
            <span className="text-2xl font-bold tabular-nums" style={{ color: C.text }}>{m.fmt(at ? at.v : total)}</span>
            <span className="text-xs ms-2" style={{ color: C.textMuted }}>{at ? `${m.label} · يوم ${shortDay(at.day)}` : `${m.label} · المجموع`}</span>
          </p>
        </div>
        <div className="ov-seg" role="group" aria-label="المقياس المعروض">
          {METRICS.map((x) => (
            <button key={x.key} type="button" aria-pressed={x.key === m.key} onClick={() => { setKey(x.key); setHover(null); }}>{x.label}</button>
          ))}
        </div>
      </div>

      <div className="flex gap-2 mt-4" dir="ltr">
        <div className="flex flex-col justify-between text-[10px] text-right shrink-0" style={{ height: 180, color: C.textFaint, minWidth: 22, margin: "-7px 0" }} aria-hidden="true">
          <span>{num(max)}</span>{max > 1 && <span>{num(max / 2)}</span>}<span>0</span>
        </div>
        <div className="relative flex-1 min-w-0 outline-none ov-plot" style={{ height: 166 }} tabIndex={0} data-testid="ov-trend"
          role="group" aria-label={`${m.label} لكل يوم — المجموع ${m.fmt(total)}. السهمان للتنقل بين الأيام.`}
          onPointerMove={move} onPointerDown={move} onPointerLeave={() => setHover(null)} onKeyDown={keyNav} onBlur={() => setHover(null)}>
          {[0, 50, 100].map((g) => <i key={g} aria-hidden="true" className="absolute inset-x-0" style={{ top: `${g}%`, height: 1, background: g === 100 ? C.line : C.lineSoft }} />)}
          <div className="absolute inset-0 flex items-end">
            {m.values.map((v, i) => (
              <span key={daily[i].day} className="flex-1 h-full flex items-end justify-center" style={{ background: hover === i ? C.tealSoft : "transparent", padding: "0 1px" }}>
                <i data-v={v} style={{ display: "block", width: "100%", maxWidth: 18, height: v > 0 ? `${Math.max((v / max) * 100, 2)}%` : 0, background: C.teal, borderRadius: "4px 4px 0 0", opacity: hover === null || hover === i ? 1 : 0.45 }} />
              </span>
            ))}
          </div>
          {total === 0 && <p className="absolute inset-0 flex items-center justify-center text-xs" dir="rtl" style={{ color: C.textFaint }}>لا شيء في آخر 30 يوماً.</p>}
        </div>
      </div>
      <div className="flex justify-between text-[10px] mt-1.5" dir="ltr" style={{ color: C.textFaint, paddingLeft: 30 }}>
        <span>{shortDay(daily[0].day)}</span><span>{shortDay(daily[14].day)}</span><span dir="rtl">اليوم</span>
      </div>
      {m.note && <p className="text-[11px] mt-2 leading-5" style={{ color: C.textFaint }}>{m.note}</p>}
      <details className="mt-2 text-[11px]" style={{ color: C.textMuted }}>
        <summary className="cursor-pointer font-bold w-fit">عرض الأرقام كجدول</summary>
        <div className="mt-2 grid gap-x-5 gap-y-1" style={{ gridTemplateColumns: "repeat(auto-fill,minmax(110px,1fr))" }}>
          {daily.map((x, i) => <span key={x.day} className="flex justify-between"><span>{shortDay(x.day)}</span><b style={{ color: C.text }}>{m.fmt(m.values[i])}</b></span>)}
        </div>
      </details>
    </Card>
  );
}

/* مقياس دائري: نصيب اليوم من الحدّ العام. لون الحالة عند 80% و100% ومعه نصّ — لا اللون وحده. */
function SanadCard({ s, canEdit }) {
  const share = s.cap > 0 ? s.calls / s.cap : 1;
  const pct = Math.min(share, 1);
  const state = s.cap === 0 ? { c: C.crisisSignal, t: "سند موقوف — الحد صفر" }
    : share >= 1 ? { c: C.crisisSignal, t: "بلغ الحد — سند متوقف إلى منتصف الليل" }
    : share >= 0.8 ? { c: "#D9A441", t: "اقترب من الحد" } : { c: C.teal, t: "ضمن الحد" };
  const R = 62, L = 2 * Math.PI * R;
  const label = share > 0 && share < 0.01 ? "أقل من 1%" : `${Math.floor(share * 100)}%`;
  return (
    <Card className="flex flex-col">
      <h3 className="text-sm font-bold" style={{ color: C.text }}>استخدام سند اليوم</h3>
      <div className="flex-1 flex flex-col items-center justify-center py-4">
        <div className="relative" style={{ width: 156, height: 156 }} role="group" aria-label={`${num(s.calls)} من ${num(s.cap)} طلب`}>
          <svg width="156" height="156" viewBox="0 0 156 156" aria-hidden="true">
            <circle cx="78" cy="78" r={R} fill="none" stroke={C.tealSoft} strokeWidth="13" />
            {pct > 0 && <circle cx="78" cy="78" r={R} fill="none" stroke={state.c} strokeWidth="13" strokeLinecap="round"
              strokeDasharray={`${Math.max(pct * L, 1)} ${L}`} transform="rotate(-90 78 78)" />}
          </svg>
          <div className="absolute inset-0 flex flex-col items-center justify-center">
            <span className="text-[30px] leading-none font-bold tabular-nums" style={{ color: C.text }}>{num(s.calls)}</span>
            <span className="text-[11px] mt-1.5" style={{ color: C.textMuted }}>من {num(s.cap)}</span>
          </div>
        </div>
        <p className="flex items-center gap-1.5 text-xs font-bold mt-3" style={{ color: C.text }}>
          <i aria-hidden="true" style={{ width: 8, height: 8, borderRadius: 8, background: state.c }} /> {state.t}{s.cap > 0 && share < 1 ? ` · ${label}` : ""}
        </p>
      </div>
      {canEdit && <Link to="/settings/app/assistant_global_daily_cap" className="ov-action">تعديل الحد اليومي <ChevronLeft size={13} /></Link>}
    </Card>
  );
}

function PlansCard({ rows, started }) {
  const max = rows.reduce((a, r) => Math.max(a, r.n), 0);
  return (
    <Card>
      <h3 className="text-sm font-bold mb-1" style={{ color: C.text }}>المشتركون حسب الباقة</h3>
      <p className="text-[11px] mb-3" style={{ color: C.textFaint }}>الاشتراكات الفعّالة الآن.</p>
      {rows.length === 0 ? <Empty>لا اشتراكات فعّالة الآن.</Empty>
        : rows.map((r) => <HBar key={r.plan_key} label={r.name} value={r.n} max={max} display={num(r.n)} color={C.teal} />)}
      <div className="flex items-center justify-between pt-2 mt-2 text-xs" style={{ borderTop: `1px solid ${C.line}`, color: C.textMuted }}>
        اشتراكات بدأت خلال 30 يوماً <span className="font-bold tabular-nums" style={{ color: C.text }}>{num(started)}</span>
      </div>
    </Card>
  );
}

export default function Overview({ me }) {
  const state = useAsync(() => api.overview(), []);
  const d = state.data;

  // التحديث يُبقي الأرقام السابقة على الشاشة حتى تصل الجديدة.
  if (state.loading && !d) return <div className="py-16 flex justify-center"><Spinner /></div>;
  if (state.error) return <ErrorBar error={state.error} />;

  /* ⚠️ الكتلة المالية قد لا تصل أصلاً.

     الخادم **لا يشغّل استعلامها** لمن لا يملك overview:view_revenue —
     لا يخفيها في الواجهة. فغيابها هنا ليس نقصاً في الرد بل هو
     الرد الصحيح، والشاشة تتعامل معه كذلك بدل أن ترسم أصفاراً
     تُقرأ «لا إيراد» بدل «لا صلاحية». */
  const rev = d?.last30Days;
  const showRevenue = !!rev && can(me, "overview:view_revenue");
  const crisis = d?.crisisEventsLast30Days || [];
  const crisisTotal = crisis.reduce((s, r) => s + Number(r.n || 0), 0);

  const daily = d?.daily || [];
  const joined = daily.reduce((a, x) => a + x.signups, 0);
  /* منحنى الإجمالي: من سجّل قبل الفترة ثم من انضمّ يوماً بيوم (الحسابات القائمة وحدها). */
  let run = Number(d?.totalUsers || 0) - joined;
  const cumulative = daily.map((x) => (run += x.signups));

  return (
    <div className="mx-auto" style={{ maxWidth: 1400 }}>
      <LiveVisitors />
      <Hero me={me} d={d} failed={showRevenue ? Number(rev.failedPayments || 0) : 0} onRefresh={state.reload} busy={state.loading} />

      <div className="ov-tiles mb-4">
        <Stat icon={Users} label="إجمالي المستخدمين" value={num(d?.totalUsers)} tone={sectionTone("users")}
          hint={`${num(joined)} انضمّوا خلال 30 يوماً`} to={can(me, "users:view") ? "/users" : undefined}
          spark={cumulative.length > 1 && <Spark values={cumulative} color={sectionTone("users").fg} />} />
        <Stat icon={CreditCard} label="اشتراكات فعّالة" value={num(d?.activeSubscriptions)}
          hint="حسب أحدث اشتراك لكل مستخدم" tone={sectionTone("plans")} to={can(me, "subscriptions:view") ? "/subscribers" : undefined} />
        <Stat icon={Activity} label="نشطون هذا الأسبوع" value={num(d?.activeUsersLast7Days)}
          hint="فتحوا التطبيق بحساباتهم خلال 7 أيام" tone={sectionTone("messages")} />
        <Stat icon={LifeBuoy} label="إشارات أزمة (30 يوماً)" value={num(crisisTotal)}
          hint="مجمّعة بلا هوية" color="crisisSignal" />
      </div>

      <div className="ov-grid mb-4">
        {daily.length > 0 && <TrendCard daily={daily} revenue={showRevenue ? d.dailyNetRevenue : null} />}
        {d?.sanadToday && <SanadCard s={d.sanadToday} canEdit={can(me, "app_settings:edit")} />}
      </div>

      <div className="grid gap-4" style={{ gridTemplateColumns: "repeat(auto-fit,minmax(min(100%,285px),1fr))" }}>
        {showRevenue && <RevenueCard rev={rev} timezone={d?.range?.timezone} />}
        <PlansCard rows={d?.activeByPlan || []} started={d?.newSubscriptionsLast30Days} />
        <CrisisCard crisis={crisis} total={crisisTotal} />
      </div>
    </div>
  );
}

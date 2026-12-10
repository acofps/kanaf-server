import React from "react";
import { Users, CreditCard, Mail, LifeBuoy, AlertTriangle } from "lucide-react";
import { api } from "../api.js";
import { C, can, sectionTone } from "../theme.js";
import { Card, PageTitle, Spinner, ErrorBar, Empty, useAsync } from "../ui.jsx";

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

/* tone = لون القسم (sectionTone) — يتكرر في القائمة وفي بطاقة الرقم.
   color = لون معنى (تحذير/أزمة) حين تحمل البطاقة إشارة لا تموضعاً. */
function Stat({ icon: Icon, label, value, hint, color = "teal", tone }) {
  const fg = tone ? tone.fg : (C[color] || C.textMuted);
  const soft = tone ? tone.soft : (C[`${color}Soft`] || C.surfaceAlt);
  return (
    <Card>
      <div className="flex items-start gap-3">
        <div className="rounded-xl p-2.5 shrink-0" style={{ background: soft }}>
          <Icon size={18} strokeWidth={1.75} color={fg} />
        </div>
        <div className="min-w-0">
          <p className="text-[11px]" style={{ color: C.textMuted }}>{label}</p>
          <p className="text-2xl font-bold mt-0.5 tabular-nums" style={{ color: C.text }}>{value}</p>
          {hint && <p className="text-[10px] mt-1 leading-5" style={{ color: C.textFaint }}>{hint}</p>}
        </div>
      </div>
    </Card>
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

const sar = (n) => `${Number(n || 0).toLocaleString("en-US", { maximumFractionDigits: 2 })} ر.س`;
const num = (n) => Number(n || 0).toLocaleString("en-US");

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

export default function Overview({ me }) {
  const state = useAsync(() => api.overview(), []);
  const d = state.data;

  if (state.loading) return <div className="py-16 flex justify-center"><Spinner /></div>;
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

  return (
    <div>
      <PageTitle title="نظرة عامة" subtitle="الأرقام محسوبة لحظة فتح الصفحة." />

      <div className="grid gap-3 mb-4" style={{ gridTemplateColumns: "repeat(auto-fit,minmax(200px,1fr))" }}>
        <Stat icon={Users} label="إجمالي المستخدمين" value={num(d?.totalUsers)} tone={sectionTone("users")} />
        <Stat icon={CreditCard} label="اشتراكات فعّالة" value={num(d?.activeSubscriptions)}
          hint="حسب أحدث اشتراك لكل مستخدم" tone={sectionTone("plans")} />
        <Stat icon={Mail} label="رسائل غير مقروءة" value={num(d?.unreadMessages)}
          color="amber" tone={(d?.unreadMessages ?? 0) > 0 ? undefined : sectionTone("messages")} />
        <Stat icon={LifeBuoy} label="إشارات أزمة (30 يوماً)" value={num(crisisTotal)}
          hint="مجمّعة بلا هوية" color="crisisSignal" />
      </div>

      <div className="grid gap-3" style={{ gridTemplateColumns: "repeat(auto-fit,minmax(min(100%,340px),1fr))" }}>
        {showRevenue && <RevenueCard rev={rev} timezone={d?.range?.timezone} />}
        <CrisisCard crisis={crisis} total={crisisTotal} />
      </div>
    </div>
  );
}

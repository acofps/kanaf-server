import React, { useState } from "react";
import { Flag, ShieldCheck, Layers, Check, Clock, Sparkles, Lock } from "lucide-react";
import { api } from "../api.js";
import { C, fmtAgo, fmtDateTime } from "../theme.js";
import { PageTitle, Button, Spinner, Empty, ErrorBar, Pager, Tiles, useAsync } from "../ui.jsx";
import { useQueryState } from "../router.js";

/* ============================================================
   بلاغات سند — KANAF-ORD-0042 §2 (AP-3)، وتصميمها KANAF-ORD-0053

   كل بلاغ: جواب سند الذي ضغط المستخدم تحته «الإجابة غير مناسبة أو غير آمنة»، ووقته، وحالته.
   المحفوظ هو الجواب وحده — لا رسالة المستخدم ولا هويته تُعرض هنا. فتح القائمة يُسجَّل في سجل
   الوصول، و«تمت المراجعة» في سجل الإجراءات.
   ============================================================ */
export default function SanadReports({ toast }) {
  const [status, setStatus] = useQueryState("status", "open");
  const [page, setPage] = useQueryState("page", 1);
  const [busy, setBusy] = useState(null);
  const state = useAsync(() => api.listSanadReports({ status, page }), [status, page]);
  const rows = state.data?.reports || [];
  const c = state.data?.counts || {};
  const pick = (s) => { setStatus(s); setPage(1); };
  const markReviewed = async (r) => {
    setBusy(r.id);
    try {
      await api.reviewSanadReport(r.id);
      toast("تمت مراجعة البلاغ.");
      state.reload();
      window.dispatchEvent(new Event("tanfs-admin-sanad-reports-changed"));
    } catch (e) { toast(e.arabic || "تعذّر الحفظ."); }
    finally { setBusy(null); }
  };
  return (
    <div>
      <PageTitle title="بلاغات سند" subtitle="إجابات من سند أبلغ عنها مستخدمون بأنها غير مناسبة أو غير آمنة." />
      <Tiles label="تصفية البلاغات" items={[
        { key: "open", label: "تنتظر المراجعة", value: c.open, icon: Flag, tone: "crisis", active: status === "open", onClick: () => pick("open") },
        { key: "reviewed", label: "تمت مراجعتها", value: c.reviewed, icon: ShieldCheck, tone: "green", active: status === "reviewed", onClick: () => pick("reviewed") },
        { key: "all", label: "كل البلاغات", value: c.all, icon: Layers, tone: "users", active: status === "all", onClick: () => pick("all") },
      ]} />
      <p className="flex items-center gap-2 text-[12px] leading-6 mb-4" style={{ color: C.textMuted }}>
        <Lock size={14} className="shrink-0" /> تُحفظ إجابة سند وحدها، ولا تُحفظ رسالة المستخدم ولا تظهر هويته.
      </p>
      <ErrorBar error={state.error} />
      {state.loading && !state.data ? <div className="py-8 flex justify-center"><Spinner /></div>
        : rows.length === 0 ? <div className="panel"><Empty icon={ShieldCheck}>{status === "open" ? "لا بلاغات تنتظرك. راجعت كل ما وصل." : "لا بلاغات هنا."}</Empty></div>
        : (
          <>
            <div className="grid gap-3" data-testid="sanad-reports">
              {rows.map((r) => (
                <article key={r.id} data-testid="sanad-report" data-bar className="row-card" style={{ "--bar": r.reviewed_at ? C.green : C.crisisSignal }}>
                  <div className="flex items-center gap-2 flex-wrap text-[12px] mb-3" style={{ color: C.textMuted }}>
                    <span className="inline-flex items-center gap-1.5 font-bold" style={{ color: r.reviewed_at ? C.green : C.crisis }}>
                      {r.reviewed_at ? <ShieldCheck size={16} /> : <Flag size={16} />} {r.reviewed_at ? "تمت المراجعة" : "ينتظر المراجعة"}
                    </span>
                    <span className="mr-auto inline-flex items-center gap-1.5"><Clock size={14} /> {fmtDateTime(r.created_at)}{!r.reviewed_at && ` · ${fmtAgo(r.created_at)}`}</span>
                  </div>
                  <div className="flex items-start gap-3">
                    <span aria-hidden="true" className="inline-flex items-center justify-center shrink-0" style={{ width: 36, height: 36, borderRadius: 12, background: C.tealSoft }}><Sparkles size={18} color={C.teal} /></span>
                    <div className="min-w-0 flex-1" style={{ maxWidth: 760 }}>
                      <p className="text-[12px] font-bold mb-1.5" style={{ color: C.textMuted }}>إجابة سند</p>
                      <p className="bubble bubble-in">{r.reply_text}</p>
                    </div>
                  </div>
                  <div className="mt-4 flex items-center justify-end gap-2 flex-wrap">
                    {r.reviewed_at
                      ? <span className="text-[12px]" style={{ color: C.textMuted }}>راجعه {r.reviewed_by_name || "الإدارة"} · {fmtDateTime(r.reviewed_at)}</span>
                      : <Button variant="good" busy={busy === r.id} onClick={() => markReviewed(r)}><Check size={16} /> تمت المراجعة</Button>}
                  </div>
                </article>
              ))}
            </div>
            <Pager page={state.data.page} totalPages={state.data.totalPages} total={state.data.total} onPage={setPage} />
          </>
        )}
    </div>
  );
}

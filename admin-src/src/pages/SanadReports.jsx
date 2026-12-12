import React, { useState } from "react";
import { api } from "../api.js";
import { C, fmtDateTime } from "../theme.js";
import { Card, PageTitle, Button, Badge, Spinner, Empty, ErrorBar, Pager, useAsync } from "../ui.jsx";
import { useQueryState } from "../router.js";

/* ============================================================
   بلاغات سند — KANAF-ORD-0042 §2 (AP-3)

   كل بلاغ: جواب سند الذي ضغط المستخدم تحته «الإجابة غير مناسبة أو غير آمنة»،
   ووقته، وحالته. المحفوظ هو الجواب وحده — لا رسالة المستخدم ولا هويته تُعرض هنا.
   فتح القائمة يُسجَّل في سجل الوصول؛ و«رُوجع» يُسجَّل في سجل الإجراءات.
   ============================================================ */
export default function SanadReports({ toast }) {
  const [status, setStatus] = useQueryState("status", "open");
  const [page, setPage] = useQueryState("page", 1);
  const [busy, setBusy] = useState(null);
  const state = useAsync(() => api.listSanadReports({ status, page }), [status, page]);
  const rows = state.data?.reports || [];
  const markReviewed = async (r) => {
    setBusy(r.id);
    try {
      await api.reviewSanadReport(r.id);
      toast("وُسم «رُوجع».");
      state.reload();
      window.dispatchEvent(new Event("tanfs-admin-sanad-reports-changed"));
    } catch (e) { toast(e.arabic || "تعذّر الحفظ."); }
    finally { setBusy(null); }
  };
  return (
    <div>
      <PageTitle title="بلاغات سند"
        subtitle="أجوبة سند التي أبلغ عنها مستخدمون بأنها غير مناسبة أو غير آمنة. يُحفظ الجواب وحده، بلا رسالة المستخدم ولا هويته." />
      <Card>
        <div className="mb-4 flex gap-2">
          <Button size="sm" variant={status === "open" ? "primary" : "ghost"} onClick={() => { setStatus("open"); setPage(1); }}>
            لم تُراجَع{state.data ? ` (${state.data.open})` : ""}
          </Button>
          <Button size="sm" variant={status === "all" ? "primary" : "ghost"} onClick={() => { setStatus("all"); setPage(1); }}>الكل</Button>
        </div>
        <ErrorBar error={state.error} />
        {state.loading ? <div className="py-8 flex justify-center"><Spinner /></div>
          : rows.length === 0 ? <Empty>{status === "open" ? "لا بلاغات تنتظر المراجعة." : "لا بلاغات."}</Empty>
          : (
            <>
              <div className="grid gap-3" data-testid="sanad-reports">
                {rows.map((r) => (
                  <div key={r.id} data-testid="sanad-report" className="rounded-xl p-4" style={{ border: `1px solid ${C.line}`, background: C.surface }}>
                    <div className="flex items-center justify-between gap-2 mb-2">
                      <span className="text-[11px]" dir="ltr" style={{ color: C.textFaint }}>{fmtDateTime(r.created_at)}</span>
                      {r.reviewed_at
                        ? <Badge color="green">رُوجع · <span dir="ltr">{fmtDateTime(r.reviewed_at)}</span></Badge>
                        : <Badge color="crisis">لم يُراجَع</Badge>}
                    </div>
                    <p className="text-sm leading-7 whitespace-pre-wrap" style={{ color: C.text }}>{r.reply_text}</p>
                    {!r.reviewed_at && (
                      <div className="mt-3 flex justify-end">
                        <Button size="sm" variant="ghost" disabled={busy === r.id} onClick={() => markReviewed(r)}>رُوجع</Button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
              <Pager page={state.data.page} totalPages={state.data.totalPages} total={state.data.total} onPage={setPage} />
            </>
          )}
      </Card>
    </div>
  );
}

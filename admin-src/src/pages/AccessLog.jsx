import React, { useEffect, useState } from "react";
import { ScrollText } from "lucide-react";
import { api } from "../api.js";
import { useQueryState } from "../router.js";
import { UserLink } from "./Users.jsx";
import { C, fmtDateTime } from "../theme.js";
import {
  Card, PageTitle, Badge, SearchBox, InitialAvatar, Spinner, Empty, ErrorBar, Table, Td, Pager, useAsync,
} from "../ui.jsx";

/* ============================================================
   سجل الوصول.

   يُكتب **قبل** تنفيذ القراءة لا بعدها — فمحاولة الوصول تظهر هنا
   حتى لو فشل الاستعلام بعدها. وسجل يُكتب بعد النجاح فقط يخفي
   بالضبط الحالة التي بُني ليكشفها.
   ============================================================ */

const ACTION_LABEL = {
  view_sensitive_data: "عرض بيانات متابعة",
  view_sent_messages: "عرض الرسائل المرسلة",
  view_sanad_reports: "عرض بلاغات سند",
  update_site_front: "تعديل واجهة الموقع",
  update_ad_pixels: "تعديل بكسلات الإعلانات",
  payment_hold_recheck: "إعادة فحص دفعة محجوزة",
  payment_hold_dismiss: "إغلاق دفعة محجوزة",
  update_tax_settings: "تعديل البيانات الضريبية",
  update_billing_settings: "تعديل الإعداد المالي",
  update_app_setting: "تعديل إعداد تشغيل",
  payment_refund: "استرداد دفعة",
  payment_reconcile: "مطابقة دفعة",
  webhook_replay: "إعادة تشغيل حدث دفع",
  // الوصول الطارئ أُلغي (ملحق KANAF-ORD-0013 الثاني، القرار 6)؛ التسميتان تبقيان لقراءة صفوف السجل القديمة.
  break_glass_request: "طلب وصول طارئ",
  break_glass_approve: "اعتماد وصول طارئ",
  manual_subscription_cancel: "إلغاء اشتراك يدوي",
  manual_subscription_refund: "استرداد يدوي",
  suspend_account: "إيقاف حساب",
  restore_account: "إعادة تفعيل حساب",
};

const SENSITIVE = new Set(["view_sensitive_data", "view_sent_messages", "view_sanad_reports", "break_glass_request", "break_glass_approve"]);

export default function AccessLog() {
  const [applied, setApplied] = useQueryState("user", "");
  const [term, setTerm] = useState(applied);
  const [page, setPage] = useQueryState("page", 1);
  useEffect(() => { const t = setTimeout(() => { if (term.trim() !== applied) { setApplied(term.trim()); setPage(1); } }, 350); return () => clearTimeout(t); }, [term]); // eslint-disable-line react-hooks/exhaustive-deps
  const state = useAsync(() => api.listAccessLog(applied || undefined, page), [applied, page]);
  const d = state.data;
  const rows = d?.entries || [];

  return (
    <div>
      <PageTitle
        title="سجل الوصول"
        subtitle="من فتح بيانات حساسة ومتى. يُكتب السطر قبل عرض البيانات، ولا يُعدَّل ولا يُحذف."
      />

      <Card>
        <div className="mb-4" style={{ maxWidth: 420 }}><SearchBox value={term} onChange={setTerm} placeholder="ابحث باسم المسؤول أو العضو أو بريده…" /></div>

        <ErrorBar error={state.error} />
        {state.loading ? (
          <div className="py-8 flex justify-center"><Spinner /></div>
        ) : rows.length === 0 ? (
          <Empty icon={ScrollText}>{applied ? "لا سطر يطابق بحثك." : "لم يفتح أحد بيانات حساسة بعد."}</Empty>
        ) : (
          <Table head={["المسؤول", "الإجراء", "المستخدم المستهدف", "التفاصيل", "عنوان الجهاز", "الوقت"]}>
            {rows.map((e) => (
              <tr key={e.id}>
                <Td>
                  <div className="flex items-center gap-2.5"><InitialAvatar id={e.admin_email} name={e.admin_name} size={34} />
                    <div><div className="font-bold">{e.admin_name || "—"}</div><div className="text-[11px]" dir="ltr" style={{ color: C.textFaint, textAlign: "right" }}>{e.admin_email}</div></div></div>
                </Td>
                <Td>
                  <Badge color={SENSITIVE.has(e.action) ? "amber" : "textMuted"}>
                    {ACTION_LABEL[e.action] || e.action}
                  </Badge>
                </Td>
                <Td>{e.target_user_id ? <UserLink id={e.target_user_id} name={e.target_user_name || e.target_user_id.slice(0, 8)} /> : "—"}</Td>
                <Td className="max-w-xs"><span style={{ color: C.textMuted }}>{e.reason || "—"}</span></Td>
                <Td><code className="text-[10px]" style={{ color: C.textFaint }}>{e.ip_address || "—"}</code></Td>
                <Td>{fmtDateTime(e.created_at)}</Td>
              </tr>
            ))}
          </Table>
        )}
        {d && <Pager page={d.page} totalPages={d.totalPages} total={d.total} onPage={setPage} />}
      </Card>
    </div>
  );
}

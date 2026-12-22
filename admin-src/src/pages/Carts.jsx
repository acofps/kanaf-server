import React from "react";
import { Megaphone, ShoppingCart, UsersRound, Wallet, CheckCheck } from "lucide-react";
import { api } from "../api.js";
import { C, fmtDateTime, fmtAgo, can } from "../theme.js";
import { Card, PageTitle, Button, Badge, Spinner, Empty, ErrorBar, Table, Td, Pager, Tiles, useAsync } from "../ui.jsx";
import { Compose } from "./Notifications.jsx";
import { UserLink } from "./Users.jsx";
import { Link, navigate, useQueryState } from "../router.js";

/* ============================================================
   السلات المتروكة — KANAF-ORD-0008 §4

   فاتورة معلّقة لم تُدفع بعد 20 دقيقة من إنشائها. لا «سلة» جديدة،
   ولا تتبّع لفتح صفحة الدفع، ولا وظيفة خلفية: كل شيء يُحسب عند فتح
   الصفحة من الفواتير القائمة.

   الاستهداف بزر واحد يفتح نموذج الحملة نفسه (صفحة الإشعارات) بفئة
   «أصحاب سلات متروكة» — نفس مسار التسليم ونفس احترام منع التسويق.
   ============================================================ */

export default function Carts({ me, toast, route = [] }) {
  /* KANAF-ORD-0013 §3.2: نموذج الحملة صفحة لا نافذة */
  if (route[0] === "campaign") {
    return <Compose open back="/carts" title="حملة لأصحاب السلات" initialAudience="abandoned_carts"
      onClose={() => navigate("/carts")} onDone={(m) => { toast?.(m); navigate("/carts"); }} />;
  }
  return <CartList me={me} />;
}

function CartList({ me }) {
  const [page, setPage] = useQueryState("page", 1);
  const [hideRaw, setHideRaw] = useQueryState("hide", "1");
  const hidePurchased = hideRaw === "1";
  const setHidePurchased = (v) => setHideRaw(v ? "1" : "0");
  const state = useAsync(() => api.listAbandonedCarts({ page, hidePurchased: hidePurchased ? "1" : "" }), [page, hidePurchased]);
  const d = state.data;
  const rows = d?.carts || [];

  return (
    <div>
      <PageTitle title="السلات المتروكة" subtitle={`فاتورة طُلب دفعها ولم تُدفع بعد ${d?.afterMinutes ?? 20} دقيقة. تُحسب عند فتح الصفحة.`}>
        {can(me, "notifications:create") && (
          <Link to="/carts/campaign">
            <Button>
              <Megaphone size={16} /> راسل أصحاب السلات
            </Button>
          </Link>
        )}
      </PageTitle>

      <Tiles items={[
        { key: "open", label: "لم يكملوا الدفع", value: d?.summary.openCustomers, icon: UsersRound, tone: "amber" },
        { key: "value", label: "قيمة ما لم يُدفع (ر.س)", value: d?.summary.openValueSar.toLocaleString("en-US", { maximumFractionDigits: 2 }), icon: Wallet, tone: "carts" },
        !hidePurchased && { key: "later", label: "اشتروا لاحقاً", value: d?.summary.purchasedLater, icon: CheckCheck, tone: "green" },
      ]} />
      <Card>
        <label className="flex items-center gap-2 text-[13px] mb-4"  style={{ color: C.textMuted }}>
          <input type="checkbox" checked={hidePurchased} onChange={(e) => { setHidePurchased(e.target.checked); setPage(1); }} />
          إخفاء من اشترى لاحقاً
        </label>
        <ErrorBar error={state.error} />
        {state.loading ? (
          <div className="py-8 flex justify-center"><Spinner /></div>
        ) : rows.length === 0 ? (
          <Empty icon={ShoppingCart}>لا سلات متروكة الآن. كل من طلب الدفع أكمله.</Empty>
        ) : (
          <>
            <Table head={["العميل", "الباقة", "المبلغ", "أُنشئت", "مضى", "اشترى لاحقاً", "التسويق"]}>
              {rows.map((r) => (
                <tr key={r.invoiceId}>
                  <Td>
                    <div className="font-bold"><UserLink id={r.customer.id} name={r.customer.name} /></div>
                    <div className="text-[11px]" dir="ltr" style={{ color: C.textFaint }}>{r.customer.emailMasked}</div>
                  </Td>
                  <Td>{r.planName || r.planKey}</Td>
                  <Td>{r.amountSar.toLocaleString("en-US", { maximumFractionDigits: 2 })} ر.س</Td>
                  <Td>{fmtDateTime(r.createdAt)}</Td>
                  <Td>{fmtAgo(r.createdAt)}</Td>
                  <Td>{r.purchasedLater ? <Badge color="green">اشترى</Badge> : <Badge color="textMuted">لا</Badge>}</Td>
                  <Td>{r.marketingOptOut ? <Badge color="textMuted">أوقف التسويق</Badge> : "—"}</Td>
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

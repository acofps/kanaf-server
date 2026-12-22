import React, { useEffect, useRef, useState } from "react";
import { Inbox, MailOpen, Mail, Reply, CheckCheck, ArrowRight, Send, UserRound, MailQuestion, AlertTriangle } from "lucide-react";
import { api } from "../api.js";
import { useQueryState, navigate, Link } from "../router.js";
import { C, can, fmtAgo, fmtDateTime } from "../theme.js";
import { PageTitle, Button, Badge, SearchBox, Spinner, Empty, ErrorBar, Pager, Tiles, InitialAvatar, useAsync } from "../ui.jsx";

/* ============================================================
   الرسائل — صندوق وارد (KANAF-ORD-0053)

   نموذج «تواصل معنا» يحفظ الرسالة في الخادم أولاً ثم يحاول تنبيه البريد، فلا تضيع رسالة لتعثّر البريد.
   القائمة في جانب والرسالة المفتوحة في الآخر؛ وعلى الجوال الرسالة بملء الشاشة. فتح الرسالة يجعلها
   «مقروءة»، والردّ يخرج بالبريد من هنا ويُحفظ معها فتصير «أُجيبت».
   ============================================================ */
const STATUS = {
  unread: { label: "غير مقروءة", color: "teal" },
  read: { label: "مقروءة", color: "textMuted" },
  replied: { label: "أُجيبت", color: "green" },
};
const changed = () => window.dispatchEvent(new Event("tanfs-admin-messages-changed"));

export default function Messages({ me, toast, route = [] }) {
  const id = route[0] || null;
  const [status, setStatus] = useQueryState("status", "");
  const [q, setQ] = useQueryState("q", "");
  const [page, setPage] = useQueryState("page", 1);
  const [term, setTerm] = useState(q);
  useEffect(() => { const t = setTimeout(() => { if (term !== q) { setQ(term); setPage(1); } }, 350); return () => clearTimeout(t); }, [term]); // eslint-disable-line react-hooks/exhaustive-deps
  const state = useAsync(() => api.listMessages({ status, q, page }), [status, q, page]);
  const d = state.data;
  const rows = d?.messages || [];
  const c = d?.counts || {};
  const pick = (s) => { setStatus(s); setPage(1); };
  const to = (mid) => `/messages${mid ? `/${mid}` : ""}${window.location.search}`;

  return (
    <div>
      <div className={id ? "hidden lg:block" : ""}>
      <PageTitle title="الرسائل" subtitle="ما كتبه الزوار والأعضاء من «تواصل معنا». افتح الرسالة وردّ عليها من هنا، ويصل ردّك إلى بريد صاحبها." />
      <Tiles label="تصفية الرسائل" items={[
        { key: "all", label: "كل الرسائل", value: c.all, icon: Inbox, tone: "users", active: !status, onClick: () => pick("") },
        { key: "unread", label: "غير مقروءة", value: c.unread, icon: Mail, tone: "accent", active: status === "unread", onClick: () => pick("unread") },
        { key: "read", label: "مقروءة", value: c.read, icon: MailOpen, tone: "amber", active: status === "read", onClick: () => pick("read") },
        { key: "replied", label: "أُجيبت", value: c.replied, icon: CheckCheck, tone: "green", active: status === "replied", onClick: () => pick("replied") },
      ]} />
      </div>
      <ErrorBar error={state.error} />
      <div className="inbox" data-open={id ? "true" : "false"}>
        <section className="inbox-list" aria-label="قائمة الرسائل">
          <div className="mb-3"><SearchBox value={term} onChange={setTerm} placeholder="بحث بالاسم أو البريد أو النص…" /></div>
          <div className="panel" data-testid="messages-list">
            {state.loading && !d ? <div className="py-10 flex justify-center"><Spinner /></div>
              : rows.length === 0 ? <Empty icon={MailOpen}>{q ? "لا رسالة تطابق بحثك." : status === "unread" ? "لا رسائل غير مقروءة. قرأت كل ما وصلك." : "لا رسائل هنا بعد."}</Empty>
              : rows.map((m) => (
                <Link key={m.id} to={to(m.id)} className="inbox-row" aria-current={m.id === id ? "true" : undefined} data-testid="message-row">
                  <InitialAvatar id={m.email} name={m.name} size={40} />
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-2">
                      <span className={`truncate text-[14px] ${m.status === "unread" ? "font-bold" : ""}`} style={{ color: C.text }}>{m.name}</span>
                      <span className="text-[11px] mr-auto shrink-0" style={{ color: C.textFaint }}>{fmtAgo(m.created_at)}</span>
                    </span>
                    <span className="block text-[13px] leading-6 line-clamp-2" style={{ color: m.status === "unread" ? C.text : C.textMuted }}>{m.message}</span>
                    <span className="mt-1.5 flex items-center gap-2">
                      {m.status === "unread" && <span aria-hidden="true" style={{ width: 8, height: 8, borderRadius: 8, background: C.teal }} />}
                      <Badge color={STATUS[m.status]?.color}>{STATUS[m.status]?.label || m.status}</Badge>
                      {m.plan && <Badge color="gold">{m.plan.priority ? "أولوية · " : ""}{m.plan.name}</Badge>}
                    </span>
                  </span>
                </Link>
              ))}
          </div>
          {d && <Pager page={d.page} totalPages={d.totalPages} total={d.total} onPage={setPage} />}
        </section>
        <section className="inbox-view panel" aria-label="الرسالة المفتوحة">
          {id ? <Reader key={id} id={id} me={me} toast={toast} back={to(null)} onChanged={() => { state.reload(); changed(); }} />
            : <div className="py-16"><Empty icon={MailOpen}>اختر رسالة من القائمة لقراءتها والرد عليها.</Empty></div>}
        </section>
      </div>
    </div>
  );
}

function Reader({ id, me, toast, back, onChanged }) {
  const state = useAsync(() => api.getMessage(id), [id]);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState("");
  const [err, setErr] = useState("");
  const seen = useRef(false);
  const canStatus = can(me, "messages:update_status");
  const m = state.data?.message;

  useEffect(() => {
    if (!m || seen.current) return;
    seen.current = true;
    if (m.status === "unread" && canStatus) api.setMessageStatus(m.id, "read").then(() => { state.reload(); onChanged(); }).catch(() => {});
  }, [m]); // eslint-disable-line react-hooks/exhaustive-deps

  if (state.error) return <div className="p-5"><ErrorBar error={state.error} /><Button variant="ghost" onClick={() => navigate(back)}>رجوع إلى الرسائل</Button></div>;
  if (!m) return <div className="py-16 flex justify-center"><Spinner /></div>;
  const { replies, member } = state.data;

  const setStatus = async (status) => {
    setBusy(status); setErr("");
    try { await api.setMessageStatus(m.id, status); state.reload(); onChanged(); if (status === "unread") navigate(back); }
    catch (e) { setErr(e?.arabic || "تعذّر التحديث."); }
    finally { setBusy(""); }
  };
  const send = async () => {
    setBusy("reply"); setErr("");
    try { await api.replyMessage(m.id, text.trim()); setText(""); toast("أُرسل ردّك إلى بريد المرسل."); }
    catch (e) { setErr(e?.arabic || "تعذّر الإرسال."); }
    finally { setBusy(""); state.reload(); onChanged(); }
  };

  return (
    <div data-testid="message-view">
      <header className="flex items-start gap-3 p-4 flex-wrap" style={{ borderBottom: `1px solid ${C.line}` }}>
        <Link to={back} className="lg:hidden inline-flex items-center justify-center rounded-xl shrink-0" aria-label="رجوع إلى الرسائل" style={{ width: 44, height: 44, background: C.surfaceAlt, color: C.textMuted }}><ArrowRight size={18} /></Link>
        <InitialAvatar id={m.email} name={m.name} size={48} />
        <div className="min-w-0 flex-1">
          <h3 className="text-base font-bold truncate" style={{ color: C.text }}>{m.name}</h3>
          <p className="text-[13px] truncate" dir="ltr" style={{ color: C.textMuted, textAlign: "right" }}>{m.email}</p>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <Badge color={STATUS[m.status]?.color}>{STATUS[m.status]?.label}</Badge>
          {member && (
            <Link to={`/users/${member.id}`} className="btn-icon rounded-xl px-3 text-xs font-bold" style={{ background: C.tealSoft, color: C.teal }}>
              <UserRound size={15} /> بريد عضو مسجّل — افتح ملفه
            </Link>
          )}
        </div>
      </header>

      <div className="p-4 lg:p-5 grid gap-4">
        <div style={{ maxWidth: 640 }}>
          <div className="bubble bubble-in">{m.message}</div>
          <p className="text-[11px] mt-1.5" style={{ color: C.textFaint }}>{fmtDateTime(m.created_at)}</p>
        </div>
        {replies.map((r) => (
          <div key={r.id} className="mr-auto" style={{ maxWidth: 640 }} data-testid="message-reply">
            <div className="bubble bubble-out">{r.body}</div>
            <p className="text-[11px] mt-1.5 flex items-center gap-1.5" style={{ color: r.delivery === "sent" ? C.textFaint : C.crisis }}>
              {r.delivery === "sent"
                ? <><CheckCheck size={13} color={C.green} /> رد {r.admin_name || "الإدارة"} · {fmtDateTime(r.sent_at)}</>
                : <><AlertTriangle size={13} /> لم يُرسل · {fmtDateTime(r.created_at)}</>}
              {r.delivery === "failed" && can(me, "messages:reply") && (
                <button type="button" className="underline font-bold px-1" onClick={() => setText(r.body)}>أعد كتابته للإرسال</button>
              )}
            </p>
          </div>
        ))}
      </div>

      <div className="p-4 lg:p-5" style={{ borderTop: `1px solid ${C.line}`, background: "var(--table-head)" }}>
        <ErrorBar error={err} onClose={() => setErr("")} />
        {can(me, "messages:reply") && (
          <>
            <label htmlFor="reply" className="flex items-center gap-2 text-[13px] font-bold mb-2" style={{ color: C.text }}><Reply size={16} color={C.teal} /> ردّك</label>
            <textarea id="reply" rows={5} maxLength={5000} value={text} onChange={(e) => setText(e.target.value)} placeholder={`اكتب ردّك إلى ${m.name}…`}
              className="w-full px-4 py-3 rounded-xl text-sm leading-7" style={{ background: C.surface, color: C.text, border: `1px solid ${C.line}` }} />
          </>
        )}
        <div className="flex items-center gap-2 mt-3 flex-wrap">
          {can(me, "messages:reply") && <Button onClick={send} busy={busy === "reply"} disabled={!text.trim()}><Send size={15} /> أرسل الرد بالبريد</Button>}
          {canStatus && m.status !== "replied" && <Button variant="good" onClick={() => setStatus("replied")} busy={busy === "replied"}><CheckCheck size={15} /> أجبته بطريقة أخرى</Button>}
          {canStatus && m.status !== "unread" && <Button variant="ghost" onClick={() => setStatus("unread")} busy={busy === "unread"}><MailQuestion size={15} /> أعدها غير مقروءة</Button>}
        </div>
      </div>
    </div>
  );
}

import React, { createContext, useContext, useEffect, useRef, useState } from "react";
import { Loader2, X, AlertTriangle, Search, ArrowRight, Check, Inbox, MoreHorizontal, Info } from "lucide-react";
import { C, sectionTone } from "./theme.js";
import { Link, useSegments } from "./router.js";
import { SECTIONS } from "./sections.js";
import { splitCode } from "./errors.js";

/* ============================================================
   مكوّنات مشتركة — تُبنى مرة وتُستخدم في كل الشاشات، فلا يختلف
   شكل زر أو جدول بين صفحة وأخرى.
   ============================================================ */

export function Card({ children, className = "", style = {} }) {
  return (
    <div
      className={`rounded-2xl p-5 ${className}`}
      style={{ background: C.surface, border: `1px solid ${C.line}`, boxShadow: "var(--card-shadow)", ...style }}
    >
      {children}
    </div>
  );
}

/* أيقونة القسم الحالي بلونه — من سجلّ الأقسام (sections.js) لا من كل صفحة. */
export function SectionIcon({ size = 44 }) {
  const key = useSegments()[0] || "overview";
  const s = SECTIONS.find((x) => x.key === key);
  if (!s) return null;
  const tone = sectionTone(key);
  const Icon = s.icon;
  return (
    <span aria-hidden="true" className="inline-flex items-center justify-center shrink-0"
      style={{ width: size, height: size, borderRadius: size * 0.32, background: tone.soft }}>
      <Icon size={size * 0.48} strokeWidth={1.9} color={tone.fg} />
    </span>
  );
}

export function PageTitle({ title, subtitle, children }) {
  return (
    <div className="flex items-start justify-between gap-3 flex-wrap mb-5">
      <div className="flex items-start gap-3 min-w-0" style={{ flex: "1 1 280px" }}>
        <SectionIcon />
        <div className="min-w-0">
          <h2 className="text-xl font-bold leading-snug" style={{ color: C.text }}>{title}</h2>
          {subtitle && <p className="text-xs mt-0.5 leading-6" style={{ color: C.textMuted }}>{subtitle}</p>}
        </div>
      </div>
      {children}
    </div>
  );
}

export function Button({ children, onClick, variant = "primary", disabled, busy, size = "md", type = "button" }) {
  const styles = {
    primary: { background: C.teal, color: C.onAccent },
    ghost: { background: C.surfaceAlt, color: C.textMuted },
    danger: { background: C.crisis, color: "#fff" },
    soft: { background: C.tealSoft, color: C.teal },
    good: { background: C.greenSoft, color: C.green },
    warn: { background: C.amberSoft, color: C.amber },
  }[variant];
  const pad = size === "sm" ? "px-3 text-xs" : "px-4 text-sm";
  return (
    <button
      type={type}
      onClick={onClick}
      disabled={disabled || busy}
      className={`btn inline-flex items-center justify-center gap-1.5 rounded-xl font-bold whitespace-nowrap ${pad}`}
      style={{ minHeight: size === "sm" ? 36 : 42, ...styles, opacity: disabled || busy ? 0.55 : 1 }}
    >
      {busy && <Loader2 size={13} className="animate-spin" />}
      {children}
    </button>
  );
}

export function Badge({ children, color = "textMuted", soft }) {
  const bg = soft || (color === "green" ? C.greenSoft : color === "crisis" ? C.crisisSoft
    : color === "amber" ? C.amberSoft : color === "teal" ? C.tealSoft : color === "gold" ? C.goldSoft : C.surfaceAlt);
  /* الذهبي لشارة الطبقة «تنفس+» وحدها، لا لشارة حالة (ORD-0005 §4.5-ج).
     على الفاتح: تعبئة gold-100 وحد gold-600 ونص داكن — الذهبي لا يُكتب
     نصاً صغيراً على الفاتح (§4.4)، والحد هو ما يفرّقه عن شارة التحذير. */
  const border = color === "gold" ? `1px solid ${C.goldLine}` : "1px solid transparent";
  return (
    <span className="text-[11px] font-bold px-2.5 py-1 rounded-full whitespace-nowrap"
      style={{ background: bg, color: C[color] || C.textMuted, border }}>
      {children}
    </span>
  );
}

export function Field({ label, hint, error, children }) {
  return (
    <div>
      <label className="block text-xs font-bold mb-1.5" style={{ color: C.textMuted }}>{label}</label>
      {children}
      {/* KANAF-ORD-0015 §2.4(أ): الحقل يقول تحت نفسه ما المطلوب قبل أي إرسال */}
      {error
        ? <p className="text-[11px] mt-1 leading-5 font-bold" style={{ color: C.crisis }} role="status">{error}</p>
        : hint && <p className="text-[11px] mt-1 leading-5" style={{ color: C.textFaint }}>{hint}</p>}
    </div>
  );
}

const inputStyle = { background: C.surfaceAlt, color: C.text, border: `1px solid ${C.line}` };

export function Input(props) {
  return <input {...props} className="w-full px-3 py-2.5 rounded-xl text-sm outline-none" style={inputStyle} />;
}

export function Textarea(props) {
  return <textarea {...props} className="w-full px-3 py-2.5 rounded-xl text-sm outline-none resize-none" style={inputStyle} />;
}

export function Select({ children, ...props }) {
  return (
    <select {...props} className="w-full px-3 py-2.5 rounded-xl text-sm outline-none" style={inputStyle}>
      {children}
    </select>
  );
}

export function SearchBox({ value, onChange, placeholder }) {
  return (
    <div className="relative">
      <Search size={14} color={C.textFaint} className="absolute top-1/2 -translate-y-1/2 right-3" />
      <input
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        className="w-full pr-9 pl-3 py-2.5 rounded-xl text-sm outline-none"
        style={inputStyle}
      />
    </div>
  );
}

export function Spinner() {
  return <Loader2 className="animate-spin" size={18} color={C.teal} />;
}

export function Empty({ children, icon: Icon = Inbox }) {
  return (
    <div className="py-10 flex flex-col items-center gap-3 text-center">
      <span aria-hidden="true" className="inline-flex items-center justify-center rounded-2xl" style={{ width: 48, height: 48, background: C.surfaceAlt }}>
        <Icon size={22} strokeWidth={1.6} color={C.textFaint} />
      </span>
      <p className="text-[13px] leading-6" style={{ color: C.textMuted, maxWidth: 460 }}>{children}</p>
    </div>
  );
}

/* ------------------------------------------------------------
   مربعات الأعداد — KANAF-ORD-0053. عدد وأيقونة بلون معناه، والضغط يصفّي القائمة تحتها.
   items: [{ key, label, value, icon, tone, hint, active, onClick }]. بلا onClick: عرض فقط.
   tone: مفتاح قسم (sectionTone) أو green | amber | crisis | accent.
   ------------------------------------------------------------ */
const TILE_TONE = {
  green: { fg: C.green, soft: C.greenSoft }, amber: { fg: C.amber, soft: C.amberSoft },
  crisis: { fg: C.crisis, soft: C.crisisSoft }, accent: { fg: C.teal, soft: C.tealSoft },
};
export const toneOf = (tone) => TILE_TONE[tone] || sectionTone(tone || "overview");
export function Tiles({ items, label, wide }) {
  return (
    <div className={`tiles mb-4 ${wide ? "tiles-wide" : ""}`} role={label ? "group" : undefined} aria-label={label}>
      {items.filter(Boolean).map(({ key, label: l, value, icon: Icon, tone, hint, active, onClick }) => {
        const t = toneOf(tone);
        const inner = (
          <>
            <span aria-hidden="true" className="tile-ic" style={{ background: t.soft }}><Icon size={19} strokeWidth={1.8} color={t.fg} /></span>
            <span className="min-w-0 text-right">
              <b className="block text-[22px] leading-tight" style={{ color: C.text }}>{value ?? "…"}</b>
              <span className="block text-[12px] leading-5" style={{ color: C.textMuted }}>{l}</span>
              {hint && <span className="block text-[11px] leading-5" style={{ color: C.textFaint }}>{hint}</span>}
            </span>
          </>
        );
        return onClick
          ? <button key={key} type="button" className="tile" aria-pressed={active ? "true" : "false"} onClick={onClick} style={active ? { borderColor: t.fg, boxShadow: `inset 0 0 0 1px ${t.fg}` } : undefined}>{inner}</button>
          : <div key={key} className="tile">{inner}</div>;
      })}
    </div>
  );
}

/* لون الصورة الرمزية ثابت للاسم نفسه (لا عشوائي بين التحديثات). */
const AVATAR_TONES = ["var(--ch-email)", "var(--ch-push)", "var(--ch-sms)", "var(--ch-in_app)", "var(--sec-content)", "var(--sec-discounts)"];
export function InitialAvatar({ id, name, hasPhoto, size = 40 }) {
  const [failed, setFailed] = useState(false);
  const tone = AVATAR_TONES[[...String(id || name || "")].reduce((a, c) => (a + c.charCodeAt(0)) % 997, 0) % AVATAR_TONES.length];
  const box = { width: size, height: size, borderRadius: size * 0.3, flex: "0 0 auto", overflow: "hidden", display: "flex", alignItems: "center", justifyContent: "center",
    background: tone, color: "var(--surface)", fontWeight: 700, fontSize: size * 0.4 };
  if (hasPhoto && !failed) {
    return <div style={box}><img src={`/admin/users/${id}/avatar`} alt="" width={size} height={size} style={{ width: "100%", height: "100%", objectFit: "cover" }} onError={() => setFailed(true)} /></div>;
  }
  return <div style={box} aria-hidden="true">{(name || "").trim().charAt(0) || "؟"}</div>;
}

/* مربّع أيقونة ملوّن — رأس بطاقة أو صفّ. */
export function IconChip({ icon: Icon, tone, size = 40 }) {
  const t = toneOf(tone);
  return (
    <span aria-hidden="true" className="inline-flex items-center justify-center shrink-0" style={{ width: size, height: size, borderRadius: size * 0.31, background: t.soft }}>
      <Icon size={size * 0.47} strokeWidth={1.9} color={t.fg} />
    </span>
  );
}

/* تبويبات بأيقوناتها. كل تبويب رابط حقيقي: items [{ key, to, label, icon, on, count }]. */
export function Tabs({ items, label }) {
  return (
    <nav aria-label={label} className="flex gap-2 mb-4 flex-wrap">
      {items.filter(Boolean).map(({ key, to, label: l, icon: Icon, on, count }) => (
        <Link key={key} to={to} aria-current={on ? "page" : undefined} className="seg-tab">
          {Icon && <Icon size={16} strokeWidth={1.9} aria-hidden="true" />} {l}
          {count !== undefined && <span className="text-[11px]" style={{ opacity: 0.8 }}>{count}</span>}
        </Link>
      ))}
    </nav>
  );
}

/* سطر توضيح أو تنبيه بأيقونته. tone: muted | amber | green | crisis. */
export function Notice({ tone = "muted", icon: Icon = Info, children, className = "mb-4", ...rest }) {
  const k = { amber: [C.amber, C.amberSoft], green: [C.green, C.greenSoft], crisis: [C.crisis, C.crisisSoft] }[tone] || [C.textMuted, C.surfaceAlt];
  return (
    <div {...rest} className={`flex items-start gap-2.5 rounded-xl px-4 py-3 text-[12px] leading-6 ${className}`} style={{ background: k[1], color: k[0] }}>
      <Icon size={16} className="shrink-0 mt-1" aria-hidden="true" /><div className="min-w-0">{children}</div>
    </div>
  );
}

/* مفتاح تشغيل وإيقاف. يستدعي onClick ولا يبدّل نفسه: ما وراءه يحتاج تأكيداً ثم ردّ الخادم. */
export function Switch({ on, onClick, label, disabled }) {
  return (
    <button type="button" role="switch" aria-checked={on ? "true" : "false"} aria-label={label} disabled={disabled} onClick={onClick} className="switch">
      <span className="switch-track"><span className="switch-dot" /></span>
      <span className="text-[12px] font-bold" style={{ color: on ? C.green : C.textMuted }}>{on ? "ظاهر" : "مخفي"}</span>
    </button>
  );
}

/* قائمة «المزيد» لما لا يُحتاج كل يوم. items: [{ label, icon, danger, onClick }] */
export function MoreMenu({ items, label = "المزيد" }) {
  const [open, setOpen] = useState(false);
  const box = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    const out = (e) => { if (e.type === "keydown" ? e.key === "Escape" : !box.current?.contains(e.target)) setOpen(false); };
    document.addEventListener("mousedown", out); document.addEventListener("keydown", out);
    return () => { document.removeEventListener("mousedown", out); document.removeEventListener("keydown", out); };
  }, [open]);
  const list = items.filter(Boolean);
  if (!list.length) return null;
  return (
    <span className="relative" ref={box}>
      <button type="button" aria-haspopup="menu" aria-expanded={open} aria-label={label} onClick={() => setOpen((v) => !v)}
        className="btn inline-flex items-center justify-center rounded-xl" style={{ width: 40, minHeight: 36, background: C.surfaceAlt, color: C.textMuted }}><MoreHorizontal size={16} /></button>
      {open && (
        <span role="menu" className="absolute z-20 left-0 bottom-full mb-1 rounded-xl p-1 flex flex-col" style={{ minWidth: 150, background: C.surface, border: `1px solid ${C.line}`, boxShadow: "0 10px 30px -12px rgba(28,22,38,.35)" }}>
          {list.map(({ label: l, icon: Icon, danger, onClick }) => (
            <button key={l} type="button" role="menuitem" onClick={() => { setOpen(false); onClick(); }}
              className="flex items-center gap-2 px-3 rounded-lg text-[13px] font-bold text-right" style={{ minHeight: 40, color: danger ? C.crisis : C.text }}>{Icon && <Icon size={15} />} {l}</button>
          ))}
        </span>
      )}
    </span>
  );
}

export function ErrorBar({ error, onClose }) {
  if (!error) return null;
  return (
    <div className="rounded-xl px-3 py-2.5 mb-3 flex items-start justify-between gap-2"
      style={{ background: C.crisisSoft }}>
      <div className="flex items-start gap-2">
        <AlertTriangle size={14} color={C.crisis} className="mt-0.5 shrink-0" />
        {/* KANAF-ORD-0015 §2.4.3: الرمز بخط صغير — ليُنقل إلينا حين يقع ما لم يُتوقَّع */}
        <span className="text-xs leading-6" style={{ color: C.crisis }} role="alert">
          {splitCode(error).text}
          {splitCode(error).code && <small dir="ltr" className="ms-2 text-[10px] opacity-75" data-error-code>{splitCode(error).code}</small>}
        </span>
      </div>
      {onClose && <button onClick={onClose}><X size={14} color={C.crisis} /></button>}
    </div>
  );
}

/* ------------------------------------------------------------
   نافذة منبثقة. تُغلق بـEsc، ولا تُغلق بالضغط على المحتوى.
   ------------------------------------------------------------ */
export function Modal({ open, onClose, title, children, width = 560 }) {
  useEffect(() => {
    if (!open) return;
    const h = (e) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [open, onClose]);

  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto p-4"
      style={{ background: C.overlay }} onClick={onClose}>
      <div className="rounded-2xl w-full my-8" style={{ background: C.surface, border: `1px solid ${C.line}`, maxWidth: width }}
        onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between px-5 py-4" style={{ borderBottom: `1px solid ${C.line}` }}>
          <h3 className="text-sm font-bold" style={{ color: C.text }}>{title}</h3>
          <button onClick={onClose}><X size={16} color={C.textMuted} /></button>
        </div>
        <div className="p-5">{children}</div>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------
   شاشة — KANAF-ORD-0013 §3.2: ما كان نافذة منبثقة للمحتوى (ملف،
   تفاصيل، تحرير، إنشاء) صار صفحة بعنوانها. «رجوع» رابط حقيقي إلى
   الصفحة الأم، فيعمل معه زر الرجوع في المتصفّح والفتح في تبويب.
   تبقى Modal لصناديق التأكيد القصيرة وحدها (ConfirmPrompt وما شابه).
   ------------------------------------------------------------ */
export function Screen({ title, back, backLabel = "رجوع", children, actions }) {
  /* عنوان التبويب = عنوان الشاشة (KANAF-ORD-0014 §2.7) — يُحفظ في المفضّلة باسم ما فيه. */
  useEffect(() => { if (title) document.title = `${title} · لوحة تنفس بحرية`; }, [title]);
  return (
    <div>
      <div className="flex items-center justify-between gap-3 mb-4 flex-wrap">
        <div className="flex items-center gap-2 min-w-0">
          {back && (
            <Link to={back} className="inline-flex items-center gap-1 rounded-xl px-2.5 py-1.5 text-xs font-bold shrink-0"
              style={{ color: C.textMuted, background: C.surface, border: `1px solid ${C.line}` }}>
              <ArrowRight size={13} /> {backLabel}
            </Link>
          )}
          <SectionIcon size={36} />
          <h2 className="text-lg font-bold" style={{ color: C.text, overflowWrap: "anywhere" }}>{title}</h2>
        </div>
        {actions && <div className="flex gap-2">{actions}</div>}
      </div>
      <Card>{children}</Card>
    </div>
  );
}

/* ------------------------------------------------------------
   تأكيد بنقرة — ملحق KANAF-ORD-0013، قرار المالك 1.

   كانت هنا «مطالبة السبب» (ReasonPrompt): حقل سبب إلزامي قبل كل إجراء.
   أُلغيت بنصّ المالك: «ولا في أي مكان اكتب السبب». السبب يولّده الخادم
   من الإجراء وهدفه (admin/auto-reason.js)، والأثر الحقيقي باقٍ: من،
   ومتى، والقيمة قبل، والقيمة بعد، وعنوان IP.

   يبقى تأكيد بنقرة واحدة للأفعال التي كانت تمرّ بالمطالبة — لا كتابة
   فيه — حتى لا تُنفَّذ نقرةٌ خاطئة استرداداً أو حذفاً.
   ------------------------------------------------------------ */
export function ConfirmPrompt({ open, title, description, confirmLabel = "تأكيد", danger, onConfirm, onClose, children }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  useEffect(() => { if (open) { setErr(""); setBusy(false); } }, [open]);

  const submit = async () => {
    setBusy(true); setErr("");
    try { await onConfirm(); onClose(); }
    catch (e) { setErr(e?.arabic || "تعذّر التنفيذ."); }
    finally { setBusy(false); }
  };

  return (
    <Modal open={open} onClose={onClose} title={title}>
      {description && <p className="text-xs leading-6 mb-3" style={{ color: C.textMuted }}>{description}</p>}
      {children}
      <ErrorBar error={err} />
      <div className="flex gap-2 mt-4">
        <Button onClick={submit} busy={busy} variant={danger ? "danger" : "primary"}>{confirmLabel}</Button>
        <Button onClick={onClose} variant="ghost" disabled={busy}>إلغاء</Button>
      </div>
    </Modal>
  );
}

/* ------------------------------------------------------------
   زرّ اختيار (متعدّد أو مفرد) — KANAF-ORD-0015 §2.3

   كان المحدَّد في «أكواد الخصم» صبغة شفافة 10% على خلفية رمادية فاتحة: التحديد
   يعمل (الحمولة تحمل الباقة) ولا تراه العين. والقاعدة الآن لكل اختيار في اللوحة:
   المحدَّد تعبئة كاملة بلون العلامة ونصّ أبيض، وعلامة ✓، وحدّ متّصل أعرض، و
   aria-pressed يتغيّر — فالفرق في الشكل والعلامة لا في اللون وحده. والمعطَّل حدّ
   متقطّع وسبب مقروء.
   ------------------------------------------------------------ */
export function ToggleChip({ on, onClick, disabled = false, title = "", children, label }) {
  return (
    <button type="button" aria-pressed={on ? "true" : "false"} disabled={disabled} title={title} aria-label={label}
      onClick={onClick}
      className="inline-flex items-center gap-1.5 px-3.5 rounded-xl text-xs font-bold transition-colors"
      style={{
        minHeight: 40,
        background: disabled ? C.surfaceAlt : on ? C.teal : C.surface,
        color: disabled ? C.textFaint : on ? C.onAccent : C.text,
        border: disabled ? `1.5px dashed ${C.line}` : on ? `2px solid ${C.teal}` : `1.5px solid ${C.line}`,
        cursor: disabled ? "not-allowed" : "pointer",
        boxShadow: on && !disabled ? "0 1px 3px rgba(43,35,51,.18)" : "none",
      }}>
      <span aria-hidden="true" className="inline-flex items-center justify-center rounded-md"
        style={{ width: 16, height: 16, border: on ? "none" : `1.5px solid ${disabled ? C.line : C.textFaint}`, background: on ? "rgba(255,255,255,.22)" : "transparent" }}>
        {on && <Check size={12} strokeWidth={3} />}
      </span>
      {children}
    </button>
  );
}

/* ------------------------------------------------------------
   الجدول — مكوّن واحد لكل جداول اللوحة (KANAF-ORD-0015 §2.6).

   الترقيم من الخادم دائماً — لا نجلب كل شيء ونقسّمه في المتصفح.

   التصميم (KANAF-DESIGN-USERS-TABLE) هنا وحده لا في الصفحات: صندوق بحدّ وزوايا،
   رأس بخلفية هادئة وخط 12، صفوف بفاصل علوي تُضاء عند المرور، أرقام بعرض ثابت،
   وتمرير أفقي **داخل الصندوق** على الجوال فلا تتّسع الصفحة. والتعديل القادم تعديل
   واحد هنا، لا ثمانية عشر.

   ما يخصّ صفحة بعينها خيارٌ تطلبه الصفحة لا استثناء مكتوب هنا:
     caption   عنوان مقروء لقارئ الشاشة (مخفيّ بصرياً)
     minWidth  أدنى عرض قبل أن يمرّر الصندوق أفقياً (جدول عريض كالمستخدمين)
     select    { ids, selected, onChange, allLabel } — عمود تحديد بمربّعات و«تحديد الكل»؛
               والصفوف تكتب <Tr id label> فيُضاف مربّعها من السياق.
     align     محاذاة كل عمود في الرأس ("start" افتراضياً، "end" لعمود الإجراء)
   والواجهة القديمة { head, children } تعمل كما هي.
   ------------------------------------------------------------ */
const TableSelect = createContext(null);

export function Table({ head, children, caption, minWidth, select = null, align = [] }) {
  const ids = select?.ids || [];
  const chosen = new Set(select?.selected || []);
  const all = ids.length > 0 && ids.every((id) => chosen.has(id));
  const some = !all && ids.some((id) => chosen.has(id));
  const toggleAll = () => {
    const next = new Set(chosen);
    if (all) ids.forEach((id) => next.delete(id)); else ids.forEach((id) => next.add(id));
    select.onChange([...next]);
  };
  return (
    <div className="kt-box">
      <div className="kt-scroll" role={caption ? "region" : undefined} aria-label={caption} tabIndex={caption ? 0 : undefined}>
        <table className="kt" style={minWidth ? { minWidth } : undefined}>
          {caption && <caption className="kt-sr">{caption}</caption>}
          <thead>
            <tr>
              {select && (
                <th scope="col" className="kt-check">
                  <input type="checkbox" checked={all} aria-checked={some ? "mixed" : all ? "true" : "false"}
                    ref={(el) => { if (el) el.indeterminate = some; }}
                    aria-label={select.allLabel || "تحديد كل المعروض"} onChange={toggleAll} disabled={!ids.length} />
                </th>
              )}
              {head.map((h, i) => (
                <th key={i} scope="col" style={align[i] === "end" ? { textAlign: "left" } : undefined}>{h}</th>
              ))}
            </tr>
          </thead>
          <TableSelect.Provider value={select ? { chosen, onChange: select.onChange } : null}>
            <tbody>{children}</tbody>
          </TableSelect.Provider>
        </table>
      </div>
    </div>
  );
}

/** صفّ يعرف التحديد إن طلبته الصفحة. label: ما يُقرأ لمربّع الصف («تحديد سارة العتيبي»). */
export function Tr({ id, label, children, ...rest }) {
  const sel = useContext(TableSelect);
  const on = sel?.chosen.has(id);
  const toggle = () => {
    const next = new Set(sel.chosen);
    if (on) next.delete(id); else next.add(id);
    sel.onChange([...next]);
  };
  return (
    <tr {...rest} aria-selected={sel ? (on ? "true" : "false") : undefined} className={on ? "kt-on" : undefined}>
      {sel && <td className="kt-check"><input type="checkbox" checked={!!on} onChange={toggle} aria-label={label ? `تحديد ${label}` : "تحديد الصف"} /></td>}
      {children}
    </tr>
  );
}

export function Td({ children, className = "", dir, style }) {
  return (
    <td dir={dir} className={className} style={dir === "ltr" ? { textAlign: "right", ...style } : style}>
      {children}
    </td>
  );
}

export function Pager({ page, totalPages, total, onPage }) {
  if (!totalPages || totalPages <= 1) {
    return <p className="text-[11px] mt-3" style={{ color: C.textFaint }}>العدد: {total ?? 0}</p>;
  }
  return (
    <div className="flex items-center justify-between mt-4 gap-2">
      <span className="text-[11px]" style={{ color: C.textFaint }}>
        صفحة {page} من {totalPages} · العدد: {total}
      </span>
      <div className="flex gap-2">
        <Button size="sm" variant="ghost" disabled={page <= 1} onClick={() => onPage(page - 1)}>السابق</Button>
        <Button size="sm" variant="ghost" disabled={page >= totalPages} onClick={() => onPage(page + 1)}>التالي</Button>
      </div>
    </div>
  );
}

/** جلب بيانات مع حالة تحميل وخطأ — يختصر تكراراً في كل شاشة. */
export function useAsync(fn, deps = []) {
  const [state, setState] = useState({ loading: true, data: null, error: "" });
  const [nonce, setNonce] = useState(0);
  useEffect(() => {
    let alive = true;
    setState((s) => ({ ...s, loading: true, error: "" }));
    fn()
      .then((data) => alive && setState({ loading: false, data, error: "" }))
      .catch((e) => alive && setState({ loading: false, data: null, error: e?.arabic || "تعذّر الجلب." }));
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, nonce]);
  return { ...state, reload: () => setNonce((n) => n + 1) };
}


/* ------------------------------------------------------------
   فرق القيم قبل/بعد — مشترك بين «سجل الإجراءات» وتبويب «الإجراءات»
   في صفحة المستخدم. KANAF-ORD-0001 R15-22:
   • حقول الطوابع (updated_at وما شابه) تتغيّر في كل حفظ فتظهر «تغييراً»
     بلا معنى — تُخفى من العرض فقط وتبقى كاملة في التخزين والتصدير.
   • القيمة كائن أو نص أو null — كانت صفحة المستخدم تعرضها مباشرة
     كعنصر React فتنهار النافذة مع أول كائن.
   • التواريخ والأرقام باتجاه LTR داخل واجهة RTL.
   ------------------------------------------------------------ */
const DIFF_NOISE = new Set(["updated_at", "updatedAt", "updated_by", "created_at", "last_used_at"]);
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;
function showValue(v) {
  if (v === undefined || v === null || v === "") return "—";
  if (typeof v === "string" && ISO_RE.test(v)) {
    try { return new Date(v).toLocaleString("ar-SA-u-ca-gregory-nu-latn", { dateStyle: "medium", timeStyle: "short" }); } catch { return v; }
  }
  return typeof v === "object" ? JSON.stringify(v) : String(v);
}
function asObject(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === "string") { try { const p = JSON.parse(v); return p && typeof p === "object" ? p : { value: v }; } catch { return { value: v }; } }
  return typeof v === "object" ? v : { value: v };
}
export function ValueDiff({ oldValue, newValue }) {
  const a0 = asObject(oldValue), b0 = asObject(newValue);
  if (!a0 && !b0) return <span style={{ color: C.textFaint }}>—</span>;
  const keys = [...new Set([...Object.keys(a0 || {}), ...Object.keys(b0 || {})])].filter((k) => !DIFF_NOISE.has(k));
  if (!keys.length) return <span style={{ color: C.textFaint }}>—</span>;
  return (
    <div className="grid gap-1">
      {keys.map((k) => {
        const a = a0?.[k], b = b0?.[k];
        const changed = JSON.stringify(a) !== JSON.stringify(b);
        return (
          <div key={k} className="text-[11px] flex items-center gap-1.5 flex-wrap">
            <span style={{ color: C.textFaint }}>{k}:</span>
            {a0 && <span dir="ltr" style={{ color: changed ? C.crisis : C.textMuted, textDecoration: changed && b0 ? "line-through" : "none" }}>{showValue(a)}</span>}
            {changed && b0 && <span style={{ color: C.textFaint }}>←</span>}
            {b0 && changed && <span dir="ltr" className="font-bold" style={{ color: C.green }}>{showValue(b)}</span>}
          </div>
        );
      })}
    </div>
  );
}

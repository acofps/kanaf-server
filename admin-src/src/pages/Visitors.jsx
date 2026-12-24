import React, { useEffect, useRef, useState } from "react";
import {
  Users, Clock, TrendingUp, CalendarDays, MapPin, Globe, Smartphone, Tablet, Monitor, Apple, Bot, Laptop, HelpCircle, ChevronLeft, Copy, Check,
  Search, Ghost, MessageCircle, Mail, Instagram, Facebook, Youtube, Send, Linkedin, Link2, Music2, X as XIcon, QrCode, GraduationCap, Megaphone, Sparkles, MousePointerClick,
  Home, Milestone, ClipboardList, User, CreditCard, LogIn, ShieldCheck, FileText, Download, Radio,
} from "lucide-react";
import { api } from "../api.js";
import { C } from "../theme.js";
import { Link } from "../router.js";
import { Card, Spinner, ErrorBar, Empty, PageTitle, Tiles } from "../ui.jsx";

/* ============================================================
   زوار الموقع — KANAF-ORD-0061. أعداد مجمّعة من GET /admin/visitors: لا زائر بعينه، ولا يمكن معرفته.
   كل بطاقة تتبع المدة المختارة أعلاها؛ والرقم المباشر يتجدد وحده كل دقيقة.
   ============================================================ */
const num = (n) => Number(n || 0).toLocaleString("en-US");
const sec = (k) => `var(--sec-${k})`;
const TIME = { timeZone: "Asia/Riyadh", hour: "numeric", minute: "2-digit" };
const clockOf = (iso) => new Intl.DateTimeFormat("ar-SA-u-ca-gregory-nu-latn", TIME).format(new Date(iso));

/* يجلب الآن ثم كل دقيقة ما دام التبويب ظاهراً. عثرة شبكة عابرة تُبقي آخر رقم ومعه وقته، ولا تمسحه. */
export function useMinute(fn, key = "") {
  const [s, set] = useState({ data: null, error: "", key });
  const latest = useRef(fn); latest.current = fn;
  useEffect(() => {
    let alive = true;
    const load = () => latest.current().then((data) => alive && set({ data, error: "", key }))
      .catch((e) => alive && set((p) => ({ data: p.key === key ? p.data : null, error: e?.arabic || "تعذّر الجلب.", key })));
    const tick = () => { if (document.visibilityState === "visible") load(); };
    load();
    const t = setInterval(tick, 60_000);
    document.addEventListener("visibilitychange", tick);
    return () => { alive = false; clearInterval(t); document.removeEventListener("visibilitychange", tick); };
  }, [key]);
  return { ...s, stale: s.key !== key };
}

/* البطاقة المباشرة: تُعرض أعلى «نظرة عامة» (رابطاً إلى الصفحة) وأعلى هذه الصفحة. */
export function LiveCard({ live, error, link }) {
  const body = (
    <section className="live rounded-3xl p-5 lg:px-7 mb-4" data-testid="live-visitors">
      <div className="flex items-center gap-4 lg:gap-6 flex-wrap">
        <span className="live-ic" aria-hidden="true"><Users size={30} strokeWidth={1.8} /></span>
        <div style={{ flex: "1 1 180px" }}>
          <p className="flex items-center gap-2 text-sm font-bold"><i className="live-dot" aria-hidden="true" /> يتصفحون الموقع الآن</p>
          <p className="text-[52px] leading-none font-bold tabular-nums mt-2" aria-live="polite" data-testid="live-now">{live ? num(live.now) : "…"}</p>
        </div>
        <dl className="live-side">
          <div><dt>زوار اليوم</dt><dd>{live ? num(live.today) : "…"}</dd></div>
          <div><dt>زوار أمس</dt><dd>{live ? num(live.yesterday) : "…"}</dd></div>
        </dl>
        {link && <span className="ov-chip">عرض التحليل <ChevronLeft size={14} /></span>}
      </div>
      <p className="text-[11px] mt-3" style={{ color: "#D9F2EC" }}>
        {error ? `${error} آخر رقم وصل ${live ? clockOf(live.at) : "—"}.` : live ? `يتجدد كل دقيقة · آخر تحديث ${clockOf(live.at)}` : "يتجدد كل دقيقة"}
      </p>
    </section>
  );
  return link ? <Link to="/visitors" className="block live-link">{body}</Link> : body;
}
export function LiveVisitors() {
  const { data, error } = useMinute(() => api.visitorsLive());
  return <LiveCard live={data} error={error} link />;
}

/* ---------- الأسماء والأيقونات ---------- */
const PAGE = {
  home: ["اليوم (الرئيسية)", Home, "overview"], path: ["مساري", Milestone, "plans"], tools: ["الأدوات", ClipboardList, "notifications"], chat: ["سند", MessageCircle, "messages"],
  account: ["حسابي", User, "users"], plans: ["الاشتراك والدفع", CreditCard, "subscribers"], auth: ["الدخول والتسجيل", LogIn, "content"], privacy: ["سياسة الخصوصية", ShieldCheck, "integrations"], terms: ["شروط الاستخدام", FileText, "settings"],
};
const DEVICE = { phone: ["جوال", Smartphone, "users"], desktop: ["كمبيوتر", Monitor, "content"], tablet: ["جهاز لوحي", Tablet, "messages"], other: ["غير معروف", HelpCircle, "settings"] };
const OS = { ios: ["آيفون / آيباد", Apple, "overview"], android: ["أندرويد", Bot, "sent"], windows: ["ويندوز", Monitor, "users"], mac: ["ماك", Laptop, "content"], linux: ["لينكس", Laptop, "carts"], other: ["غير معروف", HelpCircle, "settings"] };
const OPENED = { browser: ["من المتصفح", Globe, "users"], installed: ["من أيقونة على الجهاز", Download, "sent"] };
const SOURCE = {
  direct: ["مباشر أو غير معروف", MousePointerClick, "settings"], google: ["بحث Google", Search, "users"], google_ads: ["إعلان Google", Megaphone, "carts"], bing: ["بحث Bing", Search, "messages"], search: ["محرك بحث آخر", Search, "invoices"],
  snapchat: ["سناب شات", Ghost, "cancelled-members"], x: ["إكس (تويتر)", XIcon, "audit-log"], whatsapp: ["واتساب", MessageCircle, "sent"], email: ["البريد", Mail, "content"], instagram: ["إنستقرام", Instagram, "discounts"], facebook: ["فيسبوك", Facebook, "settings"],
  tiktok: ["تيك توك", Music2, "notifications"], youtube: ["يوتيوب", Youtube, "sanad-reports"], telegram: ["تيليجرام", Send, "subscribers"], linkedin: ["لينكدإن", Linkedin, "users"], ai: ["مساعد ذكاء اصطناعي", Sparkles, "templates"],
  academy: ["موقع الأكاديمية", GraduationCap, "overview"], sms: ["رسالة نصية", MessageCircle, "errors"], qr: ["رمز QR", QrCode, "access-log"],
};
const sourceOf = (k) => SOURCE[k] || (k.startsWith("site:") ? [k.slice(5), Link2, "access-log"] : [`حملة: ${k.slice(4)}`, Megaphone, "errors"]);
const regions = (() => { try { return new Intl.DisplayNames(["ar"], { type: "region" }); } catch { return null; } })();
const countryOf = (k) => (k === "XX" ? ["خارج السعودية (دولة غير محددة)", Globe, "invoices"] : k === "??" ? ["غير معروفة", HelpCircle, "settings"] : [regions?.of(k) || k, MapPin, k === "SA" ? "sent" : "users"]);

/* قائمة بأشرطة: الطول نسبة من الأكبر، والرقم والنسبة من المجموع بلون النص. */
function BarList({ rows, meta, empty }) {
  const total = rows.reduce((a, r) => a + r.n, 0); const max = Math.max(...rows.map((r) => r.n), 1);
  if (!total) return <Empty>{empty}</Empty>;
  const shown = rows.slice(0, 20); const rest = total - shown.reduce((a, r) => a + r.n, 0);
  return (
    <ul className="grid gap-3.5">
      {shown.map((r) => {
        const [label, Icon, tone] = meta(r.key);
        return (
          <li key={r.key} className="flex items-center gap-3" data-key={r.key}>
            <span aria-hidden="true" className="shrink-0 inline-flex items-center justify-center rounded-xl" style={{ width: 36, height: 36, background: `color-mix(in srgb, ${sec(tone)} var(--sec-tint), transparent)` }}><Icon size={17} strokeWidth={1.9} color={sec(tone)} /></span>
            <span className="flex-1 min-w-0">
              <span className="flex items-baseline justify-between gap-2 text-xs">
                <span className="min-w-0 break-words font-bold" style={{ color: C.text }}>{label}</span>
                <span className="shrink-0 tabular-nums" style={{ color: C.textMuted }}><b style={{ color: C.text }}>{num(r.n)}</b> · {Math.round((r.n / total) * 100)}%</span>
              </span>
              <span aria-hidden="true" className="block mt-1.5 rounded-full overflow-hidden" style={{ height: 8, background: C.surfaceAlt }}><i className="block h-full rounded-full" style={{ width: `${Math.max((r.n / max) * 100, 2)}%`, background: sec(tone) }} /></span>
            </span>
          </li>
        );
      })}
      {rest > 0 && <li className="text-[11px]" style={{ color: C.textFaint }}>وغيرها: {num(rest)}</li>}
    </ul>
  );
}
function Panel({ title, note, children, className = "" }) {
  return <Card className={`visit-panel ${className}`}><h3 className="text-sm font-bold" style={{ color: C.text }}>{title}</h3>{note && <p className="text-[11px] mt-0.5 leading-5" style={{ color: C.textFaint }}>{note}</p>}<div className="mt-4">{children}</div></Card>;
}

function niceMax(v) {
  if (v <= 2) return 2;
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 4, 6, 8, 10]) if (v <= m * p) return m * p;
  return 10 * p;
}
/* أعمدة: الزمن من اليسار إلى اليمين. اللمس أو المرور أو السهمان تعرض رقم العمود، والأعلى مميَّز بلون ونصّ. */
function Columns({ title, points, color, best, summary, ticks, testid }) {
  const [hover, setHover] = useState(null);
  const max = niceMax(Math.max(...points.map((p) => p.v))); const at = hover === null ? null : points[hover];
  const move = (e) => { const r = e.currentTarget.getBoundingClientRect(); setHover(Math.max(0, Math.min(points.length - 1, Math.floor(((e.clientX - r.left) / r.width) * points.length)))); };
  const keys = (e) => { if (!/^Arrow(Left|Right)$/.test(e.key)) return; e.preventDefault(); setHover((h) => Math.max(0, Math.min(points.length - 1, h === null ? points.length - 1 : h + (e.key === "ArrowRight" ? 1 : -1)))); };
  return (
    <Card>
      <h3 className="text-sm font-bold" style={{ color: C.text }}>{title}</h3>
      <p className="mt-1.5 min-h-[34px]" aria-live="polite"><span className="text-2xl font-bold tabular-nums" style={{ color: C.text }}>{at ? num(at.v) : summary[0]}</span><span className="text-xs ms-2" style={{ color: C.textMuted }}>{at ? at.label : summary[1]}</span></p>
      <div className="flex gap-2 mt-4" dir="ltr">
        <div aria-hidden="true" className="flex flex-col justify-between text-[10px] text-right shrink-0" style={{ height: 184, margin: "-7px 0", minWidth: 22, color: C.textFaint }}><span>{num(max)}</span><span>{num(max / 2)}</span><span>0</span></div>
        <div className="relative flex-1 min-w-0 outline-none ov-plot" style={{ height: 170 }} tabIndex={0} role="group" data-testid={testid} aria-label={`${title}. السهمان للتنقل.`}
          onPointerMove={move} onPointerDown={move} onPointerLeave={() => setHover(null)} onKeyDown={keys} onBlur={() => setHover(null)}>
          {[0, 50, 100].map((g) => <i key={g} aria-hidden="true" className="absolute inset-x-0" style={{ top: `${g}%`, height: 1, background: g === 100 ? C.line : C.lineSoft }} />)}
          <div className="absolute inset-0 flex items-end">
            {points.map((p, i) => (
              <span key={p.key} className="flex-1 h-full flex items-end justify-center" style={{ padding: "0 1px" }}>
                <i data-v={p.v} style={{ display: "block", width: "100%", maxWidth: 26, height: p.v ? `${Math.max((p.v / max) * 100, 2)}%` : 0, borderRadius: "4px 4px 0 0", background: i === best ? "var(--gold-line-solid)" : color, opacity: hover === null || hover === i ? 1 : 0.45 }} />
              </span>
            ))}
          </div>
        </div>
      </div>
      <div className="flex justify-between text-[10px] mt-1.5" dir="ltr" style={{ color: C.textFaint, paddingLeft: 30 }}>{ticks.map((t) => <span key={t} dir="rtl">{t}</span>)}</div>
      <details className="mt-2 text-[11px]" style={{ color: C.textMuted }}>
        <summary className="cursor-pointer font-bold w-fit">عرض الأرقام كجدول</summary>
        <div className="mt-2 grid gap-x-5 gap-y-1" style={{ gridTemplateColumns: "repeat(auto-fill,minmax(130px,1fr))" }}>{points.map((p) => <span key={p.key} className="flex justify-between gap-2"><span>{p.label}</span><b style={{ color: C.text }}>{num(p.v)}</b></span>)}</div>
      </details>
    </Card>
  );
}

/* روابط بوسم المصدر: واتساب والبريد لا يخبران الموقع من أين جاء الزائر، فالوسم هو الطريقة الوحيدة لعدّهما. */
const LINKS = [["whatsapp", "whatsapp"], ["snapchat", "snapchat"], ["x", "x"], ["instagram", "instagram"], ["tiktok", "tiktok"], ["email", "email"]];
function ShareLinks() {
  const [done, setDone] = useState("");
  const copy = async (k, url) => { try { await navigator.clipboard.writeText(url); setDone(k); setTimeout(() => setDone(""), 2000); } catch { /* الرابط ظاهر كاملاً ويُحدَّد باليد */ } };
  return (
    <Panel title="روابط للنشر تحدد المصدر بدقة" note="بعض التطبيقات، مثل واتساب والبريد، لا تخبر الموقع من أين جاء الزائر فيُحسب «مباشر». انشر رابط الجهة نفسها ليُحسب لها.">
      <div className="grid gap-2" style={{ gridTemplateColumns: "repeat(auto-fit,minmax(min(100%,300px),1fr))" }}>
        {LINKS.map(([k, tag]) => {
          const [label, Icon, tone] = SOURCE[k]; const url = `https://tanfs.net/?utm_source=${tag}`;
          return (
            <button key={k} type="button" onClick={() => copy(k, url)} className="visit-link" aria-label={`نسخ رابط ${label}`}>
              <Icon size={17} color={sec(tone)} aria-hidden="true" /><b>{label}</b><code dir="ltr">{url.slice(8)}</code>{done === k ? <Check size={15} color={C.green} /> : <Copy size={15} />}
            </button>
          );
        })}
      </div>
      <p className="sr-only" aria-live="polite">{done ? "نُسخ الرابط" : ""}</p>
    </Panel>
  );
}

/* ---------- الصفحة ---------- */
const PERIODS = [["now", "الآن"], ["today", "اليوم"], ["7", "7 أيام"], ["30", "30 يوماً"], ["90", "90 يوماً"]];
const hourWord = (h) => { const t = (x) => x % 12 || 12; return `${t(h)}–${t((h + 1) % 24)} ${h < 12 ? "ص" : "م"}`; };
const dayOf = (iso, o) => new Intl.DateTimeFormat("ar-SA-u-ca-gregory-nu-latn", { timeZone: "UTC", ...o }).format(new Date(`${iso}T00:00:00Z`));
const shortDay = (iso) => { const [, m, d] = iso.split("-"); return `${Number(d)}/${Number(m)}`; };
const count = (n, one, two, few, many) => (n === 1 ? one : n === 2 ? two : `${num(n)} ${n % 100 >= 3 && n % 100 <= 10 ? few : n % 100 > 10 ? many : one}`);
const visitorsWord = (n) => count(n, "زائر", "زائران", "زوار", "زائراً");
const duration = (s) => (s < 60 ? count(s, "ثانية", "ثانيتان", "ثوانٍ", "ثانية") : count(Math.round(s / 60), "دقيقة", "دقيقتان", "دقائق", "دقيقة"));

export default function Visitors() {
  const [period, setPeriod] = useState("today");
  const { data: d, error, stale } = useMinute(() => api.visitors(period), period);
  const label = PERIODS.find((p) => p[0] === period)[1];
  if (!d) return error ? <ErrorBar error={error} /> : <div className="py-16 flex justify-center"><Spinner /></div>;

  const tracked = d.daily.filter((x) => d.live.since && x.day >= d.live.since); // قبل بدء العدّ لا يُحسب صفراً في المتوسط
  const topDay = tracked.reduce((a, x) => (x.visitors > (a?.visitors || 0) ? x : a), null);
  const peak = d.hours.reduce((a, x) => (x.visitors > (a?.visitors || 0) ? x : a), null);
  const sumOf = (rows) => rows.reduce((a, r) => a + r.n, 0);
  const inside = d.country.find((c) => c.key === "SA")?.n || 0; const known = sumOf(d.country.filter((c) => c.key !== "??")); const outside = known - inside;
  const pct = (n) => (known ? `${Math.round((n / known) * 100)}%` : "0%");
  const none = period === "now" ? "لا أحد يتصفح الموقع الآن." : "لا زيارات في هذه المدة.";
  const trendTotal = d.daily.reduce((a, x) => a + x.visitors, 0);

  return (
    <div className="mx-auto" style={{ maxWidth: 1400 }}>
      <PageTitle title="زوار الموقع" subtitle="أعداد مجمّعة بلا أسماء. الزائر يُحسب مرة واحدة في اليوم." />
      <LiveCard live={d.live} error={error} />

      <div className="flex gap-2 flex-wrap mb-4" role="group" aria-label="المدة">
        {PERIODS.map(([k, l]) => <button key={k} type="button" className="seg-tab" aria-pressed={k === period} onClick={() => setPeriod(k)}>{k === "now" && <Radio size={15} />}{l}</button>)}
      </div>

      <div style={{ opacity: stale ? 0.55 : 1, transition: "opacity .15s" }} aria-busy={stale}>
        <Tiles label={`مؤشرات ${label}`} items={[
          { key: "v", label: period === "now" ? "يتصفحون الآن" : "الزوار", value: num(d.visitors), icon: Users, tone: "users", hint: Number(period) > 1 && tracked.length > 0 ? `بمعدل ${num(Math.round(trendTotal / tracked.length))} في اليوم` : undefined },
          { key: "h", label: period === "now" ? "ساعة الذروة اليوم" : "ساعة الذروة", value: peak ? hourWord(peak.hour) : "—", icon: Clock, tone: "carts", hint: "بتوقيت السعودية" },
          { key: "d", label: "أكثر يوم زيارة", value: topDay ? dayOf(topDay.day, { weekday: "long" }) : "—", icon: CalendarDays, tone: "content", hint: topDay ? `${shortDay(topDay.day)} · ${visitorsWord(topDay.visitors)}، خلال ${d.daily.length} ${d.daily.length > 10 ? "يوماً" : "أيام"}` : undefined },
          { key: "t", label: "متوسط مدة التصفح", value: d.visitors ? duration(d.avgSeconds) : "—", icon: TrendingUp, tone: "messages", hint: "لكل زائر في اليوم" },
          { key: "s", label: "من داخل السعودية", value: pct(inside), icon: MapPin, tone: "sent", hint: `${num(inside)} من ${num(known)}` },
        ]} />

        <div className="grid gap-4 mb-4" style={{ gridTemplateColumns: "repeat(auto-fit,minmax(min(100%,420px),1fr))" }}>
          <Columns title={`الزوار كل يوم — آخر ${d.daily.length} ${d.daily.length > 10 ? "يوماً" : "أيام"}`} testid="visits-daily" color={sec("users")} best={topDay ? d.daily.indexOf(topDay) : -1}
            points={d.daily.map((x) => ({ key: x.day, v: x.visitors, label: dayOf(x.day, { weekday: "long", day: "numeric", month: "long" }) }))}
            summary={[num(trendTotal), topDay ? `المجموع · العمود الذهبي أكثر يوم` : "المجموع"]} ticks={[shortDay(d.daily[0].day), shortDay(d.daily[Math.floor(d.daily.length / 2)].day), "اليوم"]} />
          <Columns title={`أوقات الذروة — ${period === "now" ? "اليوم" : label}`} testid="visits-hours" color={sec("messages")} best={peak ? peak.hour : -1}
            points={d.hours.map((x) => ({ key: x.hour, v: x.visitors, label: hourWord(x.hour) }))}
            summary={peak ? [hourWord(peak.hour), `الأكثر ازدحاماً · ${visitorsWord(peak.visitors)}`] : ["—", "لا زيارات بعد"]} ticks={["12 ص", "6 ص", "12 م", "6 م", "11 م"]} />
        </div>
        {d.live.since && d.daily[0].day < d.live.since && <p className="text-[11px] mb-4" style={{ color: C.textFaint }}>بدأ عدّ الزوار يوم {shortDay(d.live.since)}؛ ما قبله لم يكن يُعدّ.</p>}

        <div className="visit-cols">
          <Panel title={period === "now" ? "أين هم الآن" : "الصفحات الأكثر فتحاً"} note={period === "now" ? "القسم المفتوح أمام كل زائر في هذه اللحظة." : "عدد مرات فتح كل قسم."}><BarList rows={d.pages} meta={(k) => PAGE[k] || [k, FileText, "settings"]} empty={none} /></Panel>
          <Panel title="داخل السعودية وخارجها">
            {known > 0 && (
              <div className="mb-5">
                <div className="flex gap-0.5 rounded-full overflow-hidden" style={{ height: 14 }} aria-hidden="true">{inside > 0 && <i style={{ flex: inside, background: sec("sent") }} />}{outside > 0 && <i style={{ flex: outside, background: sec("users") }} />}</div>
                <div className="flex justify-between text-xs mt-2" style={{ color: C.textMuted }}>
                  <span className="flex items-center gap-1.5"><i style={{ width: 9, height: 9, borderRadius: 9, background: sec("sent") }} /> داخل السعودية <b style={{ color: C.text }}>{pct(inside)}</b></span>
                  <span className="flex items-center gap-1.5"><i style={{ width: 9, height: 9, borderRadius: 9, background: sec("users") }} /> خارجها <b style={{ color: C.text }}>{pct(outside)}</b></span>
                </div>
              </div>
            )}
            <BarList rows={d.country} meta={countryOf} empty={none} />
          </Panel>
          <Panel title="من أين جاؤوا" note="الجهة التي أوصلت الزائر إلى الموقع."><BarList rows={d.source} meta={sourceOf} empty={none} /></Panel>
          <Panel title="الأجهزة"><BarList rows={d.device} meta={(k) => DEVICE[k] || DEVICE.other} empty={none} /></Panel>
          <Panel title="نظام الجهاز"><BarList rows={d.os} meta={(k) => OS[k] || OS.other} empty={none} /></Panel>
          <Panel title="طريقة الفتح" note="تطبيقا المتجر لا يدخلان في هذه الأعداد."><BarList rows={d.opened} meta={(k) => OPENED[k] || OPENED.browser} empty={none} /></Panel>
        </div>
      </div>
      <ShareLinks />
    </div>
  );
}

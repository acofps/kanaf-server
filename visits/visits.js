import express from "express";
import rateLimit from "express-rate-limit";
import { query, withTransaction } from "../db/pool.js";
import { requireAdminAuth, requirePermission, fail } from "../admin/middleware.js";
import { serverError } from "../ops/http-errors.js";
import { LEGAL_ORIGINS } from "../admin/site-front.js";
import { riyadhDay } from "../assistant/daily-cap.js";
import { PAGES, isBot, deviceOf, countryOf, sourceOf } from "./classify.js";

/* ============================================================
   زوار الموقع — KANAF-ORD-0061

   المتصفّح يرسل نبضة عند فتح الموقع، وعند تغيير القسم، وكل دقيقة ما دامت الصفحة ظاهرة. «الآن» = من وصلت
   نبضته خلال آخر دقيقتين. لا حساب ولا بريد ولا عنوان IP يُحفظ، والمعرّف عشوائي ويتبدّل كل يوم؛ فالزائر
   يُعدّ مرة واحدة في اليوم، ولا يُعرف إن كان هو نفسه أمس. وتطبيقا المتجر لا يرسلان شيئاً.
   ============================================================ */
export const ONLINE_SECONDS = 120;
export const KEEP_DAYS = 180;
const MAX_GAP = 90; // نبضتان متباعدتان أكثر من هذا ليستا تصفّحاً متصلاً

export async function recordVisit({ vid, page, device, os, opened, country, source }, now = new Date()) {
  const day = riyadhDay(now); const hour = (now.getUTCHours() + 3) % 24;
  await withTransaction(async (c) => {
    const ins = await c.query(
      `INSERT INTO site_visitors (day, vid, first_seen, last_seen, page, device, os, opened, country, source)
       VALUES ($1,$2,$3,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING RETURNING 1`, [day, vid, now, page, device, os, opened, country, source]);
    let newHour = true, newPage = true;
    if (!ins.rowCount) {
      const { rows: [p] } = await c.query(`SELECT last_seen, page, source FROM site_visitors WHERE day=$1 AND vid=$2 FOR UPDATE`, [day, vid]);
      const gap = Math.max(0, Math.round((now - p.last_seen) / 1000));
      newHour = Math.floor(p.last_seen / 3_600_000) !== Math.floor(now / 3_600_000) && now > p.last_seen;
      newPage = p.page !== page;
      await c.query(
        `UPDATE site_visitors SET last_seen = GREATEST(last_seen, $3), page = $4, active_seconds = active_seconds + $5,
                source = CASE WHEN source = 'direct' THEN $6 ELSE source END WHERE day=$1 AND vid=$2`,
        [day, vid, now, page, gap <= MAX_GAP ? gap : 0, source]);
    }
    if (newHour) await c.query(`INSERT INTO site_visit_hours VALUES ($1,$2,1) ON CONFLICT (day, hour) DO UPDATE SET visitors = site_visit_hours.visitors + 1`, [day, hour]);
    if (newPage) await c.query(`INSERT INTO site_page_views VALUES ($1,$2,1) ON CONFLICT (day, page) DO UPDATE SET views = site_page_views.views + 1`, [day, page]);
  });
}

/* ---------- النبضة: عامة بلا مصادقة ولا كعكة، ومن أصول الموقع وحدها ---------- */
export const publicVisitRouter = express.Router();
const devOrigin = (o) => process.env.NODE_ENV !== "production" && /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(o || "");
const cors = (req, res, next) => {
  const o = req.headers.origin;
  res.setHeader("Vary", "Origin"); res.setHeader("Cache-Control", "no-store");
  if (!LEGAL_ORIGINS.includes(o) && !devOrigin(o)) return res.status(403).json({ error: "forbidden_origin" });
  res.setHeader("Access-Control-Allow-Origin", o);
  if (req.method === "OPTIONS") {
    res.setHeader("Access-Control-Allow-Methods", "POST"); res.setHeader("Access-Control-Allow-Headers", "Content-Type"); res.setHeader("Access-Control-Max-Age", "86400");
    return res.status(204).end();
  }
  next();
};
/* 300 في الدقيقة لكل عنوان: شبكات الجوال تجمع زواراً كثيرين خلف عنوان واحد. والعنوان لا يغادر عدّاد الحدّ. */
publicVisitRouter.all("/visit", cors, rateLimit({ windowMs: 60_000, max: 300, standardHeaders: true, legacyHeaders: false, message: { error: "rate_limited" } }), async (req, res) => {
  if (req.method !== "POST") { res.setHeader("Allow", "POST"); return res.status(405).json({ error: "method_not_allowed" }); }
  const b = req.body || {}; const ua = String(req.headers["user-agent"] || "");
  if (!/^[a-f0-9]{32}$/.test(b.id || "") || !PAGES.includes(b.page)) return res.status(400).json({ error: "invalid_visit" });
  if (isBot(ua)) return res.status(204).end();
  try {
    await recordVisit({
      vid: b.id, page: b.page, ...deviceOf(ua, Number(b.touch) || 0), opened: b.installed === true ? "installed" : "browser",
      country: countryOf(req.headers["cf-ipcountry"], typeof b.tz === "string" ? b.tz : ""),
      source: sourceOf({ utm: b.utm, click: b.click, referrer: b.ref, ua }),
    });
    res.status(204).end();
  } catch (err) { serverError(res, err, "public/visit", req, { status: 503, body: { error: "temporarily_unavailable" } }); }
});

/* ---------- اللوحة ---------- */
export const visitsAdminRouter = express.Router();
const online = `last_seen > now() - interval '${ONLINE_SECONDS} seconds'`;

async function liveCounts() {
  const { rows: [r] } = await query(
    `SELECT (SELECT count(*)::int FROM site_visitors WHERE ${online}) AS now,
            (SELECT count(*)::int FROM site_visitors WHERE day = $1::date) AS today,
            (SELECT count(*)::int FROM site_visitors WHERE day = $1::date - 1) AS yesterday,
            (SELECT to_char(min(day), 'YYYY-MM-DD') FROM site_visitors) AS since`, [riyadhDay()]);
  return { ...r, at: new Date().toISOString(), onlineSeconds: ONLINE_SECONDS };
}
visitsAdminRouter.get("/visitors/live", requireAdminAuth, requirePermission("overview:view"), async (req, res) => {
  try { res.setHeader("Cache-Control", "no-store"); res.json(await liveCounts()); } catch (err) { fail(res, err, "admin/visitors:live", req); }
});

const PERIOD_DAYS = { now: 1, today: 1, 7: 7, 30: 30, 90: 90 };
visitsAdminRouter.get("/visitors", requireAdminAuth, requirePermission("overview:view"), async (req, res) => {
  try {
    const period = Object.hasOwn(PERIOD_DAYS, req.query.period) ? req.query.period : "7";
    const days = PERIOD_DAYS[period]; const today = riyadhDay(); const trendDays = Math.max(days, 7);
    const where = period === "now" ? online : `day > $1::date - $2::int`;
    const args = period === "now" ? [] : [today, days];
    const by = (col) => query(`SELECT ${col} AS key, count(*)::int AS n FROM site_visitors WHERE ${where} GROUP BY 1 ORDER BY 2 DESC, 1`, args).then((r) => r.rows);
    const [live, sum, device, os, country, source, opened, pages, daily, hours] = await Promise.all([
      liveCounts(),
      query(`SELECT count(*)::int AS visitors, COALESCE(round(avg(active_seconds)), 0)::int AS avg_seconds FROM site_visitors WHERE ${where}`, args).then((r) => r.rows[0]),
      by("device"), by("os"), by("country"), by("source"), by("opened"),
      period === "now" ? by("page") : query(`SELECT page AS key, sum(views)::int AS n FROM site_page_views WHERE day > $1::date - $2::int GROUP BY 1 ORDER BY 2 DESC, 1`, args).then((r) => r.rows),
      query(`SELECT to_char(g.d, 'YYYY-MM-DD') AS day, (SELECT count(*)::int FROM site_visitors v WHERE v.day = g.d) AS visitors
               FROM (SELECT ($1::date - n) AS d FROM generate_series(0, $2::int - 1) n) g ORDER BY g.d`, [today, trendDays]).then((r) => r.rows),
      query(`SELECT g.h AS hour, COALESCE((SELECT sum(visitors)::int FROM site_visit_hours s WHERE s.hour = g.h AND s.day > $1::date - $2::int), 0) AS visitors
               FROM generate_series(0, 23) g(h) ORDER BY g.h`, [today, days]).then((r) => r.rows),
    ]);
    res.setHeader("Cache-Control", "no-store");
    res.json({ period, live, visitors: sum.visitors, avgSeconds: sum.avg_seconds, device, os, country, source, opened, pages, daily, hours });
  } catch (err) { fail(res, err, "admin/visitors", req); }
});

/* ---------- الحذف بعد المدة المعلنة في سياسة الخصوصية ---------- */
export async function purgeOldVisits() {
  for (const t of ["site_visitors", "site_visit_hours", "site_page_views"]) await query(`DELETE FROM ${t} WHERE day <= $1::date - $2::int`, [riyadhDay(), KEEP_DAYS]);
}
export function startVisitsPurge(everyMs = 6 * 3_600_000) {
  const run = () => purgeOldVisits().catch((err) => console.error("[visits] فشل الحذف:", err?.code || err?.message));
  run(); const t = setInterval(run, everyMs); t.unref(); return t;
}

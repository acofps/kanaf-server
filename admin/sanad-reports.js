import express from "express";
import { query } from "../db/pool.js";
import { requireAdminAuth, requirePermission, requireUuidParam, requireReasonAndLog, logAdminAction, fail } from "./middleware.js";
import { readPaging } from "./filters.js";

/* ============================================================
   بلاغات سند — KANAF-ORD-0042 §2 (AP-3)

   القراءة للمالك وحده (sanad_reports:view — ليست في أي دور غير المالك). وتظهر
   في القائمة الجانبية «بلاغات سند» تحت «المتابعة» بشارة عدد ما لم يُراجَع.

   يعرض نصّ الجواب المبلَّغ عنه ووقته وحالته. لا يعرض صاحب البلاغ: المراجع يحكم
   على جواب سند لا على من تلقّاه. وفتح القائمة قراءةٌ لنصّ في محادثة مستخدم، فيُسجَّل
   في سجل الوصول (requireReasonAndLog بسبب تلقائي)، كعرض البيانات الحسّاسة.
   ============================================================ */
export const sanadReportsAdminRouter = express.Router();

// GET /admin/sanad-reports/summary — العدد وحده للشارة (لا نصّ، فلا سجل وصول)
sanadReportsAdminRouter.get("/sanad-reports/summary", requireAdminAuth, requirePermission("sanad_reports:view"), async (req, res) => {
  try {
    const { rows: [{ open }] } = await query(`SELECT count(*)::int AS open FROM sanad_safety_reports WHERE reviewed_at IS NULL`);
    res.json({ open });
  } catch (err) { return fail(res, err, "admin/sanad-reports:summary", req); }
});

// GET /admin/sanad-reports?status=open|reviewed|all&page=
sanadReportsAdminRouter.get("/sanad-reports", requireAdminAuth, requirePermission("sanad_reports:view"),
  requireReasonAndLog("view_sanad_reports", { resolveTargetUserId: () => null }),
  async (req, res) => {
    try {
      const { page, pageSize, offset } = readPaging(req, { defaultSize: 30, maxSize: 100 });
      const where = { all: "", reviewed: "WHERE reviewed_at IS NOT NULL" }[String(req.query.status)] ?? "WHERE reviewed_at IS NULL";
      const { rows: [{ total }] } = await query(`SELECT count(*)::int AS total FROM sanad_safety_reports ${where}`);
      const { rows: [counts] } = await query(
        `SELECT count(*)::int AS all, count(*) FILTER (WHERE reviewed_at IS NULL)::int AS open,
                count(*) FILTER (WHERE reviewed_at IS NOT NULL)::int AS reviewed FROM sanad_safety_reports`);
      const { rows } = await query(
        `SELECT s.id, s.reply_text, s.created_at, s.reviewed_at, a.name AS reviewed_by_name
           FROM (SELECT * FROM sanad_safety_reports ${where}) s LEFT JOIN admin_users a ON a.id = s.reviewed_by
          ORDER BY (s.reviewed_at IS NOT NULL), s.created_at DESC, s.id LIMIT $1 OFFSET $2`, [pageSize, offset]);
      res.json({ reports: rows, open: counts.open, counts, page, pageSize, total, totalPages: Math.max(1, Math.ceil(total / pageSize)) });
    } catch (err) { return fail(res, err, "admin/sanad-reports", req); }
  });

// POST /admin/sanad-reports/:id/review — «رُوجع». يُسجَّل في سجل الإجراءات بلا نصّ الجواب.
sanadReportsAdminRouter.post("/sanad-reports/:id/review", requireAdminAuth, requirePermission("sanad_reports:view"), requireUuidParam("id"), async (req, res) => {
  const reason = String(req.body?.reason || req.query?.reason || "").trim();
  if (!reason) return res.status(400).json({ error: "reason_required" });
  try {
    const { rows } = await query(
      `UPDATE sanad_safety_reports SET reviewed_at = now(), reviewed_by = $2
        WHERE id = $1 AND reviewed_at IS NULL RETURNING id`, [req.params.id, req.admin.id]);
    if (!rows[0]) {
      const { rows: ex } = await query(`SELECT 1 FROM sanad_safety_reports WHERE id = $1`, [req.params.id]);
      return ex[0] ? res.json({ ok: true, already: true }) : res.status(404).json({ error: "not_found" });
    }
    await logAdminAction({ adminUserId: req.admin.id, action: "sanad_report_reviewed", entity: "sanad_safety_report", entityId: req.params.id, reason, ipAddress: req.ip });
    res.json({ ok: true });
  } catch (err) { return fail(res, err, "admin/sanad-reports:review", req); }
});

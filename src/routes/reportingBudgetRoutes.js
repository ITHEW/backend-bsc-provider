import express from 'express';
import { requireJwtAuth } from '../middleware/jwtAuth.js';
import { attachBscScope, createRequireFinanceManageAccess } from '../services/accessScopeService.js';
import {
  cancelAdjustment,
  createAdjustment,
  createNonRegularRequest,
  getBudgetContext,
  getCoaTransactionDetails,
  getDepartmentLkComparison,
  getFinanceFullLkComparison,
  listAdjustments,
  listNonRegularRequests,
  reviewAdjustment,
  reviewNonRegularRequest,
  updateNonRegularRequest,
} from '../services/reportingBudgetService.js';

const router = express.Router();
const requireFinanceManageAccess = createRequireFinanceManageAccess(
  'Akses ditolak: hanya departemen Finance (F&A) atau admin berwenang yang dapat mengakses fitur LK Finance & Approval Budget.',
);

router.use(requireJwtAuth);
router.use(attachBscScope);

// Context (user dept, finance flag, scoped CoA list with current budget)
router.get('/context', async (req, res, next) => {
  try {
    const data = await getBudgetContext(req, {
      year: req.query.year,
      month: req.query.month,
      deptCode: req.query.dept_code || null,
    });
    res.json({ status: true, data });
  } catch (err) {
    next(err);
  }
});

// Perbandingan LK Proyeksi vs Actual — Khusus Akun Departemen yang Login
router.get('/lk/department', async (req, res, next) => {
  try {
    const data = await getDepartmentLkComparison(req, {
      year: req.query.year,
      month: req.query.month,
      deptCode: req.query.dept_code || null,
      search: req.query.search || '',
      forceRefresh: String(req.query.refresh || '') === '1',
    });
    res.json({ status: true, data });
  } catch (err) {
    next(err);
  }
});

// Detail Histori Transaksi per CoA (Lazy-load Product / Label & Vendor dari Odoo)
router.get('/lk/coa-transactions', async (req, res, next) => {
  try {
    const data = await getCoaTransactionDetails(req, {
      year: req.query.year,
      month: req.query.month,
      deptCode: req.query.dept_code || '',
      coaCode: req.query.coa_code || '',
    });
    res.json({ status: true, data });
  } catch (err) {
    next(err);
  }
});

// Perbandingan LK Proyeksi vs Actual Lengkap — Khusus Finance Accounting & Tax (F&A)
router.get('/lk/finance', requireFinanceManageAccess, async (req, res, next) => {
  try {
    const data = await getFinanceFullLkComparison(req, {
      year: req.query.year,
      month: req.query.month,
      deptFilter: req.query.dept || 'ALL',
      search: req.query.search || '',
      forceRefresh: String(req.query.refresh || '') === '1',
    });
    res.json({ status: true, data });
  } catch (err) {
    next(err);
  }
});

// Top Up & Alih Budget
router.get('/adjustments', async (req, res, next) => {
  try {
    const data = await listAdjustments(req, {
      type: req.query.type || 'ALL',
      status: req.query.status || 'ALL',
      year: req.query.year || null,
      period: req.query.period || '',
      deptCode: req.query.dept_code || 'ALL',
      scope: req.query.scope || 'mine',
    });
    res.json({ status: true, data });
  } catch (err) {
    next(err);
  }
});

router.post('/adjustments', async (req, res, next) => {
  try {
    const data = await createAdjustment(req.body || {}, req);
    res.status(201).json({
      status: true,
      message:
        data.adjustment_type === 'TOP_UP'
          ? `Pengajuan Top Up Budget ${data.request_no} berhasil dikirim ke Finance.`
          : `Pengajuan Alih Budget ${data.request_no} berhasil dikirim ke Finance.`,
      data,
    });
  } catch (err) {
    next(err);
  }
});

router.post('/adjustments/:id/cancel', async (req, res, next) => {
  try {
    const data = await cancelAdjustment(req.params.id, req);
    res.json({ status: true, message: `Pengajuan ${data.request_no} dibatalkan.`, data });
  } catch (err) {
    next(err);
  }
});

router.post('/adjustments/:id/review', requireFinanceManageAccess, async (req, res, next) => {
  try {
    const data = await reviewAdjustment(req.params.id, req.body || {}, req);
    res.json({
      status: true,
      message:
        data.status === 'APPROVED'
          ? `Pengajuan ${data.request_no} telah disetujui.`
          : `Pengajuan ${data.request_no} telah ditolak.`,
      data,
    });
  } catch (err) {
    next(err);
  }
});

// Menu Request Pengeluaran Non-Reguler Bulan Depan
router.get('/non-regular-requests', async (req, res, next) => {
  try {
    const data = await listNonRegularRequests(req, {
      targetPeriod: req.query.target_period || '',
      status: req.query.status || 'ALL',
      urgency: req.query.urgency || 'ALL',
      deptCode: req.query.dept_code || 'ALL',
      search: req.query.search || '',
    });
    res.json({ status: true, data });
  } catch (err) {
    next(err);
  }
});

router.post('/non-regular-requests', async (req, res, next) => {
  try {
    const data = await createNonRegularRequest(req.body || {}, req);
    res.status(201).json({
      status: true,
      message: `Request pengeluaran non-reguler ${data.request_no} berhasil dikirim ke Finance.`,
      data,
    });
  } catch (err) {
    next(err);
  }
});

router.put('/non-regular-requests/:id', async (req, res, next) => {
  try {
    const data = await updateNonRegularRequest(req.params.id, req.body || {}, req);
    res.json({ status: true, message: `Request ${data.request_no} berhasil diperbarui.`, data });
  } catch (err) {
    next(err);
  }
});

router.post('/non-regular-requests/:id/review', requireFinanceManageAccess, async (req, res, next) => {
  try {
    const data = await reviewNonRegularRequest(req.params.id, req.body || {}, req);
    res.json({
      status: true,
      message: `Status tindak lanjut Finance untuk ${data.request_no} diperbarui.`,
      data,
    });
  } catch (err) {
    next(err);
  }
});

export default router;

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import jwt from 'jsonwebtoken';
import dotenv from 'dotenv';
import app from '../src/app.js';
import pool from '../src/db/pool.js';

dotenv.config();

let server;
let baseUrl;

const TEST_YEAR = 2097;
const TEST_PERIOD = '2097-11';
const TEST_NEXT_PERIOD = '2097-12';

function makeToken(payload) {
  return jwt.sign(payload, process.env.JWT_SECRET, { expiresIn: '1h' });
}

test.before(async () => {
  await new Promise((resolve) => {
    server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
});

test.after(async () => {
  await pool.query('DELETE FROM budget_adjustments WHERE fiscal_year = ?', [TEST_YEAR]);
  await pool.query('DELETE FROM budget_non_regular_requests WHERE target_period IN (?, ?)', [
    TEST_PERIOD,
    TEST_NEXT_PERIOD,
  ]);
  await pool.query(
    "DELETE FROM audit_logs WHERE entity_type = 'REPORTING_BUDGET' AND period IN (?, ?)",
    [TEST_PERIOD, TEST_NEXT_PERIOD],
  );
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  await pool.end();
});

test('reporting-budget enforces department vs Finance access and runs full Top Up, Alih Budget, Approval, and Non-Regular Request lifecycle', async () => {
  const prodToken = makeToken({ username: 'prod.mgr', group: 5, dept_code: 'PROD' });
  const financeToken = makeToken({ username: 'fa.mgr', group: 7, dept_code: 'F&A' });

  // 1. Non-Finance is blocked from /lk/finance (403)
  const lkFinDenied = await fetch(`${baseUrl}/api/reporting-budget/lk/finance?year=${TEST_YEAR}`, {
    headers: { Authorization: `Bearer ${prodToken}` },
  });
  assert.equal(lkFinDenied.status, 403);

  // 2. Finance can access /lk/finance (200)
  const lkFinOk = await fetch(`${baseUrl}/api/reporting-budget/lk/finance?year=${TEST_YEAR}`, {
    headers: { Authorization: `Bearer ${financeToken}` },
  });
  assert.equal(lkFinOk.status, 200);

  // 3. PROD can submit Top Up Budget
  const topupRes = await fetch(`${baseUrl}/api/reporting-budget/adjustments`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${prodToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      adjustment_type: 'TOP_UP',
      period: TEST_PERIOD,
      target_coa_code: '51100411',
      target_coa_name: 'Biaya Gas Produksi',
      amount_idr: 15000000,
      reason: 'Kenaikan kebutuhan gas untuk lonjakan order batch akhir tahun',
    }),
  });
  assert.equal(topupRes.status, 201);
  const topupJson = await topupRes.json();
  const topupId = topupJson.data.id;
  assert.equal(topupJson.data.dept_code, 'PROD');
  assert.equal(topupJson.data.status, 'PENDING');

  // 4. Non-Finance cannot approve Top Up (403)
  const approveDenied = await fetch(
    `${baseUrl}/api/reporting-budget/adjustments/${topupId}/review`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${prodToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ decision: 'APPROVED' }),
    },
  );
  assert.equal(approveDenied.status, 403);

  // 5. Finance approves Top Up
  const approveOk = await fetch(
    `${baseUrl}/api/reporting-budget/adjustments/${topupId}/review`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${financeToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ decision: 'APPROVED', review_notes: 'Disetujui sesuai evaluasi produksi' }),
    },
  );
  assert.equal(approveOk.status, 200);
  const approvedJson = await approveOk.json();
  assert.equal(approvedJson.data.status, 'APPROVED');

  // 6. PROD cross-department Alih Budget is blocked (400)
  const crossTransfer = await fetch(`${baseUrl}/api/reporting-budget/adjustments`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${prodToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      adjustment_type: 'TRANSFER',
      period: TEST_PERIOD,
      target_dept_code: 'ENG',
      source_coa_code: '51100200',
      target_coa_code: '51100411',
      amount_idr: 3000000,
      reason: 'Uji lintas departemen',
    }),
  });
  assert.equal(crossTransfer.status, 400);

  // 7. PROD same-department Alih Budget succeeds (using PROD's context accounts or same-dept accounts)
  const ctxRes = await fetch(`${baseUrl}/api/reporting-budget/context?year=${TEST_YEAR}`, {
    headers: { Authorization: `Bearer ${prodToken}` },
  });
  const ctxJson = await ctxRes.json();
  const prodCoas = ctxJson.data.dept_accounts;
  if (prodCoas.length >= 2) {
    const transferOk = await fetch(`${baseUrl}/api/reporting-budget/adjustments`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${prodToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        adjustment_type: 'TRANSFER',
        period: TEST_PERIOD,
        source_coa_code: prodCoas[0].coa_code,
        source_coa_name: prodCoas[0].coa_name,
        target_coa_code: prodCoas[1].coa_code,
        target_coa_name: prodCoas[1].coa_name,
        amount_idr: 2500000,
        reason: 'Realokasi internal departemen produksi',
      }),
    });
    assert.equal(transferOk.status, 201);
  }

  // 8. Non-Regular Expense Request lifecycle (PROD creates -> Finance reviews as PLANNED)
  const reqCreate = await fetch(`${baseUrl}/api/reporting-budget/non-regular-requests`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${prodToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      target_period: TEST_NEXT_PERIOD,
      title: 'Overhaul Mesin Ekstraksi Line 2',
      category: 'MAINTENANCE_MESIN',
      estimated_amount_idr: 45000000,
      urgency: 'HIGH',
      description: 'Penggantian seal & kalibrasi boiler wajib sebelum produksi bulan depan.',
    }),
  });
  assert.equal(reqCreate.status, 201);
  const reqJson = await reqCreate.json();
  assert.equal(reqJson.data.status, 'SUBMITTED');

  const reqReview = await fetch(
    `${baseUrl}/api/reporting-budget/non-regular-requests/${reqJson.data.id}/review`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${financeToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        status: 'PLANNED',
        finance_notes: 'Dialokasikan pada rencana cashflow minggu ke-2.',
      }),
    },
  );
  assert.equal(reqReview.status, 200);
  const reqRevJson = await reqReview.json();
  assert.equal(reqRevJson.data.status, 'PLANNED');
});

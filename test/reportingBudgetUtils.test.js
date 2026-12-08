import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildLkComparisonRows,
  computeApprovedAdjustmentImpact,
  generateRequestNo,
  nextMonthPeriod,
  resolveAccountAllocations,
  validateSameDepartmentTransfer,
} from '../src/services/reportingBudgetUtils.js';

test('validateSameDepartmentTransfer strictly blocks cross-department and same-account transfers', () => {
  const allowedProdCoas = new Set(['51100200', '51100411']);

  // Cross-department rejected
  const crossDept = validateSameDepartmentTransfer({
    requesterDeptCode: 'PROD',
    requestedDeptCode: 'ENG',
    sourceCoaCode: '51100200',
    targetCoaCode: '51100411',
    amountIdr: 5000000,
    allowedDeptCoaCodes: allowedProdCoas,
  });
  assert.equal(crossDept.ok, false);
  assert.match(crossDept.message, /lintas departemen/i);

  // Source CoA outside requester's dept rejected
  const foreignCoa = validateSameDepartmentTransfer({
    requesterDeptCode: 'PROD',
    sourceCoaCode: '61100121', // belongs to HX, not PROD
    targetCoaCode: '51100411',
    amountIdr: 5000000,
    allowedDeptCoaCodes: allowedProdCoas,
  });
  assert.equal(foreignCoa.ok, false);
  assert.match(foreignCoa.message, /bukan bagian dari akun budget departemen PROD/i);

  // Same account rejected
  const sameCoa = validateSameDepartmentTransfer({
    requesterDeptCode: 'PROD',
    sourceCoaCode: '51100200',
    targetCoaCode: '51100200',
    amountIdr: 5000000,
    allowedDeptCoaCodes: allowedProdCoas,
  });
  assert.equal(sameCoa.ok, false);

  // Valid same-department transfer passes
  const valid = validateSameDepartmentTransfer({
    requesterDeptCode: 'PROD',
    sourceCoaCode: '51100200',
    targetCoaCode: '51100411',
    amountIdr: 2500000,
    allowedDeptCoaCodes: allowedProdCoas,
  });
  assert.equal(valid.ok, true);
  assert.equal(valid.dept_code, 'PROD');
});

test('computeApprovedAdjustmentImpact and buildLkComparisonRows calculate effective projection and variance accurately', () => {
  const adjustments = [
    {
      adjustment_type: 'TOP_UP',
      dept_code: 'PROD',
      fiscal_year: 2026,
      period: '2026-10',
      target_coa_code: '51100411',
      amount_idr: 10000000,
      status: 'APPROVED',
    },
    {
      adjustment_type: 'TRANSFER',
      dept_code: 'PROD',
      fiscal_year: 2026,
      period: '2026-10',
      source_coa_code: '51100200',
      target_coa_code: '51100411',
      amount_idr: 5000000,
      status: 'APPROVED',
    },
    {
      // Pending should be ignored
      adjustment_type: 'TOP_UP',
      dept_code: 'PROD',
      fiscal_year: 2026,
      period: '2026-10',
      target_coa_code: '51100411',
      amount_idr: 99000000,
      status: 'PENDING',
    },
  ];

  const impact = computeApprovedAdjustmentImpact(adjustments, {
    deptCode: 'PROD',
    year: 2026,
    month: 10,
  });

  const accounts = [
    {
      coa_code: '51100200',
      coa_name: 'Biaya Tenaga Kerja Langsung',
      account_group: 'HPP',
      monthly_projection: Array.from({ length: 12 }, () => 40000000),
      allocations: resolveAccountAllocations(null, { owner_depts_json: JSON.stringify(['PROD']) }),
    },
    {
      coa_code: '51100411',
      coa_name: 'Biaya Gas & Energi Produksi',
      account_group: 'HPP',
      monthly_projection: Array.from({ length: 12 }, () => 20000000),
      allocations: resolveAccountAllocations(null, { owner_depts_json: JSON.stringify(['PROD']) }),
    },
    {
      coa_code: '61100121',
      coa_name: 'Biaya Training Karyawan',
      account_group: 'Opex',
      monthly_projection: Array.from({ length: 12 }, () => 15000000),
      allocations: resolveAccountAllocations(null, { owner_depts_json: JSON.stringify(['HX']) }),
    },
  ];

  const actualByCoa = new Map([
    ['51100200', 30000000],
    ['51100411', 36000000],
    ['61100121', 5000000],
  ]);

  const deptLk = buildLkComparisonRows({
    accounts,
    actualByCoa,
    adjustmentImpact: impact,
    month: 10,
    deptCode: 'PROD',
  });

  // Only PROD's 2 accounts appear (HX is excluded!)
  assert.equal(deptLk.rows.length, 2);

  const labor = deptLk.rows.find((r) => r.coa_code === '51100200');
  // Base 40M - 5M transfer_out = 35M effective; Actual 30M => variance +5M (FAVORABLE)
  assert.equal(labor.effective_projection, 35000000);
  assert.equal(labor.variance_idr, 5000000);
  assert.equal(labor.status, 'WARNING'); // 30/35 = 85.7% >= 85%

  const gas = deptLk.rows.find((r) => r.coa_code === '51100411');
  // Base 20M + 10M topup + 5M transfer_in = 35M effective; Actual 36M => variance -1M (OVER_BUDGET)
  assert.equal(gas.effective_projection, 35000000);
  assert.equal(gas.variance_idr, -1000000);
  assert.equal(gas.status, 'OVER_BUDGET');
});

test('nextMonthPeriod and generateRequestNo format cleanly across year boundary', () => {
  assert.equal(nextMonthPeriod(new Date(Date.UTC(2026, 11, 8))), '2027-01');
  assert.equal(generateRequestNo('TU', '2026-12', 7), 'TU-202612-0007');
  assert.equal(generateRequestNo('NR', '2027-01', 12), 'NR-202701-0012');
});

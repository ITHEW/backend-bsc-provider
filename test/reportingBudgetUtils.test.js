import test from 'node:test';
import assert from 'node:assert/strict';
import {
  aggregateLedgerByDepartment,
  buildLkComparisonRows,
  classifyAccountType,
  computeApprovedAdjustmentImpact,
  enrichTransactionsWithOdooLines,
  extractLedgerDepartmentCode,
  extractLedgerRowYearMonth,
  generateRequestNo,
  nextMonthPeriod,
  resolveAccountAllocations,
  resolveBudgetPeriodStatus,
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

test('extractLedgerDepartmentCode and extractLedgerRowYearMonth normalize Odoo Analytic rows accurately', () => {
  assert.equal(
    extractLedgerDepartmentCode({
      department_name: 'Finance & Accounting Dept / Biaya Kirim Dokumen',
      account_name: 'Biaya Kirim Dokumen',
    }),
    'F&A',
  );
  assert.equal(
    extractLedgerDepartmentCode({
      department_name: 'Engineering Dept / Biaya Listrik Produksi',
      account_name: 'Biaya Listrik Produksi',
    }),
    'ENG',
  );
  assert.equal(
    extractLedgerDepartmentCode({
      department_name: 'Purchase & Sales Dept',
      account_name: 'Biaya Kirim Dokumen',
    }),
    'PROC',
  );
  assert.equal(
    extractLedgerDepartmentCode({ department_name: 'Tanpa Departemen' }),
    '__UNMAPPED__',
  );

  // Explicit date
  assert.deepEqual(extractLedgerRowYearMonth({ date: '2026-02-17' }), { year: 2026, month: 2 });
  // Fallback from BILL/YYYY/MM/... when date is missing
  assert.deepEqual(extractLedgerRowYearMonth({ date: '', bill_number: 'BILL/2026/02/0075' }), {
    year: 2026,
    month: 2,
  });
});

test('aggregateLedgerByDepartment and buildLkComparisonRows use real Analytic Distribution without pro-rata splitting', () => {
  // Scenario: 63110017 Biaya Kirim Dokumen owned by 10 depts; Feb bills Rp 46.000 belong ONLY to GA (not F&A!)
  const ledgerPayload = {
    success: true,
    data: {
      rows: [
        {
          department_name: 'General Affair Dept / Biaya Kirim Dokumen',
          account_code: '63110017',
          account_name: 'Biaya Kirim Dokumen',
          date: '2026-02-17',
          bill_number: 'BILL/2026/02/0075',
          subtotal: 18000,
        },
        {
          department_name: 'General Affair Dept / Biaya Kirim Dokumen',
          account_code: '63110017',
          account_name: 'Biaya Kirim Dokumen',
          date: '',
          bill_number: 'BILL/2026/02/0124',
          subtotal: 28000,
        },
        {
          // January bill should be excluded when filtering month=2
          department_name: 'Finance & Accounting Dept / Biaya Kirim Dokumen',
          account_code: '63110017',
          account_name: 'Biaya Kirim Dokumen',
          date: '2026-01-20',
          bill_number: 'BILL/2026/01/0010',
          subtotal: 28000,
        },
      ],
    },
  };

  const accounts = [
    {
      coa_code: '63110017',
      coa_name: 'Biaya Kirim Dokumen',
      account_group: 'Operating Expenses',
      monthly_projection: Array.from({ length: 12 }, () => 1000000),
      allocations: resolveAccountAllocations(null, {
        owner_depts_json: JSON.stringify(['MR', 'GA', 'HX', 'F&A', 'QR&D', 'PROD', 'ENG', 'PROC', 'SC', 'BOD']),
      }),
    },
  ];

  const byDeptFeb = aggregateLedgerByDepartment(ledgerPayload, { year: 2026, month: 2 });

  // F&A has ZERO actual bills in Feb -> must show Rp 0 (NOT Rp 4.600 pro-rata!)
  const faLk = buildLkComparisonRows({
    accounts,
    actualByCoaOverride: byDeptFeb.get('F&A') || new Map(),
    adjustmentImpact: new Map(),
    month: 2,
    deptCode: 'F&A',
  });
  const faDoc = faLk.rows.find((r) => r.coa_code === '63110017');
  assert.equal(faDoc.actual_amount, 0);
  assert.equal(faDoc.transaction_count, 0);
  assert.equal(faDoc.transactions.length, 0);

  // GA actually paid the Rp 46.000 bills in Feb -> gets full Rp 46.000 and 2 transaction lines
  const gaLk = buildLkComparisonRows({
    accounts,
    actualByCoaOverride: byDeptFeb.get('GA') || new Map(),
    adjustmentImpact: new Map(),
    month: 2,
    deptCode: 'GA',
  });
  const gaDoc = gaLk.rows.find((r) => r.coa_code === '63110017');
  assert.equal(gaDoc.actual_amount, 46000);
  assert.equal(gaDoc.transaction_count, 2);
  assert.equal(gaDoc.transactions.length, 2);
  const billNumbers = gaDoc.transactions.map((t) => t.bill_number).sort();
  assert.deepEqual(billNumbers, ['BILL/2026/02/0075', 'BILL/2026/02/0124']);
});

test('resolveAccountAllocations reads department_allocations and skips coa_master fallback when allowMasterFallback is false', () => {
  const pnlAccountWithDeptAllocs = {
    account_code: '63110012',
    account_name: 'Biaya Alat Tulis Kantor',
    projected_months: Array(12).fill(1000000),
    department_allocations: [
      {
        department_code: 'GA',
        department_name: 'General Affair',
        allocation_percent: 20,
        monthly_values: Array(12).fill(200000),
      },
      {
        department_code: 'FAT',
        department_name: 'Finance, Accounting & Tax',
        allocation_percent: 30,
        monthly_values: Array(12).fill(300000),
      },
    ],
  };

  const allocs = resolveAccountAllocations(pnlAccountWithDeptAllocs, null, {
    allowMasterFallback: false,
  });
  assert.equal(allocs.length, 2);
  assert.equal(allocs[0].dept_code, 'GA');
  assert.equal(allocs[0].allocation_percent, 20);
  assert.equal(allocs[1].dept_code, 'F&A');
  assert.equal(allocs[1].allocation_percent, 30);

  // Corporate CoA without department_allocations must NOT leak to Supply Chain via coa_master fallback
  const corporateSalaryCoa = {
    account_code: '61100102',
    account_name: 'Gaji Pokok Karyawan',
    projected_months: Array(12).fill(50000000),
    department_allocations: [],
  };
  const masterWithSc = { owner_depts_json: JSON.stringify(['HX', 'SC', 'GA', 'F&A']) };
  const strictAllocs = resolveAccountAllocations(corporateSalaryCoa, masterWithSc, {
    allowMasterFallback: false,
  });
  assert.deepEqual(strictAllocs, []);
});

test('aggregateLedgerByDepartment strictly uses Accounting Date (account.move.date) and ignores Bill Date (invoice_date)', () => {
  // Bill Date in January (2026-01-30), Accounting Date in February (2026-02-03) -> MUST be counted in February!
  const ledgerPayload = {
    data: {
      rows: [
        {
          bill_id: 9001,
          bill_number: 'BILL/2026/01/0999',
          invoice_date: '2026-01-30',
          date: '', // ledger-summary omitted date -> enriched from /accounting/ledger (account.move.date)
          department_name: 'Finance & Accounting Dept / Biaya Kirim Dokumen',
          account_code: '63110017',
          account_name: 'Biaya Kirim Dokumen',
          subtotal: 18000.4,
        },
      ],
    },
  };
  const accountingDateByBillId = new Map([[9001, '2026-02-03']]);

  const jan = aggregateLedgerByDepartment(ledgerPayload, {
    year: 2026,
    month: 1,
    accountingDateByBillId,
  });
  assert.equal(jan.get('F&A'), undefined);

  const feb = aggregateLedgerByDepartment(ledgerPayload, {
    year: 2026,
    month: 2,
    accountingDateByBillId,
  });
  const doc = feb.get('F&A')?.get('63110017');
  assert.equal(doc.total_amount, 18000); // Rounded integer Rupiah
  assert.equal(doc.lines[0].date, '2026-02-03');
  assert.equal(doc.lines[0].accounting_date, '2026-02-03');
});

test('classifyAccountType treats COST_OF_REVENUE (5xxx) and 42xxxxxx as costs, not REVENUE, so unbudgeted HPP is OVER_BUDGET', () => {
  assert.deepEqual(classifyAccountType('51000001', 'COST_OF_REVENUE'), {
    is_cost: true,
    account_type: 'COGS',
  });
  assert.deepEqual(classifyAccountType('51100411', 'Costs of Revenue'), {
    is_cost: true,
    account_type: 'COGS',
  });
  assert.deepEqual(classifyAccountType('42100002', 'Operating Expenses'), {
    is_cost: true,
    account_type: 'OPEX',
  });
  assert.deepEqual(classifyAccountType('41100000', 'Revenue'), {
    is_cost: false,
    account_type: 'REVENUE',
  });
  assert.deepEqual(classifyAccountType('81100010', 'Other Income'), {
    is_cost: false,
    account_type: 'REVENUE',
  });

  // Unbudgeted HPP (Budget 0, Realisasi 1.050.000) MUST be included in cost_actual, negative variance, and OVER_BUDGET
  const accounts = [
    {
      coa_code: '51000001',
      coa_name: 'Harga Pokok Penjualan',
      account_group: 'COST_OF_REVENUE',
      monthly_projection: Array(12).fill(0),
      allocations: [],
    },
    {
      coa_code: '51100411',
      coa_name: 'Biaya Penggunaan Gas LPG',
      account_group: 'COST_OF_REVENUE',
      monthly_projection: Array(12).fill(0),
      allocations: [],
    },
  ];
  const actualOverride = new Map([
    ['51000001', { coa_code: '51000001', coa_name: 'Harga Pokok Penjualan', total_amount: 1050000, transaction_count: 1, lines: [] }],
    ['51100411', { coa_code: '51100411', coa_name: 'Biaya Penggunaan Gas LPG', total_amount: 757680401, transaction_count: 71, lines: [] }],
  ]);

  const prodLk = buildLkComparisonRows({
    accounts,
    actualByCoaOverride: actualOverride,
    adjustmentImpact: new Map(),
    month: 0,
    deptCode: 'PROD',
  });

  const hpp = prodLk.rows.find((r) => r.coa_code === '51000001');
  assert.equal(hpp.is_cost, true);
  assert.equal(hpp.account_type, 'COGS');
  assert.equal(hpp.variance_idr, -1050000);
  assert.equal(hpp.status, 'OVER_BUDGET');
  assert.equal(prodLk.summary.cost_actual, 758730401);
  assert.equal(prodLk.summary.cost_variance_idr, -758730401);
  assert.equal(prodLk.summary.over_budget_count, 2);
});

test('enrichTransactionsWithOdooLines replaces duplicate bill_number with Odoo Product/Label and Vendor', () => {
  const baseTxs = [
    {
      date: '2026-11-30',
      bill_id: 185,
      bill_number: 'BILL/2026/11/0185',
      product_name: '',
      description: 'BILL/2026/11/0185',
      vendor_name: '',
      amount: 1500000,
    },
    {
      date: '2026-11-30',
      bill_id: 184,
      bill_number: 'BILL/2026/11/0184',
      product_name: '',
      description: 'BILL/2026/11/0184',
      vendor_name: '',
      amount: 4000000,
    },
  ];

  const billDetailsById = new Map([
    [
      185,
      {
        id: 185,
        bill_number: 'BILL/2026/11/0185',
        partner_name: 'PT. LINTAS JUARA TRASINDO',
        date: '2026-11-30',
        lines: [
          { account_code: '42100002', label: '050/DO/HEW/11/2026', balance: 1500000 },
          { account_code: '21210020', label: 'PPH 23', balance: -30000 },
        ],
      },
    ],
  ]);

  const deptLines = [
    {
      move_id: [184, 'BILL/2026/11/0184'],
      account_id: [10, '42100002 Biaya Pengiriman Lewat Darat'],
      product_id: [77, 'Jasa Ekspedisi Darat Jakarta'],
      partner_id: [22, 'PT. LINTAS JUARA TRASINDO'],
      allocated_amount: 4000000,
    },
  ];

  const enriched = enrichTransactionsWithOdooLines(baseTxs, {
    deptLines,
    billDetailsById,
    coaCode: '42100002',
  });

  assert.equal(enriched[0].product_name, '050/DO/HEW/11/2026');
  assert.equal(enriched[0].vendor_name, 'PT. LINTAS JUARA TRASINDO');
  assert.equal(enriched[1].product_name, 'Jasa Ekspedisi Darat Jakarta');
  assert.equal(enriched[1].vendor_name, 'PT. LINTAS JUARA TRASINDO');
});

test('enrichTransactionsWithOdooLines aggregates multi-item lines on the same bill and CoA with full line_items breakdown', () => {
  const billDetailsById = new Map([
    [
      229346,
      {
        id: 229346,
        bill_number: 'BILL/2026/10/0112',
        partner_name: 'TB ANEKA PUTRA',
        date: '2026-10-21',
        lines: [
          { account_code: '63110054', label: 'Cat dinding jotun majestik sense base A ( 20 kg)', balance: 2186000 },
          { account_code: '63110054', label: 'Gypsum plafon gypsum 1lembar', balance: 72500 },
          { account_code: '63110054', label: 'Sekrup gypsum 3 cm', balance: 8000 },
          { account_code: '63110054', label: 'Semen MU 200 (3 zak)', balance: 195000 },
          { account_code: '63110054', label: 'Semen merdeka hitam (1 zak)', balance: 58000 },
          { account_code: '63110054', label: 'Pasir 1 gerobak', balance: 400000 },
          { account_code: '51100443', label: 'Sparepart Engsel stainless 4 inch', balance: 405000 },
        ],
      },
    ],
  ]);

  // GA 63110054 (aggregated 6 items = 2,919,500)
  const gaEnriched = enrichTransactionsWithOdooLines(
    [{ date: '2026-10-21', bill_id: 229346, bill_number: 'BILL/2026/10/0112', product_name: '', amount: 2919500 }],
    { billDetailsById, coaCode: '63110054' },
  );
  assert.equal(
    gaEnriched[0].product_name,
    'Cat dinding jotun majestik sense base A ( 20 kg) (+5 item lainnya)',
  );
  assert.equal(gaEnriched[0].line_items.length, 6);
  assert.equal(
    gaEnriched[0].line_items.reduce((s, li) => s + li.amount, 0),
    2919500,
  );

  // PROD 51100443 (single item = 405,000) -> no multi-item suffix
  const prodEnriched = enrichTransactionsWithOdooLines(
    [{ date: '2026-10-21', bill_id: 229346, bill_number: 'BILL/2026/10/0112', product_name: '', amount: 405000 }],
    { billDetailsById, coaCode: '51100443' },
  );
  assert.equal(prodEnriched[0].product_name, 'Sparepart Engsel stainless 4 inch');
  assert.equal(prodEnriched[0].line_items.length, 0);
});

test('resolveAccountAllocations retains nominal FIXED/MANUAL allocations even when allocation_percent rounds to 0', () => {
  const acc = {
    account_code: '61100102',
    account_name: 'Gaji Pokok Karyawan',
    department_allocations: [
      {
        department_code: 'GA',
        department_name: 'General Affair',
        allocation_mode: 'FIXED',
        allocation_percent: 0,
        annual_amount: 1200000,
        monthly_values: Array(12).fill(100000),
      },
    ],
  };
  const allocs = resolveAccountAllocations(acc, null, { allowMasterFallback: false });
  assert.equal(allocs.length, 1);
  assert.equal(allocs[0].dept_code, 'GA');
  assert.equal(allocs[0].allocation_mode, 'FIXED');
  assert.equal(allocs[0].annual_amount, 1200000);
});

test('resolveBudgetPeriodStatus computes Draft, Partial, and Final status for monthly and annual views', () => {
  const wf = {
    status: 'DRAFT',
    workflow_stage: 'PARTIAL',
    months: Array.from({ length: 12 }, (_, idx) => ({
      month: idx + 1,
      status: idx < 2 ? 'FINAL' : 'DRAFT',
      finalized_at: idx < 2 ? '2026-02-01T10:00:00Z' : null,
      finalized_by: idx < 2 ? 'fin_admin' : null,
    })),
    finalized_months: [1, 2],
    finalized_count: 2,
  };

  const janStatus = resolveBudgetPeriodStatus(wf, 1);
  assert.equal(janStatus.status, 'FINAL');
  assert.equal(janStatus.label, 'Final');
  assert.equal(janStatus.finalized_by, 'fin_admin');

  const marStatus = resolveBudgetPeriodStatus(wf, 3);
  assert.equal(marStatus.status, 'DRAFT');
  assert.equal(marStatus.label, 'Draft');

  const annualPartial = resolveBudgetPeriodStatus(wf, 0);
  assert.equal(annualPartial.status, 'PARTIAL');
  assert.equal(annualPartial.label, 'Draft (2/12 Bulan Final)');

  const emptyDraft = resolveBudgetPeriodStatus(null, 5);
  assert.equal(emptyDraft.status, 'DRAFT');
  assert.equal(emptyDraft.label, 'Draft');
});

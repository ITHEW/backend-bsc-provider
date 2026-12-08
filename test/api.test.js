import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import jwt from 'jsonwebtoken';
import dotenv from 'dotenv';
import app from '../src/app.js';
import pool from '../src/db/pool.js';
import { calculateAchievement, compute19RatiosFromSnapshots, evaluateTieredScore } from '../src/services/scoringService.js';
import { mapOdooResponsesToCoa } from '../src/services/odooSyncService.js';
import { mapHewTargetToObjectiveRow } from '../src/services/hewMainSyncService.js';

dotenv.config();

let server;
let baseUrl;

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
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  await pool.end();
});

test('scoringService handles Naik, Turun, and Rentang polarity rules', () => {
  assert.deepEqual(calculateAchievement({ polarity: 'Naik', target: 100, actual: 120 }), {
    achievement_pct: 100,
    status: 'Tercapai',
  });
  assert.deepEqual(calculateAchievement({ polarity: 'Turun', target: 1, actual: 1.25 }), {
    achievement_pct: 80,
    status: 'Waspada',
  });
  assert.deepEqual(calculateAchievement({ polarity: 'Rentang', targetMin: 90, targetMax: 100, actual: 95 }), {
    achievement_pct: 100,
    status: 'Tercapai',
  });
});

test('compute19RatiosFromSnapshots computes all 19 financial ratios including productivity', () => {
  const ratios = compute19RatiosFromSnapshots({
    coaMap: {
      1101: 6000000000,
      1102: 5000000000,
      1103: 7000000000,
      1201: 8000000000,
      2101: 5000000000,
      2201: 1000000000,
      3101: 20000000000,
      4101: 6000000000,
      5101: 4000000000,
      6101: 1000000000,
    },
    workforce: {
      fte_count: 50,
      effective_work_hours: 8000,
      payroll_expense_idr: 1200000000,
    },
  });

  assert.equal(Object.keys(ratios).length, 19);
  assert.equal(ratios.CR.actual, 360); // 18B / 5B * 100
  assert.equal(ratios.PROD_EMP.actual, 120); // 6000 Jt / 50 FTE
  assert.equal(ratios.ITO.actual, 6.86); // (4B * 12) / 7B
  assert.equal(ratios.ROA.actual, 46.15); // ((1B * 12) / 26B) * 100
  assert.equal(ratios.DIO.actual, 53.23); // (7B / 48B) * 365
});

test('GET /api/health returns connected status', async () => {
  const res = await fetch(`${baseUrl}/api/health`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.status, true);
  assert.equal(body.db_connected, true);
});

test('JWT protected routes reject missing token and accept valid shared JWT_SECRET token', async () => {
  const unauthRes = await fetch(`${baseUrl}/api/hris/objectives`);
  assert.equal(unauthRes.status, 401);

  const token = jwt.sign({ username: 'admin.hris', role: 'Admin HRIS' }, process.env.JWT_SECRET, { expiresIn: '5m' });
  const authRes = await fetch(`${baseUrl}/api/hris/objectives`, {
    headers: { Authorization: `Bearer ${token}`, 'x-username': 'admin.hris' },
  });
  assert.equal(authRes.status, 200);
  const body = await authRes.json();
  assert.equal(body.status, true);
  assert.ok(Array.isArray(body.data) && body.data.length > 0);
});

test('BSC export endpoints require X-BSC-API-KEY and return finance & HRIS payloads', async () => {
  const denied = await fetch(`${baseUrl}/api/v1/bsc-export/health`);
  assert.equal(denied.status, 401);

  const headers = { 'X-BSC-API-KEY': process.env.BSC_API_KEY };

  const finRes = await fetch(`${baseUrl}/api/v1/bsc-export/finance?period=2026-10`, { headers });
  assert.equal(finRes.status, 200);
  const finJson = await finRes.json();
  assert.equal(finJson.data.ratios.length, 19);

  const hrisRes = await fetch(`${baseUrl}/api/v1/bsc-export/hris-objectives?period=2026-10`, { headers });
  assert.equal(hrisRes.status, 200);
  const hrisJson = await hrisRes.json();
  assert.ok(hrisJson.data.objectives.length >= 20);
  assert.equal(hrisJson.data.departments.length, 10);
});

test('mapHewTargetToObjectiveRow maps CORPORATE and DEPARTMENT Sasaran Mutu accurately', () => {
  const corpRow = mapHewTargetToObjectiveRow({
    id: 1,
    code: 'CORP-2026-001',
    name: 'Pencapaian Omset Perusahaan',
    perspective: 'FINANCIAL',
    scope_type: 'CORPORATE',
    department_code: null,
    direction: 'INCREASE',
    target_value: 130000000000,
    unit: 'IDR',
    weight: 30,
    data_source: 'FINANCE_METRIC',
    status: 'ACTIVE',
    approval_status: 'APPROVED',
  });
  assert.equal(corpRow.dept_code, 'CORP');
  assert.equal(corpRow.scope_type, 'CORPORATE');
  assert.equal(corpRow.bsc_category, 'COA_OBJECTIVE');
  assert.match(corpRow.coa_bridge_note, /CoA 41100000/);
  assert.equal(corpRow.target, 130000000000);
  assert.equal(corpRow.status, 'Belum Dinilai');

  const deptRow = mapHewTargetToObjectiveRow(
    {
      id: 9,
      code: 'GA-SM-2026-004',
      name: 'Menjaga Ketersediaan Sistem, Aplikasi, dan Infrastruktur IT',
      perspective: 'INTERNAL_PROCESS',
      scope_type: 'DEPARTMENT',
      department_code: 'GA',
      direction: 'INCREASE',
      target_value: 98,
      unit: '%',
      weight: 15,
      data_source: 'MANUAL',
      status: 'ACTIVE',
      approval_status: 'APPROVED',
    },
    {
      summary: {
        filled_periods: 7,
        total_periods: 12,
        latest_period_key: '2026-07',
        latest_actual_value: 98,
        achievement_percent: 100.29,
      },
    },
  );
  assert.equal(deptRow.dept_code, 'GA');
  assert.equal(deptRow.bsc_category, 'INITIATIVE');
  assert.match(deptRow.coa_bridge_note, /INISIATIF · NON-COA/);
  assert.equal(deptRow.actual, 98);
  assert.equal(deptRow.achievement_pct, 100.29);
  assert.equal(deptRow.status, 'Tercapai');

  const scCoaRow = mapHewTargetToObjectiveRow({
    id: 42,
    code: 'SC-SM-2026-002',
    name: 'Meningkatkan efisiensi biaya logistik sebesar 18% dibandingkan tahun sebelumnya',
    perspective: 'FINANCIAL',
    scope_type: 'DEPARTMENT',
    department_code: 'SC',
    direction: 'INCREASE',
    target_value: 100,
    unit: '%',
    weight: 15,
    data_source: 'MANUAL',
    status: 'ACTIVE',
    approval_status: 'APPROVED',
  });
  assert.equal(scCoaRow.bsc_category, 'COA_OBJECTIVE');
  assert.match(scCoaRow.coa_bridge_note, /CoA 42100002/);
});

test('mapOdooResponsesToCoa maps exact pnlPage and balanceSheetPage Odoo payload shapes', () => {
  const mapped = mapOdooResponsesToCoa({
    period: '2026-10',
    pnlData: {
      summary: {
        revenue: 7000000000,
        cost_of_revenue: 4200000000,
        operating_expense: 1100000000,
      },
      periods: [
        { period: '2026-09', revenue: 6500000000 },
        { period: '2026-10', revenue: 7000000000 },
      ],
    },
    bsData: {
      summary: {
        total_assets: 25000000000,
        current_assets: 17000000000,
        non_current_assets: 8000000000,
        current_liabilities: 5000000000,
        total_liabilities: 6500000000,
        total_equity: 18500000000,
      },
      accounts: [
        { code: '1101', name: 'Kas Mandiri', category: 'cash_and_bank', balance: 6000000000 },
        { code: '1102', name: 'Piutang Dagang', category: 'receivables', balance: 5000000000 },
        { code: '1103', name: 'Persediaan Barang Jadi', category: 'current_assets', balance: 6000000000 },
      ],
    },
  });

  const byCode = Object.fromEntries(mapped.coaEntries.map((c) => [c.coa_code, c.amount_idr]));
  assert.equal(byCode['4101'], 7000000000);
  assert.equal(byCode['5101'], 4200000000);
  assert.equal(byCode['6101'], 1100000000);
  assert.equal(byCode['1101'], 6000000000);
  assert.equal(byCode['1102'], 5000000000);
  assert.equal(byCode['1103'], 6000000000);
  assert.equal(byCode['1201'], 8000000000);
  assert.equal(mapped.ytdRevenue, 13500000000);
});

test('frontend-hew adapter routes /finance-monitor/config and /performance/finance-ratio-scorecard return expected contract', async () => {
  const token = jwt.sign({ username: 'admin.fat', role: 'Admin FAT' }, process.env.JWT_SECRET, { expiresIn: '5m' });
  const headers = { Authorization: `Bearer ${token}`, 'x-username': 'admin.fat' };

  const cfgRes = await fetch(`${baseUrl}/api/finance-monitor/config?year=2026`, { headers });
  assert.equal(cfgRes.status, 200);
  const cfgJson = await cfgRes.json();
  assert.ok(Array.isArray(cfgJson.data.revenue_targets));
  assert.equal(cfgJson.data.ratios.length, 19);

  const scRes = await fetch(`${baseUrl}/api/performance/finance-ratio-scorecard?year=2026&period_type=MONTHLY&month=10`, { headers });
  assert.equal(scRes.status, 200);
  const scJson = await scRes.json();
  assert.equal(scJson.data.catalog.valid, true);
  assert.equal(scJson.data.summary.total, 19);
  assert.equal(scJson.data.items.length, 19);
});

test('evaluateTieredScore and calculateAchievement support custom bracket rules', () => {
  const uptimeRules = [
    { op: '>=', value: 98, score: 100 },
    { min: 97, max: 97.99, score: 90 },
    { min: 96, max: 96.99, score: 85 },
    { op: '<', value: 94, score: 60 },
  ];
  assert.equal(evaluateTieredScore(98.5, uptimeRules), 100);
  assert.equal(evaluateTieredScore(97.4, uptimeRules), 90);
  assert.equal(evaluateTieredScore(92, uptimeRules), 60);

  assert.deepEqual(
    calculateAchievement({
      polarity: 'Naik',
      target: 98,
      actual: 97.4,
      scoringRules: uptimeRules,
    }),
    { achievement_pct: 90, status: 'Waspada' },
  );

  assert.deepEqual(
    calculateAchievement({
      polarity: 'Turun',
      target: 2,
      actual: 2.6,
      scoringRules: [
        { op: '<=', value: 2, score: 100 },
        { op: '>', value: 2, score: 75 },
      ],
    }),
    { achievement_pct: 75, status: 'Di Bawah Target' },
  );
});

test('COA Master and dynamic BSC Objective + Tiered Realization CRUD work end-to-end', async () => {
  const token = jwt.sign({ username: 'tester.bsc', role: 'Admin MR' }, process.env.JWT_SECRET, { expiresIn: '5m' });
  const headers = {
    Authorization: `Bearer ${token}`,
    'x-username': 'tester.bsc',
    'Content-Type': 'application/json',
  };

  const coaListRes = await fetch(`${baseUrl}/api/hris/coa-master`, { headers });
  assert.equal(coaListRes.status, 200);
  const coaListJson = await coaListRes.json();
  assert.ok(Array.isArray(coaListJson.data) && coaListJson.data.length >= 200);

  const testCode = `TEST-BSC-${Date.now()}`;
  const createObjRes = await fetch(`${baseUrl}/api/hris/objectives`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      dept_code: 'GA',
      kpi_code: testCode,
      kpi_name: 'Test Uptime Tiered Rule',
      perspective: 'INTERNAL_PROCESS',
      scope_type: 'DEPARTMENT',
      bsc_category: 'INITIATIVE',
      coa_codes_json: ['51100461'],
      formula_text: 'Uptime Bulanan >= 98%',
      scoring_rules_json: [
        { op: '>=', value: 98, score: 100 },
        { min: 97, max: 97.99, score: 90 },
        { op: '<', value: 97, score: 70 },
      ],
      key_initiative: 'Monitoring harian server',
      record_note: 'Log Monitoring',
      default_target: 98,
      polarity: 'Naik',
      unit: '%',
      weight_pct: 5,
    }),
  });
  assert.equal(createObjRes.status, 201);
  const createdObj = (await createObjRes.json()).data;

  try {
    const realRes = await fetch(`${baseUrl}/api/hris/realizations/${createdObj.id}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        period: '2026-10',
        target: 98,
        actual: 97.5,
        notes: 'Test tiered achievement',
      }),
    });
    assert.equal(realRes.status, 200);
    const realJson = await realRes.json();
    assert.equal(Number(realJson.data.achievement_pct), 90);
    assert.equal(realJson.data.status, 'Waspada');

    const appRes = await fetch(`${baseUrl}/api/hris/realizations/approve`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        period: '2026-10',
        objective_ids: [createdObj.id],
        decision: 'APPROVED',
        review_notes: 'Verified in test',
      }),
    });
    assert.equal(appRes.status, 200);
    const appJson = await appRes.json();
    assert.equal(appJson.data.updated, 1);
  } finally {
    await pool.query('DELETE FROM hris_objectives WHERE id = ?', [createdObj.id]);
  }
});

test('backend enforces group scope (1,12,19,31 full access vs locked department), writes audit_logs, and exports enriched fields', async () => {
  const deptToken = jwt.sign({ username: 'staff.prod', group: 7, dept_code: 'PROD' }, process.env.JWT_SECRET, { expiresIn: '5m' });
  const deptHeaders = {
    Authorization: `Bearer ${deptToken}`,
    'x-username': 'staff.prod',
    'Content-Type': 'application/json',
  };

  // Query spoofing ?dept_code=GA is overridden to PROD by server scope
  const objRes = await fetch(`${baseUrl}/api/hris/objectives?dept_code=GA`, { headers: deptHeaders });
  assert.equal(objRes.status, 200);
  const objJson = await objRes.json();
  assert.equal(objJson.scope.canAccessAll, false);
  assert.equal(objJson.scope.deptCode, 'PROD');
  assert.ok(objJson.data.every((o) => o.dept_code === 'PROD'));

  // Unauthorized admin/approval/COA mutations return 403 FORBIDDEN
  const coaMutRes = await fetch(`${baseUrl}/api/hris/coa-master`, {
    method: 'POST',
    headers: deptHeaders,
    body: JSON.stringify({ coa_code: '99999999', coa_name: 'Forbidden Test' }),
  });
  assert.equal(coaMutRes.status, 403);

  const apprMutRes = await fetch(`${baseUrl}/api/hris/realizations/approve`, {
    method: 'POST',
    headers: deptHeaders,
    body: JSON.stringify({ period: '2026-10', decision: 'APPROVED' }),
  });
  assert.equal(apprMutRes.status, 403);

  // Full access group 12 succeeds on audit logs & scheduler status
  const privToken = jwt.sign({ username: 'mr.lead', group: 12 }, process.env.JWT_SECRET, { expiresIn: '5m' });
  const privHeaders = { Authorization: `Bearer ${privToken}`, 'x-username': 'mr.lead' };
  const auditRes = await fetch(`${baseUrl}/api/hris/audit-logs?limit=10`, { headers: privHeaders });
  assert.equal(auditRes.status, 200);
  const auditJson = await auditRes.json();
  assert.ok(Array.isArray(auditJson.data) && auditJson.data.length > 0);

  const schedRes = await fetch(`${baseUrl}/api/hris/scheduler/status`, { headers: privHeaders });
  assert.equal(schedRes.status, 200);

  // BSC Export includes enriched formula_text, key_initiative, record_note
  const exportRes = await fetch(`${baseUrl}/api/v1/bsc-export/hris-objectives?period=2026-10`, {
    headers: { 'X-BSC-API-KEY': process.env.BSC_API_KEY },
  });
  assert.equal(exportRes.status, 200);
  const exportJson = await exportRes.json();
  assert.ok(exportJson.data.objectives.some((o) => Object.prototype.hasOwnProperty.call(o, 'formula_text')));
});

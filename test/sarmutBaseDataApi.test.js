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

const TEST_PERIOD_1 = '2098-01';
const TEST_PERIOD_2 = '2098-02';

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
  await pool.query('DELETE FROM sarmut_base_values WHERE period IN (?, ?)', [
    TEST_PERIOD_1,
    TEST_PERIOD_2,
  ]);
  await pool.query("DELETE FROM sarmut_base_parameters WHERE param_code = 'TEST_SBD_CUSTOM'");
  await pool.query(
    "DELETE FROM audit_logs WHERE entity_type = 'SARMUT_BASE_DATA' AND (period IN (?, ?) OR summary LIKE '%TEST_SBD_CUSTOM%')",
    [TEST_PERIOD_1, TEST_PERIOD_2],
  );
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  await pool.end();
});

test('sarmut-base-data enforces Finance-only manage access and runs draft -> publish -> revise -> copy -> unpublish lifecycle', async () => {
  const prodToken = makeToken({ username: 'prod.user', group: 5, dept_code: 'PROD' });
  const financeToken = makeToken({ username: 'finance.lead', group: 7, dept_code: 'F&A' });

  // 1. Non-Finance department is blocked from /manage (403)
  const deniedRes = await fetch(`${baseUrl}/api/sarmut-base-data/manage?period=${TEST_PERIOD_1}`, {
    headers: { Authorization: `Bearer ${prodToken}` },
  });
  assert.equal(deniedRes.status, 403);

  // 2. Finance department can open /manage and sees seeded default parameters
  const manageRes = await fetch(`${baseUrl}/api/sarmut-base-data/manage?period=${TEST_PERIOD_1}`, {
    headers: { Authorization: `Bearer ${financeToken}` },
  });
  assert.equal(manageRes.status, 200);
  const manageJson = await manageRes.json();
  assert.equal(manageJson.status, true);
  const nitric = manageJson.data.entries.find((e) => e.param_code === 'CHEM_NITRIC');
  assert.ok(nitric, 'Default CHEM_NITRIC parameter should exist');

  // 3. Save draft -> should NOT appear in /published yet
  const draftRes = await fetch(`${baseUrl}/api/sarmut-base-data/values/draft`, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${financeToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      period: TEST_PERIOD_1,
      items: [{ parameter_id: nitric.parameter_id, value_num: 15000, notes: 'Draft awal' }],
    }),
  });
  assert.equal(draftRes.status, 200);

  const pubBeforeRes = await fetch(
    `${baseUrl}/api/sarmut-base-data/published?period=${TEST_PERIOD_1}`,
    { headers: { Authorization: `Bearer ${prodToken}` } },
  );
  const pubBeforeJson = await pubBeforeRes.json();
  assert.equal(pubBeforeJson.data.publication_meta.is_published, false);
  assert.equal(pubBeforeJson.data.items.length, 0);

  // 4. Publish period -> non-Finance user can now see published value
  const pubActionRes = await fetch(`${baseUrl}/api/sarmut-base-data/values/publish`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${financeToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ period: TEST_PERIOD_1 }),
  });
  assert.equal(pubActionRes.status, 200);

  const pubAfterRes = await fetch(
    `${baseUrl}/api/sarmut-base-data/published?period=${TEST_PERIOD_1}`,
    { headers: { Authorization: `Bearer ${prodToken}` } },
  );
  const pubAfterJson = await pubAfterRes.json();
  assert.equal(pubAfterJson.data.publication_meta.is_published, true);
  assert.equal(pubAfterJson.data.items.length, 1);
  assert.equal(pubAfterJson.data.items[0].value_num, 15000);

  // 5. Editing published value without revision_reason returns 400; with reason increments revision_no
  const revFailRes = await fetch(`${baseUrl}/api/sarmut-base-data/values/draft`, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${financeToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      period: TEST_PERIOD_1,
      items: [{ parameter_id: nitric.parameter_id, value_num: 16500, notes: 'Revisi invoice' }],
    }),
  });
  assert.equal(revFailRes.status, 400);

  const revOkRes = await fetch(`${baseUrl}/api/sarmut-base-data/values/draft`, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${financeToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      period: TEST_PERIOD_1,
      revision_reason: 'Penyesuaian faktur final vendor',
      items: [{ parameter_id: nitric.parameter_id, value_num: 16500, notes: 'Revisi invoice' }],
    }),
  });
  assert.equal(revOkRes.status, 200);
  const revOkJson = await revOkRes.json();
  const updatedNitric = revOkJson.data.entries.find((e) => e.param_code === 'CHEM_NITRIC');
  assert.equal(updatedNitric.value_num, 16500);
  assert.equal(updatedNitric.revision_no, 2);

  // 6. Copy previous month to TEST_PERIOD_2
  const copyRes = await fetch(`${baseUrl}/api/sarmut-base-data/values/copy-previous`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${financeToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ period: TEST_PERIOD_2 }),
  });
  assert.equal(copyRes.status, 200);
  const copyJson = await copyRes.json();
  assert.equal(copyJson.data.copy_result.copied_count, 1);
  const copiedNitric = copyJson.data.entries.find((e) => e.param_code === 'CHEM_NITRIC');
  assert.equal(copiedNitric.value_num, 16500);
  assert.equal(copiedNitric.status, 'DRAFT');

  // 7. Create custom master parameter + test inactive RBAC & protected system param_code
  const createParamRes = await fetch(`${baseUrl}/api/sarmut-base-data/parameters`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${financeToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      param_code: 'TEST_SBD_CUSTOM',
      param_name: 'Harga Air RO',
      category: 'ENERGI_UTILITAS',
      unit: 'Rp/m³',
      value_format: 'CURRENCY',
      source_mode: 'MANUAL',
      is_active: false,
    }),
  });
  assert.equal(createParamRes.status, 201);

  // Non-Finance requesting include_inactive=1 must NOT see inactive parameters
  const prodParamsRes = await fetch(`${baseUrl}/api/sarmut-base-data/parameters?include_inactive=1`, {
    headers: { Authorization: `Bearer ${prodToken}` },
  });
  assert.equal(prodParamsRes.status, 200);
  const prodParamsJson = await prodParamsRes.json();
  assert.ok(
    !prodParamsJson.data.some((p) => p.param_code === 'TEST_SBD_CUSTOM'),
    'Non-Finance must not receive inactive parameters',
  );

  // Finance requesting include_inactive=1 DOES see inactive parameters
  const finParamsRes = await fetch(`${baseUrl}/api/sarmut-base-data/parameters?include_inactive=1`, {
    headers: { Authorization: `Bearer ${financeToken}` },
  });
  assert.equal(finParamsRes.status, 200);
  const finParamsJson = await finParamsRes.json();
  assert.ok(finParamsJson.data.some((p) => p.param_code === 'TEST_SBD_CUSTOM'));

  // Renaming protected system param_code (CHEM_NITRIC) is rejected (400)
  const renameSysRes = await fetch(
    `${baseUrl}/api/sarmut-base-data/parameters/${nitric.parameter_id}`,
    {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${financeToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ param_code: 'HACKED_CODE' }),
    },
  );
  assert.equal(renameSysRes.status, 400);

  // Clearing a PUBLISHED parameter directly via draft save is rejected (400), not silent no-op
  const clearPubRes = await fetch(`${baseUrl}/api/sarmut-base-data/values/draft`, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${financeToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      period: TEST_PERIOD_1,
      revision_reason: 'Coba hapus nilai terpublikasi',
      items: [{ parameter_id: nitric.parameter_id, value_num: null, notes: '' }],
    }),
  });
  assert.equal(clearPubRes.status, 400);

  // Atomic publish with dirty edit on PUBLISHED item increments revision_no by exactly +1 (2 -> 3, NOT 4)
  const atomicPubRes = await fetch(`${baseUrl}/api/sarmut-base-data/values/publish`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${financeToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      period: TEST_PERIOD_1,
      revision_reason: 'Koreksi atomik publikasi ulang',
      items: [{ parameter_id: nitric.parameter_id, value_num: 17000, notes: 'Harga final' }],
    }),
  });
  assert.equal(atomicPubRes.status, 200);
  const atomicPubJson = await atomicPubRes.json();
  const atomicNitric = atomicPubJson.data.entries.find((e) => e.param_code === 'CHEM_NITRIC');
  assert.equal(atomicNitric.value_num, 17000);
  assert.equal(atomicNitric.revision_no, 3);

  // 8. Unpublish TEST_PERIOD_1
  const unpubRes = await fetch(`${baseUrl}/api/sarmut-base-data/values/unpublish`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${financeToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ period: TEST_PERIOD_1, reason: 'Koreksi pengujian' }),
  });
  assert.equal(unpubRes.status, 200);
});

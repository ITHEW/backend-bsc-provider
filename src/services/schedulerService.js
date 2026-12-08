import pool from '../db/pool.js';
import { syncOdooAndRecalculate } from './odooSyncService.js';
import { attachOdooCoaContextToObjectives } from './bscSarmutService.js';

let intervalHandle = null;
let initialTimerHandle = null;
let isSyncRunning = false;

const schedulerState = {
  enabled: false,
  intervalMs: 3600000,
  lastRunAt: null,
  lastStatus: 'IDLE',
  lastPeriod: null,
  lastError: null,
  lastWebhookAt: null,
  lastWebhookStatus: null,
};

export function getSchedulerStatus() {
  return { ...schedulerState, running: isSyncRunning };
}

export async function notifyBalanceScoreCardHbt({ period, reason = 'approval' } = {}) {
  const webhookUrl = String(
    process.env.BSC_COCKPIT_WEBHOOK_URL || 'http://127.0.0.1:8000/api/webhooks/bsc-provider-sync',
  ).trim();
  const apiKey = process.env.BSC_API_KEY || 'bsc_provider_live_key_2026';
  if (!webhookUrl) return { skipped: true };

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 5000);
  try {
    const res = await fetch(webhookUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'X-BSC-API-KEY': apiKey,
      },
      body: JSON.stringify({ period, reason }),
      signal: ctrl.signal,
    });
    const text = await res.text().catch(() => '');
    schedulerState.lastWebhookAt = new Date().toISOString();
    schedulerState.lastWebhookStatus = `HTTP ${res.status}`;
    return { delivered: res.ok, status: res.status, body: text.slice(0, 200) };
  } catch (err) {
    schedulerState.lastWebhookAt = new Date().toISOString();
    schedulerState.lastWebhookStatus = `ERROR: ${err.message}`;
    return { delivered: false, error: err.message };
  } finally {
    clearTimeout(timer);
  }
}

export async function runScheduledOdooSync({ period = null, notifyCockpit = true } = {}) {
  if (isSyncRunning) {
    return { skipped: true, reason: 'already_running' };
  }
  isSyncRunning = true;
  try {
    let targetPeriod = period;
    if (!targetPeriod) {
      const [openRows] = await pool.query(
        "SELECT period FROM periods WHERE status = 'OPEN' ORDER BY period DESC LIMIT 1",
      );
      if (openRows.length) {
        targetPeriod = openRows[0].period;
      } else {
        const now = new Date();
        targetPeriod = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
      }
    }

    const financeRes = await syncOdooAndRecalculate({
      period: targetPeriod,
      approve: true,
      approvedBy: 'odoo-scheduler',
    });

    const [objectives] = await pool.query('SELECT * FROM hris_objectives WHERE is_active = 1');
    const coaRes = await attachOdooCoaContextToObjectives(targetPeriod, objectives);

    const idemp = `AUTO-SCHED-${targetPeriod}-${Date.now()}`;
    await pool.query(
      `INSERT INTO sync_logs (direction, domain, period, idempotency_key, status, records_count, message)
       VALUES ('INBOUND_ODOO', 'SYSTEM', ?, ?, 'SUCCESS', ?, ?)`,
      [
        targetPeriod,
        idemp,
        Number(financeRes?.ratiosUpdated || 0) + Number(coaRes?.auto_scored_count || 0),
        `Scheduler sinkron Odoo (${financeRes?.ratiosUpdated || 0} rasio, ${coaRes?.auto_scored_count || 0} CoA KPI)`,
      ],
    );

    let webhookRes = null;
    if (notifyCockpit) {
      webhookRes = await notifyBalanceScoreCardHbt({ period: targetPeriod, reason: 'scheduler' });
    }

    schedulerState.lastRunAt = new Date().toISOString();
    schedulerState.lastPeriod = targetPeriod;
    schedulerState.lastStatus = 'SUCCESS';
    schedulerState.lastError = null;

    return {
      period: targetPeriod,
      finance: financeRes,
      coa: coaRes,
      webhook: webhookRes,
    };
  } catch (err) {
    schedulerState.lastRunAt = new Date().toISOString();
    schedulerState.lastStatus = 'ERROR';
    schedulerState.lastError = err.message;
    console.warn('[hew-bsc-provider scheduler]', err.message);
    return { error: err.message };
  } finally {
    isSyncRunning = false;
  }
}

export function startScheduler() {
  if (process.env.NODE_ENV === 'test' || process.env.AUTO_SYNC_ENABLED === 'false') {
    schedulerState.enabled = false;
    return;
  }

  stopScheduler();
  const intervalMs = Math.max(60_000, Number(process.env.ODOO_AUTO_SYNC_INTERVAL_MS || 3_600_000));
  schedulerState.enabled = true;
  schedulerState.intervalMs = intervalMs;

  initialTimerHandle = setTimeout(() => {
    runScheduledOdooSync({ notifyCockpit: true });
  }, 15_000);
  if (initialTimerHandle.unref) initialTimerHandle.unref();

  intervalHandle = setInterval(() => {
    runScheduledOdooSync({ notifyCockpit: true });
  }, intervalMs);
  if (intervalHandle.unref) intervalHandle.unref();
}

export function stopScheduler() {
  if (initialTimerHandle) {
    clearTimeout(initialTimerHandle);
    initialTimerHandle = null;
  }
  if (intervalHandle) {
    clearInterval(intervalHandle);
    intervalHandle = null;
  }
}

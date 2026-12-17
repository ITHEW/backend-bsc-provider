import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import healthRoutes from './routes/healthRoutes.js';
import financeMonitorRoutes from './routes/financeMonitorRoutes.js';
import hrisRoutes from './routes/hrisRoutes.js';
import performanceRoutes from './routes/performanceRoutes.js';
import bscExportRoutes from './routes/bscExportRoutes.js';
import sarmutBaseDataRoutes from './routes/sarmutBaseDataRoutes.js';
import reportingBudgetRoutes from './routes/reportingBudgetRoutes.js';

dotenv.config();

const app = express();

const allowedOrigins = String(process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

const isProduction = String(process.env.NODE_ENV || '').toLowerCase() === 'production';

app.use(
  cors({
    origin(origin, callback) {
      if (!origin) return callback(null, true);
      if (allowedOrigins.length === 0) {
        if (!isProduction) return callback(null, true);
        const corsErr = new Error('Konfigurasi ALLOWED_ORIGINS belum diisi pada mode produksi.');
        corsErr.status = 403;
        return callback(corsErr);
      }
      if (allowedOrigins.includes(origin)) {
        return callback(null, true);
      }
      const corsErr = new Error(`Origin ${origin} tidak diizinkan oleh CORS.`);
      corsErr.status = 403;
      return callback(corsErr);
    },
    credentials: true,
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'x-username',
      'X-Request-ID',
      'X-BSC-API-KEY',
    ],
  }),
);

app.use(express.json({ limit: '2mb' }));

// Health check
app.use('/api', healthRoutes);

// Routes for frontend-hew (Bearer JWT)
app.use('/api/finance-monitor', financeMonitorRoutes);
app.use('/api/hris', hrisRoutes);
app.use('/api/performance', performanceRoutes);
app.use('/api/sarmut-base-data', sarmutBaseDataRoutes);
app.use('/api/reporting-budget', reportingBudgetRoutes);

// Routes for BalanceScoreCardHBT Laravel (X-BSC-API-KEY)
app.use('/api/v1/bsc-export', bscExportRoutes);

app.use((_req, res) => {
  res.status(404).json({ status: false, message: 'Endpoint tidak ditemukan.' });
});

// eslint-disable-next-line no-unused-vars
app.use((err, _req, res, _next) => {
  console.error('[hew-bsc-provider error]', err);
  const status = Number(err.status) || 500;
  const safeMessage =
    status >= 500 && isProduction
      ? 'Terjadi kesalahan internal server.'
      : err.message || 'Terjadi kesalahan internal server.';
  res.status(status).json({
    status: false,
    message: safeMessage,
  });
});

export default app;

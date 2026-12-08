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

app.use(
  cors({
    origin(origin, callback) {
      if (!origin || allowedOrigins.length === 0 || allowedOrigins.includes(origin)) {
        return callback(null, true);
      }
      return callback(new Error(`Origin ${origin} tidak diizinkan oleh CORS.`));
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
  res.status(err.status || 500).json({
    status: false,
    message: err.message || 'Terjadi kesalahan internal server.',
  });
});

export default app;

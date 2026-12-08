import { Router } from 'express';
import pool from '../db/pool.js';

const router = Router();

router.get('/health', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({
      status: true,
      service: 'hew-bsc-provider',
      port: Number(process.env.PORT || 5080),
      database: process.env.DB_NAME || 'hew_bsc_provider',
      db_connected: true,
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    res.status(500).json({
      status: false,
      service: 'hew-bsc-provider',
      db_connected: false,
      message: err.message,
    });
  }
});

export default router;

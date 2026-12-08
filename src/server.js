import dotenv from 'dotenv';
import app from './app.js';
import { runMigrations } from './db/migrate.js';
import { startScheduler } from './services/schedulerService.js';

dotenv.config();

const port = Number(process.env.PORT || 5080);

runMigrations()
  .then(() => {
    app.listen(port, '0.0.0.0', () => {
      console.log(`[hew-bsc-provider] Express server running on http://127.0.0.1:${port}`);
      startScheduler();
    });
  })
  .catch((err) => {
    console.error('Failed to initialize database migrations:', err);
    process.exit(1);
  });

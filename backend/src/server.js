import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import campaignsRouter from './routes/campaigns.js';
import leadsRouter from './routes/leads.js';
import webhooksRouter from './routes/webhooks.js';
import { dbHealth } from './db/pool.js';

dotenv.config();

const app = express();

app.use(cors({ origin: true, credentials: true }));
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true }));

app.get('/health', async (_req, res) => {
  const db = await dbHealth();
  res.status(db.ok ? 200 : 503).json({
    ok: db.ok,
    service: 'telecalling-backend',
    time: new Date().toISOString(),
    db,
  });
});

app.use('/api/campaigns', campaignsRouter);
app.use('/api/leads', leadsRouter);
app.use('/api/webhooks', webhooksRouter);

app.use((req, res) => {
  res.status(404).json({ error: 'Not found', path: req.path });
});

// eslint-disable-next-line no-unused-vars
app.use((err, _req, res, _next) => {
  console.error(err);
  const status = err.status || (err.type === 'entity.parse.failed' ? 400 : 500);
  res.status(status).json({
    error: err.message || 'Internal server error',
  });
});

const port = Number(process.env.PORT || 4000);
app.listen(port, () => {
  console.log(`Backend listening on http://localhost:${port}`);
});

import express from 'express';
import { healthHandler } from './routes/health.js';

export function createApp() {
  const app = express();
  app.get('/health', healthHandler);
  return app;
}

export function startServer(port: number) {
  const app = createApp();
  return app.listen(port);
}

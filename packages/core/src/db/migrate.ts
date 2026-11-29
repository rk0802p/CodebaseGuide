import { loadConfig } from '../config.js';
import { createLogger } from '../logger.js';
import { runMigrations } from './client.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger({ level: config.logLevel, name: 'db-migrate' });
  await runMigrations(config.databaseUrl);
  logger.info('Database migrations applied');
}

main().catch((err: unknown) => {
  process.stderr.write(`Migration failed: ${String(err)}\n`);
  process.exit(1);
});

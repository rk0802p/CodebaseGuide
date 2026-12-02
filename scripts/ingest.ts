import {
  createDb,
  formatIngestSummary,
  ingestRepository,
  loadConfig,
} from '../packages/core/src/index.js';

interface CliArgs {
  url: string;
  subpath?: string;
}

function parseCliArgs(argv: readonly string[]): CliArgs {
  let url: string | undefined;
  let subpath: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg) {
      continue;
    }
    if (arg === '--subpath') {
      const next = argv[i + 1];
      if (!next) {
        throw new Error('Missing value for --subpath');
      }
      subpath = next;
      i++;
      continue;
    }
    if (arg === '--') {
      continue;
    }
    if (!arg.startsWith('-') && url === undefined) {
      url = arg;
    }
  }

  if (!url) {
    throw new Error('Usage: pnpm ingest <github-url> [--subpath <dir>]');
  }

  return subpath !== undefined ? { url, subpath } : { url };
}

async function main(): Promise<void> {
  const { url, subpath } = parseCliArgs(process.argv.slice(2));
  const config = loadConfig();
  const dbClient = createDb(config.databaseUrl);
  const allowLocalPathForTests = process.env.CODETOUR_ALLOW_LOCAL_FIXTURE === '1';

  try {
    const summary = await ingestRepository({
      db: dbClient.db,
      url,
      ...(subpath !== undefined ? { subpath } : {}),
      limits: config.limits,
      ...(allowLocalPathForTests ? { allowLocalPathForTests: true } : {}),
    });
    process.stdout.write(`${formatIngestSummary(summary)}\n`);
  } finally {
    await dbClient.close();
  }
}

main().catch((err: unknown) => {
  process.stderr.write(`ingest failed: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});

import { checkProviders, formatHealthCheckReport } from '../packages/core/src/index.js';

async function main(): Promise<void> {
  const results = await checkProviders({ timeoutMs: 5_000 });
  process.stdout.write(`${formatHealthCheckReport(results)}\n`);
}

main().catch((err: unknown) => {
  process.stderr.write(`llm:check failed: ${String(err)}\n`);
  process.exit(1);
});

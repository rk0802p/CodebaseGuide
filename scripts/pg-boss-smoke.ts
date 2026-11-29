import { PgBoss } from 'pg-boss';

function getTestDatabaseUrl(): string {
  const url = process.env['TEST_DATABASE_URL'];
  if (!url) {
    throw new Error('TEST_DATABASE_URL is not set. Run with --env-file=.env');
  }
  return url;
}

async function main(): Promise<void> {
  const queueName = `smoke-queue-${Date.now()}`;
  const boss = new PgBoss({
    connectionString: getTestDatabaseUrl(),
    schema: 'pgboss_smoke',
  });

  boss.on('error', (err) => {
    console.error('pg-boss error:', err);
  });

  await boss.start();
  await boss.createQueue(queueName);

  const jobId = await boss.send(queueName, { hello: 'codetour' });
  if (!jobId) {
    throw new Error('Failed to enqueue job');
  }

  let processedId: string | undefined;
  await boss.work<{ hello: string }>(
    queueName,
    { pollingIntervalSeconds: 0.5 },
    async (jobs) => {
      for (const job of jobs) {
        processedId = job.id;
      }
    },
  );

  const deadline = Date.now() + 10_000;
  let state: string | undefined;
  while (Date.now() < deadline) {
    const [job] = await boss.findJobs(queueName, { id: jobId });
    if (job?.state === 'completed') {
      state = job.state;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  await boss.deleteQueue(queueName);
  await boss.stop({ graceful: true, timeout: 5000 });

  if (state !== 'completed' || processedId !== jobId) {
    throw new Error(`Expected completed job ${jobId}, got state=${state}, processedId=${processedId}`);
  }

  console.log(`pg-boss smoke passed: job ${jobId} reached state=${state}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

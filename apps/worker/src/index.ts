import { pathToFileURL } from 'node:url';
import { getGreeting } from 'core';

/**
 * Starts the worker process placeholder and returns its startup message.
 *
 * @returns The startup banner produced using the core package.
 */
export function startWorker(): string {
  const message = `worker started (${getGreeting('worker')})`;
  process.stdout.write(`${message}\n`);
  return message;
}

const isMain =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  startWorker();
}

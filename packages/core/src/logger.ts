import pino, { type DestinationStream, type Logger } from 'pino';

export type { Logger };

export type LogLevel = 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent';

export interface LoggerBindings {
  readonly jobId?: string;
  readonly repoId?: string;
  readonly stage?: string;
  readonly [key: string]: unknown;
}

export interface CreateLoggerOptions {
  readonly level?: LogLevel;
  readonly name?: string;
  readonly destination?: DestinationStream;
}

const REDACT_PATHS = [
  'apiKey',
  'api_key',
  'token',
  'accessToken',
  'authorization',
  'password',
  'secret',
  'databaseUrl',
  'connectionString',
  '*.apiKey',
  '*.api_key',
  '*.token',
  '*.accessToken',
  '*.authorization',
  '*.password',
  '*.secret',
  '*.databaseUrl',
  '*.connectionString',
  '*.*.apiKey',
  '*.*.token',
  '*.*.authorization',
  '*.*.password',
  'headers.authorization',
  'headers.cookie',
];

/**
 * Creates a structured pino logger with secret redaction enabled.
 *
 * @param options - Optional log level, service name, and output destination stream.
 * @returns Configured pino `Logger` instance.
 */
export function createLogger(options: CreateLoggerOptions = {}): Logger {
  const pinoOptions: pino.LoggerOptions = {
    level: options.level ?? 'info',
    redact: {
      paths: REDACT_PATHS,
      censor: '[REDACTED]',
    },
    ...(options.name !== undefined ? { name: options.name } : {}),
  };

  return options.destination !== undefined
    ? pino(pinoOptions, options.destination)
    : pino(pinoOptions);
}

/**
 * Creates a child logger bound with contextual fields such as `jobId` and `repoId`.
 *
 * @param parent - Parent pino logger.
 * @param bindings - Contextual metadata attached to every log record.
 * @returns Child pino `Logger` carrying the bound fields.
 */
export function createChildLogger(parent: Logger, bindings: LoggerBindings): Logger {
  return parent.child(bindings);
}

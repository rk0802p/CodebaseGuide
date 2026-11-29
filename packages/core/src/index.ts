export { type AppConfig, type AppLimits, loadConfig } from './config.js';
export { AppError, ConfigError } from './errors.js';
export {
  type CreateLoggerOptions,
  createChildLogger,
  createLogger,
  type Logger,
  type LoggerBindings,
  type LogLevel,
} from './logger.js';

/**
 * Returns the canonical CodeTour service greeting for workspace smoke checks.
 *
 * @param name - Optional component name to include in the greeting.
 * @returns A formatted greeting string.
 */
export function getGreeting(name = 'CodeTour'): string {
  return `Hello from ${name}`;
}

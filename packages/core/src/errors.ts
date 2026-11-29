/**
 * Base typed application error with a stable machine-readable error code.
 */
export class AppError extends Error {
  public readonly code: string;

  /**
   * Creates an AppError.
   *
   * @param code - Stable uppercase error code (e.g. `INVALID_CONFIG`).
   * @param message - Human-readable error description.
   * @param options - Optional standard ErrorOptions (e.g. `cause`).
   */
  public constructor(code: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
    this.code = code;
  }
}

/**
 * Thrown when environment configuration fails validation.
 */
export class ConfigError extends AppError {
  public readonly issues: readonly string[];

  /**
   * Creates a ConfigError listing all invalid or missing variables.
   *
   * @param issues - Formatted list of variable validation errors.
   */
  public constructor(issues: readonly string[]) {
    super('INVALID_CONFIG', `Invalid configuration:\n  - ${issues.join('\n  - ')}`);
    this.issues = issues;
  }
}

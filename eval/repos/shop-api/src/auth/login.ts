import { verifyPassword } from './password.js';
import { createSessionToken, revokeSession } from './session.js';

export interface UserCredentialRecord {
  userId: string;
  passwordSalt: string;
  passwordHash: string;
}

export function loginUser(
  record: UserCredentialRecord,
  plainPassword: string,
  sessionSecret: string,
): string | null {
  if (!verifyPassword(plainPassword, record.passwordSalt, record.passwordHash)) {
    return null;
  }
  return createSessionToken(record.userId, sessionSecret);
}

export function logoutUser(token: string): void {
  revokeSession(token);
}

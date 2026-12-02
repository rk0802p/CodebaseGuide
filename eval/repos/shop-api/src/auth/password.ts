import crypto from 'node:crypto';

export function hashPassword(plainText: string, salt: string): string {
  return crypto.scryptSync(plainText, salt, 32).toString('hex');
}

export function verifyPassword(plainText: string, salt: string, expectedHash: string): boolean {
  const derived = hashPassword(plainText, salt);
  return crypto.timingSafeEqual(Buffer.from(derived, 'hex'), Buffer.from(expectedHash, 'hex'));
}

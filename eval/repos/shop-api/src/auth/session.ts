import crypto from 'node:crypto';

const revokedTokens = new Set<string>();

export function createSessionToken(userId: string, secret: string): string {
  const payload = `${userId}.${Date.now()}`;
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('hex');
  return `${payload}.${sig}`;
}

export function verifySessionToken(token: string, secret: string): string | null {
  if (revokedTokens.has(token)) {
    return null;
  }
  const parts = token.split('.');
  if (parts.length !== 3) {
    return null;
  }
  const [userId, issuedAt, sig] = parts;
  if (!userId || !issuedAt || !sig) {
    return null;
  }
  const expected = crypto
    .createHmac('sha256', secret)
    .update(`${userId}.${issuedAt}`)
    .digest('hex');
  return sig === expected ? userId : null;
}

export function revokeSession(token: string): void {
  revokedTokens.add(token);
}

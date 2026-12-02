const requestCounts = new Map<string, number>();

export function checkRateLimit(bucketKey: string, maxRequests: number): boolean {
  const current = requestCounts.get(bucketKey) ?? 0;
  if (current >= maxRequests) {
    return false;
  }
  requestCounts.set(bucketKey, current + 1);
  return true;
}

export function resetRateLimitBucket(bucketKey: string): void {
  requestCounts.delete(bucketKey);
}

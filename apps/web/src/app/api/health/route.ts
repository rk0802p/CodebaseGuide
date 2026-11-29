import { NextResponse } from 'next/server';

/**
 * Health check endpoint for liveness probes.
 *
 * @returns JSON response `{ ok: true }`.
 */
export async function GET() {
  return NextResponse.json({ ok: true });
}

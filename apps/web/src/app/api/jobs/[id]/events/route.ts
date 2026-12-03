import { handleGetJobEvents } from '@/lib/jobs-handlers';

export const dynamic = 'force-dynamic';

/**
 * Next.js App Router GET handler for `/api/jobs/[id]/events`.
 */
export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await context.params;
  return handleGetJobEvents(request, id);
}

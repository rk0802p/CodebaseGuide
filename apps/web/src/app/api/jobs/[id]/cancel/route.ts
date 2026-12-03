import { handlePostCancelJob } from '@/lib/jobs-handlers';

export const dynamic = 'force-dynamic';

/**
 * Next.js App Router POST handler for `/api/jobs/[id]/cancel`.
 */
export async function POST(
  _request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await context.params;
  return handlePostCancelJob(id);
}

import { handlePostRepoChat } from '@/lib/chat-handlers';

export const dynamic = 'force-dynamic';

/**
 * Next.js App Router POST handler for `/api/repos/[id]/chat`.
 */
export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await context.params;
  return handlePostRepoChat(request, id);
}

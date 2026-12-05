import { badRequest, fail, percia, validId } from "@/lib/percia";
import { refuse } from "@/lib/percia-auth";

/**
 * Answer Percia's question about an unclear goal. The reply either asks
 * another question (`clarify`) or says the draft is ready to become a watch.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const refused = await refuse(request);
  if (refused) return refused;
  const { id } = await params;
  if (!validId(id)) return badRequest("Invalid draft id.");
  const { text } = (await request.json().catch(() => ({}))) as { text?: unknown };
  if (typeof text !== "string" || !text.trim())
    return badRequest("An answer is required.");

  const r = await percia(`/watches/draft/${id}/answer`, {
    method: "POST",
    body: { text: text.trim().slice(0, 2000) },
  });
  // 409 draft_ready: nothing left to ask.
  const code = (r.body.error as { code?: string } | undefined)?.code;
  if (r.status === 409 && code === "draft_ready")
    return Response.json({ ready: true });
  if (r.status !== 200) return fail(r);

  // The draft's shape is not fixed in the API reference; some builds nest it.
  const draft = (r.body.draft ?? r.body) as {
    id?: string;
    status?: string;
    question?: string | null;
    options?: unknown[];
  };
  if (draft.status !== "ready" && draft.question)
    return Response.json({
      clarify: {
        draftId: draft.id ?? id,
        question: draft.question,
        options: draft.options ?? [],
      },
    });
  return Response.json({ ready: true, draftId: draft.id ?? id });
}

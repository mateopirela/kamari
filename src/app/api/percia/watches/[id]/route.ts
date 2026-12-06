import { badRequest, fail, percia, validId } from "@/lib/percia";
import { refuse } from "@/lib/percia-auth";

type Ctx = { params: Promise<{ id: string }> };

interface PerciaEvent {
  id: string;
  at: string;
  reason: string | null;
  confidence: number | null;
  hasKeyframe: boolean;
}

/** What the watch is doing right now, and what it has spotted (newest first). */
export async function GET(request: Request, { params }: Ctx) {
  const refused = await refuse(request);
  if (refused) return refused;
  const { id } = await params;
  if (!validId(id)) return badRequest("Invalid watch id.");
  const [watch, events] = await Promise.all([
    percia(`/watches/${id}`),
    percia(`/watches/${id}/events?limit=20`),
  ]);
  if (watch.status !== 200) return fail(watch);
  if (events.status !== 200) return fail(events);

  const judging = (watch.body.judging ?? {}) as {
    state?: string;
    text?: string;
    framesReceived?: number | null;
  };
  // An uploaded file plays once; Percia marks the watch paused a while after.
  const pull = (watch.body.camera as { pull?: { state?: string | null } } | null)?.pull;
  return Response.json({
    fileDone: pull?.state === "done",
    status: watch.body.status,
    pausedReason: watch.body.pausedReason ?? null,
    judging: {
      state: judging.state ?? null,
      text: judging.text ?? null,
      frames: judging.framesReceived ?? null,
    },
    events: ((events.body.events ?? []) as PerciaEvent[]).map((e) => ({
      id: e.id,
      at: e.at,
      reason: e.reason,
      confidence: e.confidence,
      hasKeyframe: e.hasKeyframe,
    })),
  });
}

export async function DELETE(request: Request, { params }: Ctx) {
  const refused = await refuse(request);
  if (refused) return refused;
  const { id } = await params;
  if (!validId(id)) return badRequest("Invalid watch id.");
  const r = await percia(`/watches/${id}`, { method: "DELETE" });
  if (r.status !== 200 && r.status !== 404) return fail(r);
  return Response.json({ ok: true });
}

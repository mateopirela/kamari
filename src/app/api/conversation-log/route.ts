import { after } from "next/server";
import { logRepair } from "@/lib/conversation-log";
import { apiError, callerDb } from "@/lib/db-server";
import { refuse } from "@/lib/percia-auth";

/** Room for the model to read the conversation and manual pages after the response is sent. */
export const maxDuration = 300;

/**
 * Logs a finished repair's conversation into conversation_logs, in the eval
 * format. Called by the app when a repair is marked done. It answers at once
 * (202) and does the work afterwards, so marking a repair done never waits on
 * it or fails because of it. The work runs as the caller, so row level security
 * applies to what it reads and writes.
 */
export async function POST(request: Request) {
  const refused = await refuse(request);
  if (refused) return refused;

  const body = (await request.json().catch(() => null)) as { repairId?: unknown } | null;
  const repairId = typeof body?.repairId === "string" ? body.repairId : "";
  if (!repairId) return apiError(400, "invalid_request", "A repair is required.");

  const db = callerDb(request);
  const repair = await db.from("repairs").select("*").eq("id", repairId).maybeSingle();
  if (repair.error) return apiError(502, "data_unavailable", "The repair couldn't be loaded.");
  if (!repair.data) return apiError(404, "not_found", "That repair doesn't exist.");
  if (repair.data.status !== "done") return apiError(409, "not_done", "Only finished repairs are logged.");

  after(async () => {
    try {
      const result = await logRepair(db, repair.data);
      if ("skipped" in result) console.log(`Conversation log for ${repairId} skipped: ${result.skipped}`);
      else console.log(`Conversation log ${result.logId} saved for ${repairId}`);
    } catch (e) {
      console.error(`Conversation log for ${repairId} failed`, e);
    }
  });
  return Response.json({ queued: true }, { status: 202 });
}

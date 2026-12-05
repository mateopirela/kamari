import type { ChatMessage, Repair } from "./data";

/**
 * Integration point for the repair agent.
 * Replace the body with a call to the real agent API; the workspace chat only
 * depends on this signature.
 */
export async function askAgent(
  repair: Repair,
  history: ChatMessage[],
): Promise<string> {
  void history;
  await new Promise((r) => setTimeout(r, 500));
  return `The repair agent isn't connected yet. Once it is, it will answer here using the manuals and repair notes for the ${repair.device}.`;
}

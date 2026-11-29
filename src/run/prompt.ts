import type { Ledger } from "../ledger/db.ts";
import { isHandoffId, loadPacket, untrustedReason } from "../packet/store.ts";

export function handoffInstruction(id: string): string {
  return `Run \`baton handoff read ${id}\` and continue from the packet. If Baton is unavailable, say so and read \`.baton/handoffs/${id}.md\` directly.`;
}

/** The prompt that continues a handoff, or why Baton refuses to read it. */
export function handoffPrompt(
  root: string,
  db: Ledger,
  id: string,
): { prompt: string } | { error: string; untrusted?: true } {
  if (!isHandoffId(id)) return { error: "expected a handoff id like h-1" };
  if (!loadPacket(root, id)) return { error: `no packet ${id}` };
  const untrusted = untrustedReason(db, root, id);
  if (untrusted) return { error: `refused. ${untrusted}`, untrusted: true };
  return { prompt: handoffInstruction(id) };
}

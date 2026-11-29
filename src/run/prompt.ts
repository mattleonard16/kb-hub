import type { Ledger } from "../ledger/db.ts";
import { isHandoffId, loadPacket, untrustedReason } from "../packet/store.ts";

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
  return { prompt: `Read .baton/handoffs/${id}.md and continue.` };
}

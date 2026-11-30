import type { AgentEvent, AgentEventListener } from "./types";

export const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** The listeners of one session. One bad listener must not stop the driver's reader. */
export class EventHub {
  private readonly listeners = new Set<AgentEventListener>();

  on(listener: AgentEventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(event: AgentEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch (error) {
        this.reportFailure(listener, error);
      }
    }
  }

  // The other listeners hear about a failure; the failing one does not.
  private reportFailure(failed: AgentEventListener, error: unknown): void {
    const report: AgentEvent = {
      type: "error",
      message: `Event listener threw: ${errorText(error)}`,
    };
    for (const listener of [...this.listeners]) {
      if (listener === failed) continue;
      try {
        listener(report);
      } catch (second) {
        console.error("baton: an event listener threw while handling a listener failure", second);
      }
    }
  }
}

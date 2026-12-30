import type { EphemeralEvent, EventEnvelope } from '@cra2/protocol';

export interface SseListener {
  onDurable?: (event: EventEnvelope) => void;
  onEphemeral?: (event: EphemeralEvent) => void;
}

export interface DurableWaiter {
  promise: Promise<EventEnvelope>;
  cancel(): void;
}

/** Rejection reason when `EventHub.waitForDurable` exceeds its timeout. */
export class DurableWaitTimeoutError extends Error {
  constructor(message = 'timeout waiting for durable event') {
    super(message);
    this.name = 'DurableWaitTimeoutError';
  }
}

/** In-process pub/sub hub bridging core live events to SSE subscribers. */
export class EventHub {
  private readonly listeners = new Map<string, Set<SseListener>>();

  subscribe(sessionId: string, listener: SseListener): () => void {
    let set = this.listeners.get(sessionId);
    if (set === undefined) {
      set = new Set();
      this.listeners.set(sessionId, set);
    }
    set.add(listener);
    return () => {
      const current = this.listeners.get(sessionId);
      if (current === undefined) {
        return;
      }
      current.delete(listener);
      if (current.size === 0) {
        this.listeners.delete(sessionId);
      }
    };
  }

  publishDurable(event: EventEnvelope): void {
    const set = this.listeners.get(event.sessionId);
    if (set === undefined) {
      return;
    }
    for (const listener of [...set]) {
      try {
        listener.onDurable?.(event);
      } catch {
        // A broken subscriber must never disrupt the producer.
      }
    }
  }

  publishEphemeral(event: EphemeralEvent): void {
    const set = this.listeners.get(event.sessionId);
    if (set === undefined) {
      return;
    }
    for (const listener of [...set]) {
      try {
        listener.onEphemeral?.(event);
      } catch {
        // Best-effort delivery only.
      }
    }
  }

  /**
   * Resolves when a durable event matching `predicate` is published for the
   * session. Used to capture the run id / user message seq right after a chat
   * run is kicked off asynchronously.
   */
  waitForDurable(
    sessionId: string,
    predicate: (event: EventEnvelope) => boolean,
    timeoutMs = 30_000,
  ): DurableWaiter {
    let unsubscribe: () => void = () => undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const promise = new Promise<EventEnvelope>((resolve, reject) => {
      let settled = false;
      const finish = (): void => {
        settled = true;
        if (timer !== undefined) {
          clearTimeout(timer);
        }
        unsubscribe();
      };
      unsubscribe = this.subscribe(sessionId, {
        onDurable: (event) => {
          if (settled || !predicate(event)) {
            return;
          }
          finish();
          resolve(event);
        },
      });
      timer = setTimeout(() => {
        if (settled) {
          return;
        }
        finish();
        reject(new DurableWaitTimeoutError());
      }, timeoutMs);
      if (typeof (timer as { unref?: () => void }).unref === 'function') {
        (timer as unknown as { unref: () => void }).unref();
      }
    });
    return {
      promise,
      cancel() {
        unsubscribe();
        if (timer !== undefined) {
          clearTimeout(timer);
        }
      },
    };
  }
}

/** Delivers durable events strictly in seq order from a starting sequence. */
export function createDurableOrderer(
  initialSeq: number,
  deliver: (event: EventEnvelope) => void,
): { push(event: EventEnvelope): void } {
  let lastSeq = initialSeq;
  const pending = new Map<number, EventEnvelope>();
  return {
    push(event: EventEnvelope): void {
      if (event.seq <= lastSeq || pending.has(event.seq)) {
        return;
      }
      pending.set(event.seq, event);
      for (;;) {
        const next = pending.get(lastSeq + 1);
        if (next === undefined) {
          return;
        }
        pending.delete(lastSeq + 1);
        lastSeq += 1;
        deliver(next);
      }
    },
  };
}

/** SSE frame for durable events: `id: <seq>`, `event: <type>`, envelope JSON data. */
export function formatDurableSse(event: EventEnvelope): string {
  return `id: ${String(event.seq)}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

/** SSE frame for ephemeral events: no `id` line and no sequence number. */
export function formatEphemeralSse(event: EphemeralEvent): string {
  return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

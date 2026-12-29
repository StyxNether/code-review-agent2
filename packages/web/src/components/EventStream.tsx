import { useEffect, useRef } from 'react';
import type { EphemeralEvent, EventEnvelope } from '@cra2/protocol';

const DURABLE_EVENTS = [
  'session.updated',
  'session.model_changed',
  'permission.mode_changed',
  'turn.started',
  'turn.undone',
  'run.started',
  'run.completed',
  'run.failed',
  'run.cancelled',
  'message.completed',
  'tool.started',
  'tool.completed',
  'approval.requested',
  'approval.resolved',
  'plan.updated',
  'status.updated',
  'memory.updated',
  'usage.updated',
  'context.compacted',
  'cache.prefix_changed',
  'error',
] as const;

const EPHEMERAL_EVENTS = ['message.delta', 'reasoning.delta', 'tool.delta'] as const;

export interface EventStreamProps {
  sessionId: string;
  afterSeq: number;
  onDurable: (event: EventEnvelope) => void;
  onEphemeral: (event: EphemeralEvent) => void;
  onConnectionChange?: (connected: boolean) => void;
}

/**
 * Opens the session SSE stream from a fixed starting sequence. The server
 * replays durable events with seq > afterSeq and then pushes live events;
 * ephemeral delta events carry no id and are never replayed.
 */
export function EventStream({
  sessionId,
  afterSeq,
  onDurable,
  onEphemeral,
  onConnectionChange,
}: EventStreamProps): null {
  const handlers = useRef({ onDurable, onEphemeral, onConnectionChange });
  handlers.current = { onDurable, onEphemeral, onConnectionChange };

  useEffect(() => {
    const url = `/api/sessions/${encodeURIComponent(sessionId)}/stream?after=${String(afterSeq)}`;
    const source = new EventSource(url);
    const durableHandlers: Array<{ type: string; listener: (event: Event) => void }> = [];
    for (const type of DURABLE_EVENTS) {
      const listener = (raw: Event): void => {
        const message = raw as MessageEvent<string>;
        try {
          const envelope = JSON.parse(message.data) as EventEnvelope;
          handlers.current.onDurable(envelope);
        } catch {
          // Ignore malformed frames; EventSource will continue.
        }
      };
      source.addEventListener(type, listener);
      durableHandlers.push({ type, listener });
    }
    const ephemeralHandlers: Array<{ type: string; listener: (event: Event) => void }> = [];
    for (const type of EPHEMERAL_EVENTS) {
      const listener = (raw: Event): void => {
        const message = raw as MessageEvent<string>;
        try {
          const event = JSON.parse(message.data) as EphemeralEvent;
          handlers.current.onEphemeral(event);
        } catch {
          // Best-effort ephemeral event; ignore malformed payloads.
        }
      };
      source.addEventListener(type, listener);
      ephemeralHandlers.push({ type, listener });
    }
    source.onopen = () => handlers.current.onConnectionChange?.(true);
    source.onerror = () => handlers.current.onConnectionChange?.(false);
    return () => {
      for (const handler of durableHandlers) {
        source.removeEventListener(handler.type, handler.listener);
      }
      for (const handler of ephemeralHandlers) {
        source.removeEventListener(handler.type, handler.listener);
      }
      source.close();
    };
  }, [sessionId, afterSeq]);

  return null;
}

import { useEffect, useRef, useState } from 'react';

export interface RealtimeHarbourEvent {
  readonly eventId: string;
  readonly type: string;
  readonly tenantId: string;
  readonly floorId?: string;
  readonly summary: string;
  readonly targetId?: string;
  readonly actorName?: string;
  readonly emittedAt: string;
  readonly payload?: Readonly<Record<string, unknown>>;
}

export interface ParsedSseResult {
  readonly events: ReadonlyArray<RealtimeHarbourEvent>;
  readonly remainder: string;
}

/**
 * Pure incremental Server-Sent Events (SSE) frame parser.
 * Handles multi-event chunks, comment heartbeats (": keepalive"), CRLF/LF separators,
 * and preserves trailing incomplete frames in `remainder`.
 */
export function parseSseFrames(buffer: string): ParsedSseResult {
  const normalized = buffer.replace(/\r\n/g, '\n');
  const blocks = normalized.split('\n\n');
  const remainder = blocks.pop() ?? '';
  const events: RealtimeHarbourEvent[] = [];

  for (const block of blocks) {
    const trimmed = block.trim();
    if (!trimmed) continue;

    const dataLines: string[] = [];
    for (const rawLine of trimmed.split('\n')) {
      if (rawLine.startsWith(':')) continue;
      if (rawLine.startsWith('data:')) {
        dataLines.push(rawLine.slice('data:'.length).trimStart());
      }
    }

    if (dataLines.length === 0) continue;
    const jsonPayload = dataLines.join('\n');
    try {
      const parsed = JSON.parse(jsonPayload) as Partial<RealtimeHarbourEvent>;
      if (parsed && typeof parsed.eventId === 'string' && typeof parsed.type === 'string') {
        events.push(parsed as RealtimeHarbourEvent);
      }
    } catch (err) {
      void err;
    }
  }

  return { events, remainder };
}

export function useHarbourRealtime(options: {
  readonly token: string | null;
  readonly enabled: boolean;
  readonly floorId?: string | null;
  readonly onEvent: (event: RealtimeHarbourEvent) => void;
}): { readonly connected: boolean } {
  const { token, enabled, floorId = null, onEvent } = options;
  const [connected, setConnected] = useState(false);
  const onEventRef = useRef(onEvent);
  onEventRef.current = onEvent;
  const seenIdsRef = useRef<Set<string>>(new Set());
  const lastEventIdRef = useRef<string | null>(null);

  useEffect(() => {
    lastEventIdRef.current = null;
    seenIdsRef.current.clear();

    if (!enabled || !token || typeof window === 'undefined' || typeof fetch !== 'function') {
      setConnected(false);
      return;
    }

    let cancelled = false;
    let attempt = 0;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let controller: AbortController | null = null;

    const connect = async (): Promise<void> => {
      if (cancelled) return;
      controller = new AbortController();

      try {
        const headers: Record<string, string> = {
          Authorization: `Bearer ${token}`,
          Accept: 'text/event-stream',
        };
        if (lastEventIdRef.current) {
          headers['Last-Event-ID'] = lastEventIdRef.current;
        }
        const streamUrl = floorId
          ? `/api/v1/events/stream?floorId=${encodeURIComponent(floorId)}`
          : '/api/v1/events/stream';
        const res = await fetch(streamUrl, {
          method: 'GET',
          headers,
          cache: 'no-store',
          signal: controller.signal,
        });

        if (!res.ok || !res.body) {
          throw new Error(`SSE stream returned HTTP ${res.status}`);
        }

        attempt = 0;
        if (!cancelled) setConnected(true);

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        while (!cancelled) {
          const { value, done } = await reader.read();
          if (done) break;
          if (!value) continue;

          buffer += decoder.decode(value, { stream: true });
          const parsed = parseSseFrames(buffer);
          buffer = parsed.remainder;

          for (const ev of parsed.events) {
            if (ev.type === 'CONNECTED') {
              if (!cancelled) setConnected(true);
              continue;
            }
            lastEventIdRef.current = ev.eventId;
            if (seenIdsRef.current.has(ev.eventId)) continue;
            seenIdsRef.current.add(ev.eventId);
            if (seenIdsRef.current.size > 200) {
              const first = seenIdsRef.current.values().next().value;
              if (first) seenIdsRef.current.delete(first);
            }
            onEventRef.current(ev);
          }
        }
      } catch (err) {
        void err;
      } finally {
        if (!cancelled) {
          setConnected(false);
          attempt += 1;
          const delayMs = Math.min(15_000, 1_000 * Math.pow(2, Math.min(attempt - 1, 4)));
          reconnectTimer = setTimeout(() => {
            void connect();
          }, delayMs);
        }
      }
    };

    void connect();

    return () => {
      cancelled = true;
      setConnected(false);
      if (reconnectTimer) clearTimeout(reconnectTimer);
      controller?.abort();
    };
  }, [token, enabled, floorId]);

  return { connected };
}

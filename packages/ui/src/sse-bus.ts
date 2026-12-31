/**
 * Shared singleton EventSource bus for `/api/events`.
 * Prevents opening 3-4 duplicate persistent SSE connections on the same
 * HTTP/1.1 loopback origin (which otherwise exhausts Chromium's 6-connection
 * per-origin pool and starves <video>/<audio> HTTP Range streaming).
 */

type SseListener = (event: MessageEvent) => void;

let sharedSource: EventSource | null = null;
let reconnectTimer: number | null = null;
let connected = false;
let refCount = 0;

const listenersByEvent = new Map<string, Set<SseListener>>();
const boundEvents = new Set<string>();

function dispatch(eventName: string, event: MessageEvent) {
  const set = listenersByEvent.get(eventName);
  if (!set || set.size === 0) return;
  for (const fn of Array.from(set)) {
    try {
      fn(event);
    } catch {
      /* isolate subscriber error */
    }
  }
}

function attachEventToSource(source: EventSource, eventName: string) {
  if (boundEvents.has(eventName)) return;
  boundEvents.add(eventName);
  source.addEventListener(eventName, (ev) => {
    dispatch(eventName, ev as MessageEvent);
  });
}

function scheduleReconnect() {
  if (reconnectTimer !== null || refCount <= 0) return;
  reconnectTimer = window.setTimeout(() => {
    reconnectTimer = null;
    if (refCount > 0 && !sharedSource) {
      ensureSource();
    }
  }, 2_000);
}

function ensureSource() {
  if (sharedSource || typeof window === "undefined" || typeof EventSource === "undefined") {
    return;
  }
  const source = new EventSource("/api/events");
  sharedSource = source;
  boundEvents.clear();

  source.onopen = () => {
    connected = true;
  };
  source.addEventListener("connected", () => {
    connected = true;
  });
  source.onerror = () => {
    connected = false;
    if (source.readyState === EventSource.CLOSED) {
      if (sharedSource === source) {
        sharedSource = null;
        boundEvents.clear();
      }
      scheduleReconnect();
    }
  };

  for (const eventName of listenersByEvent.keys()) {
    attachEventToSource(source, eventName);
  }
}

function maybeTeardown() {
  if (refCount > 0) return;
  connected = false;
  if (reconnectTimer !== null) {
    window.clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (sharedSource) {
    sharedSource.close();
    sharedSource = null;
  }
  boundEvents.clear();
}

export function isSseConnected(): boolean {
  return connected && sharedSource !== null && sharedSource.readyState === EventSource.OPEN;
}

export function subscribePanelEvent(eventName: string, listener: SseListener): () => void {
  if (typeof window === "undefined" || typeof EventSource === "undefined") {
    return () => undefined;
  }
  let set = listenersByEvent.get(eventName);
  if (!set) {
    set = new Set<SseListener>();
    listenersByEvent.set(eventName, set);
  }
  set.add(listener);
  refCount += 1;

  ensureSource();
  if (sharedSource) {
    attachEventToSource(sharedSource, eventName);
  }

  let unsubscribed = false;
  return () => {
    if (unsubscribed) return;
    unsubscribed = true;
    const current = listenersByEvent.get(eventName);
    if (current) {
      current.delete(listener);
      if (current.size === 0) listenersByEvent.delete(eventName);
    }
    refCount = Math.max(0, refCount - 1);
    maybeTeardown();
  };
}

/**
 * Resolves the dedicated loopback media origin injected by panel-server.ts
 * (`<meta name="kanvis-media-origin" content="http://127.0.0.1:xxxxx">`),
 * giving <video> and <audio> Range streams their own HTTP/1.1 connection pool
 * isolated from API & SSE traffic.
 */
export function resolveMediaAssetUrl(assetId: string): string {
  const path = `/api/assets/file?id=${encodeURIComponent(assetId)}`;
  if (typeof document === "undefined") return path;
  const origin = document.querySelector('meta[name="kanvis-media-origin"]')?.getAttribute("content")?.trim() || "";
  if (origin && /^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) {
    return `${origin}${path}`;
  }
  return path;
}

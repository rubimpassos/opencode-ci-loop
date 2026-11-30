/** Comment frame: EventSource ignores it, but it keeps idle proxies and sockets from timing out. */
const PING = new TextEncoder().encode(": ping\n\n")

export const DEFAULT_HEARTBEAT_MS = 5_000

/** Bounds are per channel, so a local flood cannot grow sockets and frames without limit. */
export type SseLimits = {
  readonly maxClients: number
  readonly maxQueuedBytes: number
}

export const DEFAULT_SSE_LIMITS: SseLimits = {
  maxClients: 64,
  maxQueuedBytes: 256 * 1024,
}

/** Frames outstanding beyond this many make a consumer "slow" and close its stream. */
const MAX_QUEUED_FRAMES = 16

type SseClient<K> = {
  readonly key: K
  readonly controller: ReadableStreamDefaultController<Uint8Array>
  readonly heartbeat: ReturnType<typeof setInterval>
  queuedBytes: number
}

/**
 * Set of SSE subscribers keyed by what each one wants to see (e.g. a viewer locale). `publish`
 * renders and encodes each distinct key at most once per call.
 */
export class SseChannel<K> {
  private readonly clients = new Set<SseClient<K>>()

  constructor(
    private readonly heartbeatMs: number,
    private readonly limits: SseLimits = DEFAULT_SSE_LIMITS,
  ) {}

  get size(): number {
    return this.clients.size
  }

  open(key: K, initial: unknown): Response {
    const clients = this.clients
    const heartbeatMs = this.heartbeatMs
    const limits = this.limits
    if (clients.size >= limits.maxClients) {
      return new Response("too many SSE clients", { status: 503 })
    }
    let client: SseClient<K> | null = null
    const stream = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          const heartbeat = setInterval(() => {
            if (client) send(clients, client, PING, limits)
          }, heartbeatMs)
          heartbeat.unref?.()
          client = { key, controller, heartbeat, queuedBytes: 0 }
          clients.add(client)
          send(clients, client, encodeEvent(initial), limits)
        },
        cancel() {
          if (client) dispose(clients, client)
        },
      },
      { highWaterMark: MAX_QUEUED_FRAMES },
    )
    return new Response(stream, {
      headers: {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      },
    })
  }

  publish(render: (key: K) => unknown): void {
    const encoded = new Map<K, Uint8Array>()
    for (const client of [...this.clients]) {
      const frame = encoded.get(client.key) ?? encodeEvent(render(client.key))
      encoded.set(client.key, frame)
      send(this.clients, client, frame, this.limits)
    }
  }

  closeAll(): void {
    for (const client of this.clients) {
      clearInterval(client.heartbeat)
      try {
        client.controller.close()
      } catch (error) {
        if (!(error instanceof Error)) throw error
      }
    }
    this.clients.clear()
  }
}

function isBackedUp<K>(client: SseClient<K>): boolean {
  return client.controller.desiredSize !== null && client.controller.desiredSize <= -MAX_QUEUED_FRAMES
}

function drop<K>(clients: Set<SseClient<K>>, client: SseClient<K>): void {
  dispose(clients, client)
  try {
    client.controller.close()
  } catch (error) {
    if (!(error instanceof Error)) throw error
  }
}

function send<K>(
  clients: Set<SseClient<K>>,
  client: SseClient<K>,
  frame: Uint8Array,
  limits: SseLimits,
): void {
  if (client.queuedBytes + frame.byteLength > limits.maxQueuedBytes) {
    drop(clients, client)
    return
  }
  try {
    client.controller.enqueue(frame)
    client.queuedBytes += frame.byteLength
  } catch (error) {
    if (!(error instanceof Error)) throw error
    dispose(clients, client)
    return
  }
  if (isBackedUp(client)) drop(clients, client)
}

function dispose<K>(clients: Set<SseClient<K>>, client: SseClient<K>): void {
  clearInterval(client.heartbeat)
  clients.delete(client)
}

function encodeEvent(payload: unknown): Uint8Array {
  return new TextEncoder().encode(`data: ${JSON.stringify(payload)}\n\n`)
}

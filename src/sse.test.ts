import { describe, expect, it } from "bun:test"
import { DEFAULT_SSE_LIMITS, SseChannel } from "./sse.ts"

describe("SseChannel limits", () => {
  it("refuses connections beyond maxClients", () => {
    const channel = new SseChannel(60_000, { ...DEFAULT_SSE_LIMITS, maxClients: 1 })
    const first = channel.open(null, { ok: true })
    const second = channel.open(null, { ok: true })

    expect(first.status).toBe(200)
    expect(second.status).toBe(503)
    expect(channel.size).toBe(1)
    channel.closeAll()
  })

  it("drops a client whose queued bytes exceed the cap", () => {
    const channel = new SseChannel(60_000, { maxClients: 10, maxQueuedBytes: 32 })

    channel.open(null, { data: "x".repeat(200) })

    expect(channel.size).toBe(0)
    channel.closeAll()
  })

  it("drops a slow consumer that stops reading the stream", () => {
    const channel = new SseChannel(60_000, { maxClients: 10, maxQueuedBytes: 1024 * 1024 })
    channel.open(null, { seq: 0 })

    for (let seq = 1; seq <= 40; seq += 1) channel.publish(() => ({ seq }))

    expect(channel.size).toBe(0)
    channel.closeAll()
  })

  it("closes every remaining client on stop", () => {
    const channel = new SseChannel(60_000)
    channel.open("en", { ok: true })
    channel.open("pt-BR", { ok: true })
    expect(channel.size).toBe(2)

    channel.closeAll()
    expect(channel.size).toBe(0)
  })
})

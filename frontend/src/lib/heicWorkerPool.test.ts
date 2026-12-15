import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// A stand-in Worker the test drives by hand: it records the jobs posted to it
// and replies only when told to, so jobs can finish in any order.
class FakeWorker {
  static all: FakeWorker[] = []
  onmessage: ((e: { data: unknown }) => void) | null = null
  onerror: (() => void) | null = null
  inbox: { id: number }[] = []
  terminated = false
  constructor() {
    FakeWorker.all.push(this)
  }
  postMessage(msg: { id: number }) {
    if (this.terminated) throw new Error('posted to a terminated worker')
    this.inbox.push(msg)
  }
  terminate() {
    this.terminated = true
  }
  /** Replies to the oldest job this worker holds. */
  finishOne() {
    const msg = this.inbox.shift()
    if (!msg) throw new Error('nothing to finish')
    this.onmessage?.({ data: { id: msg.id, ok: true, blob: new Blob([`w${msg.id}`]) } })
  }
}

const live = () => FakeWorker.all.filter((w) => !w.terminated)
const file = () => new File(['x'], 'a.heic')
const flush = () => new Promise((r) => setTimeout(r, 0))

let pool: typeof import('./heicWorkerPool')

beforeEach(async () => {
  FakeWorker.all = []
  vi.stubGlobal('Worker', FakeWorker)
  vi.resetModules()
  pool = await import('./heicWorkerPool')
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('decodeHeicInWorker', () => {
  it('never gives a worker a second job while it is busy', async () => {
    const fallback = vi.fn()
    for (let i = 0; i < 10; i++) void pool.decodeHeicInWorker(file(), 0.9, fallback)
    expect(live()).toHaveLength(pool.HEIC_DECODE_CONCURRENCY)
    for (const w of live()) expect(w.inbox).toHaveLength(1)

    // One worker finishes: it picks up exactly one queued job, nobody else changes.
    live()[1].finishOne()
    for (const w of live()) expect(w.inbox).toHaveLength(1)
  })

  it('recycling a worker never drops work, even when workers finish out of order', async () => {
    const fallback = vi.fn(async () => new Blob(['main']))
    const total = 120
    const results = Array.from({ length: total }, () => pool.decodeHeicInWorker(file(), 0.9, fallback))

    // Worker 0 is slow: the others keep finishing (and get recycled every 20
    // jobs) while it sits on its first job.
    let finished = 0
    while (finished < total - 1) {
      const ready = live().filter((w) => w.inbox.length > 0)
      const w = ready.find((x) => x !== FakeWorker.all[0]) ?? ready[0]
      w.finishOne()
      finished++
    }
    FakeWorker.all[0].finishOne()

    const blobs = await Promise.all(results)
    expect(fallback).not.toHaveBeenCalled()
    expect(blobs.every((b) => b.size > 0)).toBe(true)
    // Recycling really happened, and no job was ever left on a terminated worker.
    expect(FakeWorker.all.length).toBeGreaterThan(pool.HEIC_DECODE_CONCURRENCY)
    for (const w of FakeWorker.all.filter((x) => x.terminated)) expect(w.inbox).toHaveLength(0)
  })

  it('a hung worker only fails its own job, and the queue keeps moving', async () => {
    vi.useFakeTimers()
    const fallback = vi.fn(async () => new Blob(['main']))
    const n = pool.HEIC_DECODE_CONCURRENCY + 2
    const results = Array.from({ length: n }, () => pool.decodeHeicInWorker(file(), 0.9, fallback))

    const hung = FakeWorker.all[0]
    // The healthy workers finish everything they're given, including the
    // queued jobs; only the hung one sits on its job.
    let healthy
    while ((healthy = live().find((w) => w !== hung && w.inbox.length > 0))) healthy.finishOne()
    await vi.advanceTimersByTimeAsync(30_000)

    expect(hung.terminated).toBe(true)
    expect(fallback).toHaveBeenCalledTimes(1)
    // Everything else drains through the remaining and replacement workers.
    while (live().some((w) => w.inbox.length > 0)) live().find((w) => w.inbox.length > 0)!.finishOne()
    vi.useRealTimers()
    await flush()
    await Promise.all(results)
    expect(fallback).toHaveBeenCalledTimes(1)
  })

  it('a crashed worker only fails its own job', async () => {
    const fallback = vi.fn(async () => new Blob(['main']))
    const results = Array.from({ length: 6 }, () => pool.decodeHeicInWorker(file(), 0.9, fallback))
    FakeWorker.all[2].onerror?.()
    while (live().some((w) => w.inbox.length > 0)) live().find((w) => w.inbox.length > 0)!.finishOne()
    await Promise.all(results)
    expect(fallback).toHaveBeenCalledTimes(1)
  })
})

describe('decodeHeicInWorker cancellation', () => {
  it('a cancelled queued job is dropped and never reaches a worker', async () => {
    const fallback = vi.fn(async () => new Blob(['main']))
    const n = pool.HEIC_DECODE_CONCURRENCY
    const running = Array.from({ length: n }, () => pool.decodeHeicInWorker(file(), 0.9, fallback))
    const cancel = new AbortController()
    const queued = pool.decodeHeicInWorker(file(), 0.9, fallback, cancel.signal)
    const next = pool.decodeHeicInWorker(file(), 0.9, fallback)

    cancel.abort(new Error('cancelled'))
    await expect(queued).rejects.toThrow('cancelled')

    // The next job takes the first free worker, not the cancelled one.
    live()[0].finishOne()
    const nextId = live()[0].inbox[0].id
    live()[0].finishOne()
    await Promise.all([...running.slice(0, 1), next])
    expect(nextId).toBe(n + 1)
    expect(fallback).not.toHaveBeenCalled()
  })

  it('a cancelled running job lets its worker finish, then the worker moves on', async () => {
    const fallback = vi.fn(async () => new Blob(['main']))
    const cancels = Array.from({ length: pool.HEIC_DECODE_CONCURRENCY }, () => new AbortController())
    const abandoned = cancels.map((c) => pool.decodeHeicInWorker(file(), 0.9, fallback, c.signal))
    const next = pool.decodeHeicInWorker(file(), 0.9, fallback)

    cancels[2].abort()
    await expect(abandoned[2]).rejects.toThrow()
    // The worker isn't restarted (that costs more than finishing the decode).
    expect(FakeWorker.all[2].terminated).toBe(false)
    FakeWorker.all[2].finishOne()
    FakeWorker.all[2].finishOne() // and then runs the next job
    await expect(next).resolves.toBeInstanceOf(Blob)
    expect(fallback).not.toHaveBeenCalled()
  })

  it('an already-cancelled job never starts', async () => {
    const fallback = vi.fn(async () => new Blob(['main']))
    const cancel = new AbortController()
    cancel.abort()
    await expect(pool.decodeHeicInWorker(file(), 0.9, fallback, cancel.signal)).rejects.toThrow()
    expect(FakeWorker.all).toHaveLength(0)
    expect(fallback).not.toHaveBeenCalled()
  })
})

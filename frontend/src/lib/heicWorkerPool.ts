import type { HeicDecodeRequest, HeicDecodeResponse } from '../workers/heicDecoder.worker'

// Capped rather than using the full core count - each in-flight decode holds
// a full decoded frame in memory (tens of MB for a real photo), and beyond a
// handful of workers the gain flattens out while memory risk keeps growing.
export const HEIC_DECODE_CONCURRENCY = Math.min(
  typeof navigator !== 'undefined' ? navigator.hardwareConcurrency || 4 : 4,
  4,
)

// A real decode takes ~1-2s even for a large photo (measured). If a job
// hasn't come back in this long, treat the worker as hung rather than wait
// forever - a stuck WASM call (e.g. a pathological/corrupt HEIC file that
// sends the decoder into a spin instead of throwing) otherwise blocks its
// whole runWithConcurrency lane permanently, silently stalling the entire
// batch: the exact failure mode this timeout exists to prevent. The clock
// starts when a worker actually picks the job up, not while it's queued.
const JOB_TIMEOUT_MS = 30_000

// heic2any's WASM decoder (libheif/Emscripten) only ever grows its internal
// heap across calls within the same module instance - it's never freed until
// the whole worker is torn down. Left alone, a long-lived worker's memory
// climbs steadily over a big batch (hundreds of real photos) until the
// renderer hits its memory ceiling and gets killed (observed: a two-zip,
// ~600-photo batch OOMing with only a handful of photos left). Recycling
// each worker periodically bounds peak memory regardless of batch size.
const RECYCLE_WORKER_AFTER_JOBS = 20

interface QueuedJob {
  id: number
  file: File
  quality: number
  resolve: (blob: Blob) => void
  reject: (err: Error) => void
}

interface ActiveJob extends QueuedJob {
  timer: ReturnType<typeof setTimeout>
  workerIndex: number
}

let workers: Worker[] = []
let nextJobId = 0
let poolFailed = false
let warnedAboutFallback = false
// Jobs wait here until a worker is idle. Each worker holds at most one job at
// a time, so recycling or replacing a worker can only ever affect the single
// job it was running - never work queued behind it. (Assigning round-robin
// instead would let a slow worker accumulate a backlog that a recycle then
// silently drops, stalling those photos for the full timeout.)
const queue: QueuedJob[] = []
const active = new Map<number, ActiveJob>()
const busyWith: (number | null)[] = []
const jobsCompletedByWorker: number[] = []

function warnFallbackOnce(reason: string): void {
  if (warnedAboutFallback) return
  warnedAboutFallback = true
  console.warn(
    `[heicWorkerPool] falling back to main-thread HEIC decoding (${reason}). ` +
      'Processing will still work correctly, just without the worker-pool speedup.',
  )
}

/** Removes a job from its worker and marks that worker idle. */
function takeActiveJob(id: number): ActiveJob | undefined {
  const job = active.get(id)
  if (!job) return undefined
  active.delete(id)
  clearTimeout(job.timer)
  if (busyWith[job.workerIndex] === id) busyWith[job.workerIndex] = null
  return job
}

function settleJob(id: number, result: { ok: true; blob: Blob } | { ok: false; error: string }): void {
  const job = takeActiveJob(id)
  if (!job) return
  if (result.ok) job.resolve(result.blob)
  else job.reject(new Error(result.error))

  // The worker is idle now (one job per worker), so recycling it can't drop
  // anything else.
  const { workerIndex } = job
  jobsCompletedByWorker[workerIndex] = (jobsCompletedByWorker[workerIndex] ?? 0) + 1
  if (jobsCompletedByWorker[workerIndex] >= RECYCLE_WORKER_AFTER_JOBS) {
    replaceWorker(workerIndex)
  }
  dispatch()
}

/** Fails whatever job this worker is running (at most one) so its caller can
 *  fall back, then swaps in a fresh worker. */
function failWorker(workerIndex: number, message: string): void {
  const id = busyWith[workerIndex]
  if (id != null) takeActiveJob(id)?.reject(new Error(message))
  replaceWorker(workerIndex)
  dispatch()
}

function createWorker(index: number): Worker {
  const worker = new Worker(new URL('../workers/heicDecoder.worker.ts', import.meta.url), { type: 'module' })
  worker.onmessage = (e: MessageEvent<HeicDecodeResponse>) => {
    const { id, ok, blob, error } = e.data
    if (ok && blob) settleJob(id, { ok: true, blob })
    else settleJob(id, { ok: false, error: error ?? 'HEIC decode failed in worker' })
  }
  worker.onerror = () => failWorker(index, 'HEIC decoder worker failed')
  return worker
}

/** Assume a worker that just errored or timed out is compromised (or has
 *  done enough jobs to need recycling) - swap in a fresh one. Callers must
 *  have already settled any job it was running. */
function replaceWorker(index: number): void {
  jobsCompletedByWorker[index] = 0
  busyWith[index] = null
  try {
    workers[index]?.terminate()
  } catch {
    // already gone - fine
  }
  try {
    workers[index] = createWorker(index)
  } catch {
    // Can't make workers any more: everything still queued falls back to the
    // main thread rather than waiting for a worker that will never come.
    poolFailed = true
    for (const job of queue.splice(0)) job.reject(new Error('HEIC worker pool failed'))
  }
}

/** Gives up on a job nobody is waiting for any more: its caller is rejected
 *  right away, and if it hasn't started it leaves the queue. A job a worker
 *  is already decoding is left to finish, with its result ignored: stopping
 *  the worker would mean a fresh one loading the decoder from scratch, which
 *  measured about a second slower than just letting the decode finish. */
function abandonJob(id: number, reason: Error): void {
  const queued = queue.findIndex((job) => job.id === id)
  if (queued !== -1) queue.splice(queued, 1)[0].reject(reason)
  else active.get(id)?.reject(reason) // settling it later is then a no-op
}

function startJob(workerIndex: number, job: QueuedJob): void {
  busyWith[workerIndex] = job.id
  const timer = setTimeout(() => {
    failWorker(workerIndex, 'HEIC decode timed out') // assume the worker itself is hung, not just this job
  }, JOB_TIMEOUT_MS)
  active.set(job.id, { ...job, timer, workerIndex })
  try {
    const request: HeicDecodeRequest = { id: job.id, blob: job.file, quality: job.quality }
    workers[workerIndex].postMessage(request)
  } catch {
    failWorker(workerIndex, 'could not send job to HEIC worker')
  }
}

/** Hands queued jobs to idle workers. */
function dispatch(): void {
  if (poolFailed) return
  for (let i = 0; i < workers.length && queue.length > 0; i++) {
    if (busyWith[i] != null) continue
    startJob(i, queue.shift()!)
  }
}

function ensurePool(): boolean {
  if (poolFailed) return false
  if (workers.length > 0) return true
  try {
    const created: Worker[] = []
    for (let i = 0; i < HEIC_DECODE_CONCURRENCY; i++) {
      created.push(createWorker(i))
      busyWith[i] = null
    }
    workers = created
    return true
  } catch {
    poolFailed = true
    workers = []
    return false
  }
}

/**
 * Decodes HEIC to JPEG using a pool of Workers for real parallelism (the
 * decode is CPU-bound and blocks a single thread, so Promise.all alone
 * doesn't help - see heicDecoder.worker.ts for why a Worker needs a DOM shim
 * to run heic2any at all). Falls back to `mainThreadDecode` - per job, or for
 * everything from here on if the pool itself fails to start - so a shim gap,
 * a worker crash, or a worker hanging on a pathological file all degrade to
 * "slower" rather than "the whole batch stalls forever."
 *
 * Aborting `signal` (the photo was cancelled or timed out) rejects with the
 * signal's reason - with no main-thread fallback, since nobody wants the
 * result - and takes the job out of the queue if it hasn't started, so it
 * doesn't hold up the jobs behind it.
 */
export async function decodeHeicInWorker(
  file: File,
  quality: number,
  mainThreadDecode: (file: File, quality: number) => Promise<Blob>,
  signal?: AbortSignal,
): Promise<Blob> {
  signal?.throwIfAborted()
  if (!ensurePool()) {
    warnFallbackOnce('worker pool unavailable')
    return mainThreadDecode(file, quality)
  }

  const id = nextJobId++
  const onAbort = () => abandonJob(id, abortReason(signal!))
  try {
    return await new Promise<Blob>((resolve, reject) => {
      queue.push({ id, file, quality, resolve, reject })
      signal?.addEventListener('abort', onAbort, { once: true })
      dispatch()
    })
  } catch (err) {
    if (signal?.aborted) throw err
    warnFallbackOnce('a worker job failed')
    return mainThreadDecode(file, quality)
  } finally {
    signal?.removeEventListener('abort', onAbort)
  }
}

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('HEIC decode cancelled')
}

import exifr from 'exifr'
import heic2any from 'heic2any'
import { resolveDate, toIsoDate } from './dates'
import { decodeHeicInWorker } from './heicWorkerPool'
import { filenameForFormat, type ImageFormat, readImageFormat } from './imageTypes'
import { type PhotoMetadata, readSourceMetadata, withSourceMetadata } from './metadata'
import { resolveQuality } from './quality'
import type { ProcessedPhoto, ProcessingOptions } from './types'
import { TimeoutError, withTimeout } from './withTimeout'

// contentHash/excluded/userExcluded are managed by the caller (App.tsx), which computes
// the hash up front for instant duplicate detection and owns exclusion state.
export type ProcessPhotoResult = Omit<ProcessedPhoto, 'contentHash' | 'excluded' | 'userExcluded'>

const HEIC_EXTENSIONS = ['.heic', '.heif']
const HEIC_TYPES = ['image/heic', 'image/heif']
const THUMBNAIL_MAX_SIZE = 320
const SQUARIFY_BACKGROUND = '#000000'
const DEFAULT_HEIC_QUALITY = 0.9
const DEFAULT_SQUARIFY_QUALITY = 0.92
const DEFAULT_RECOMPRESS_QUALITY = 0.9

function isHeic(file: File): boolean {
  const name = file.name.toLowerCase()
  return HEIC_TYPES.includes(file.type.toLowerCase()) || HEIC_EXTENSIONS.some((ext) => name.endsWith(ext))
}

function stripExtension(name: string): string {
  return name.replace(/\.[^./\\]+$/, '')
}

/** Reads DateTimeOriginal from the EXIF sub-IFD (falling back to CreateDate/ModifyDate). */
async function extractExifDate(file: File): Promise<string | null> {
  try {
    const tags = await exifr.parse(file, { pick: ['DateTimeOriginal', 'CreateDate', 'ModifyDate'] })
    const date: Date | undefined = tags?.DateTimeOriginal ?? tags?.CreateDate ?? tags?.ModifyDate
    if (!date || Number.isNaN(date.getTime())) return null
    return toIsoDate(date)
  } catch {
    return null
  }
}

async function decodeHeicToJpegOnMainThread(file: File, quality = 0.9): Promise<Blob> {
  const converted = await heic2any({ blob: file, toType: 'image/jpeg', quality })
  return Array.isArray(converted) ? converted[0] : converted
}

/** Runs the decode in a Worker pool for real parallelism across photos,
 *  falling back to the main thread if that's unavailable or fails. */
async function decodeHeicToJpeg(file: File, quality: number, signal: AbortSignal): Promise<Blob> {
  return decodeHeicInWorker(file, quality, decodeHeicToJpegOnMainThread, signal)
}

/** Pads an image to a square canvas (longer side sets the size), centered, with a solid fill. */
async function squarifyImage(blob: Blob, quality: number): Promise<Blob> {
  const bitmap = await createImageBitmap(blob)
  const size = Math.max(bitmap.width, bitmap.height)
  const canvas = document.createElement('canvas')
  canvas.width = size
  canvas.height = size
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('Canvas 2D context unavailable')
  ctx.fillStyle = SQUARIFY_BACKGROUND
  ctx.fillRect(0, 0, size, size)
  ctx.drawImage(bitmap, (size - bitmap.width) / 2, (size - bitmap.height) / 2)
  bitmap.close()

  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (out) => (out ? resolve(out) : reject(new Error('Squarify failed'))),
      'image/jpeg',
      quality,
    )
  })
}

/** Redraws an image at its original size, re-encoding at the given JPEG quality - for the
 *  "reduce quality" option on photos that would otherwise pass through untouched. */
async function recompressImage(blob: Blob, quality: number): Promise<Blob> {
  const bitmap = await createImageBitmap(blob)
  const canvas = document.createElement('canvas')
  canvas.width = bitmap.width
  canvas.height = bitmap.height
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('Canvas 2D context unavailable')
  ctx.drawImage(bitmap, 0, 0)
  bitmap.close()

  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (out) => (out ? resolve(out) : reject(new Error('Recompress failed'))),
      'image/jpeg',
      quality,
    )
  })
}

async function makeThumbnail(blob: Blob, maxSize = THUMBNAIL_MAX_SIZE): Promise<string> {
  const bitmap = await createImageBitmap(blob)
  const scale = Math.min(1, maxSize / Math.max(bitmap.width, bitmap.height))
  const canvas = document.createElement('canvas')
  canvas.width = Math.round(bitmap.width * scale)
  canvas.height = Math.round(bitmap.height * scale)
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('Canvas 2D context unavailable')
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
  bitmap.close()

  return new Promise((resolve, reject) => {
    canvas.toBlob((thumbBlob) => {
      if (!thumbBlob) {
        reject(new Error('Thumbnail generation failed'))
        return
      }
      resolve(URL.createObjectURL(thumbBlob))
    }, 'image/jpeg', 0.8)
  })
}

// Final safety net: even with the Worker pool's own per-job timeout and
// fallback (see heicWorkerPool.ts), something in this pipeline hanging
// instead of throwing - a stuck main-thread decode, a canvas call that never
// settles - would otherwise block this photo's runWithConcurrency lane
// forever, silently stalling the whole batch. Generous, but bounded.
const PROCESS_TIMEOUT_MS = 60_000

/**
 * All processing happens in the browser: HEIC is decoded to JPEG via the
 * heic2any WASM build, EXIF dates are read from the file directly, and
 * nothing is ever sent to a server.
 */
export async function processPhoto(
  file: File,
  id: string,
  options: ProcessingOptions,
  needsThumbnail: boolean,
  // Aborted when the result is no longer wanted (Cancel or Reset), so this
  // photo's queued HEIC decodes don't hold up the photos that come next.
  signal?: AbortSignal,
): Promise<ProcessPhotoResult> {
  // Files sometimes carry the wrong extension (e.g. a JPEG saved as .heic).
  // Going by the real bytes means such a file is processed as what it really
  // is - instead of failing - and gets a matching extension in the zip.
  const format = await readImageFormat(file)
  const correctedName = filenameForFormat(file.name, format)
  const extensionOf = (name: string) => name.match(/\.[^./\\]+$/)?.[0] ?? ''
  const extensionFix =
    correctedName !== file.name ? { from: extensionOf(file.name), to: extensionOf(correctedName) } : null
  // Aborted on cancel, on timeout, and once this photo is settled either way,
  // so a decode it left behind never keeps a worker busy.
  const giveUp = new AbortController()
  const onCancel = () => giveUp.abort(new Error('Processing cancelled'))
  if (signal?.aborted) onCancel()
  else signal?.addEventListener('abort', onCancel, { once: true })
  const inner = processPhotoInner(file, id, options, needsThumbnail, format, correctedName, extensionFix, giveUp.signal)
  let timedOut = false
  // A timeout doesn't stop the work already running, so it can still finish
  // later - with a thumbnail nobody will ever show. Release that one.
  inner.then(
    (late) => {
      if (timedOut && late.thumbnailUrl) URL.revokeObjectURL(late.thumbnailUrl)
    },
    () => {},
  )
  try {
    return await withTimeout(inner, PROCESS_TIMEOUT_MS, 'Processing timed out')
  } catch (err) {
    timedOut = err instanceof TimeoutError
    return {
      id,
      originalFilename: file.name,
      outputFilename: correctedName,
      exifDate: null,
      dateSource: null,
      status: 'failed',
      error: err instanceof Error ? err.message : 'Processing failed',
      thumbnailUrl: null,
      outputBlob: null,
      originalSize: file.size,
      converted: false,
      extensionFix,
    }
  } finally {
    signal?.removeEventListener('abort', onCancel)
    giveUp.abort(new Error('Processing timed out'))
  }
}

async function processPhotoInner(
  file: File,
  id: string,
  options: ProcessingOptions,
  needsThumbnail: boolean,
  format: ImageFormat | null,
  correctedName: string,
  extensionFix: ProcessPhotoResult['extensionFix'],
  signal: AbortSignal,
): Promise<ProcessPhotoResult> {
  const exifDate = await extractExifDate(file)
  const { date, source: dateSource } = resolveDate(exifDate, file.lastModified)

  const sourceIsHeic = format ? format === 'heic' : isHeic(file)
  const sourceIsPng = format ? format === 'png' : file.type === 'image/png' || /\.png$/i.test(file.name)
  // 100% means "whatever quality it already had" - quality reduction only
  // ever kicks in below that, so it can only ever shrink a file, never grow one.
  const effectiveReduceQuality = options.reduceQuality && options.qualityPercent < 100

  // Re-encoding through a canvas drops all metadata (see metadata.ts), so
  // every re-encoded result gets the original's EXIF/XMP put back - before
  // any size comparison below, so those compare the files as actually saved.
  let sourceMetadata: Promise<PhotoMetadata> | null = null
  const restoreMetadata = async (jpeg: Blob): Promise<Blob> => {
    sourceMetadata ??= readSourceMetadata(file, sourceIsHeic ? 'heic' : (format ?? 'jpeg'))
    return withSourceMetadata(jpeg, await sourceMetadata).catch(() => jpeg)
  }

  // Squarify and (sub-100%) quality reduction both need to rasterize HEIC
  // regardless of the convert toggle, since they have to draw onto a canvas
  // either way. Decoded once - also reused for the thumbnail below, even if
  // quality reduction later falls back to the original HEIC bytes for output.
  const needsHeicDecode = sourceIsHeic && (options.convertHeic || options.squarify || effectiveReduceQuality)
  const decodedJpeg = needsHeicDecode
    ? await restoreMetadata(await decodeHeicToJpeg(file, resolveQuality(options, DEFAULT_HEIC_QUALITY), signal))
    : null

  let outputBlob: Blob = decodedJpeg ?? file
  let outputIsJpeg = decodedJpeg !== null

  if (options.squarify) {
    outputBlob = await restoreMetadata(await squarifyImage(outputBlob, resolveQuality(options, DEFAULT_SQUARIFY_QUALITY)))
    outputIsJpeg = true
  } else if (effectiveReduceQuality) {
    if (sourceIsHeic) {
      // JPEG can lose to HEIC's more efficient compression for some images.
      // If conversion wasn't independently requested via "Convert HEIC,"
      // quality reduction should never hand back something bigger than the
      // upload - fall back to the untouched original in that case.
      if (!options.convertHeic && outputBlob.size >= file.size) {
        outputBlob = file
        outputIsJpeg = false
      }
    } else if (!sourceIsPng) {
      // PNGs are left alone: PNG is lossless, so there's no quality to lower,
      // and the only smaller option - re-saving as JPEG - would turn any
      // transparent areas black.
      const candidate = await restoreMetadata(
        await recompressImage(outputBlob, resolveQuality(options, DEFAULT_RECOMPRESS_QUALITY)),
      )
      if (candidate.size < outputBlob.size) {
        outputBlob = candidate
        outputIsJpeg = true
      }
    }
  }

  const outputFilename = outputIsJpeg ? `${stripExtension(correctedName)}.jpg` : correctedName

  // Thumbnails are opt-in (the caller only asks for one when this photo
  // turns out to be part of a duplicate group, where a visual comparison
  // actually matters) - decoding just to render a preview is the single
  // most expensive step in this pipeline for HEIC photos, so skipping it
  // by default is what makes large batches fast. Reuses the decode above
  // if we already have one (e.g. from "Convert HEIC") - effectively free.
  let thumbnailUrl: string | null = null
  if (needsThumbnail) {
    const previewBlob = sourceIsHeic ? (decodedJpeg ?? (await decodeHeicToJpeg(file, 0.7, signal))) : outputBlob
    thumbnailUrl = await makeThumbnail(previewBlob)
  }

  return {
    id,
    originalFilename: file.name,
    outputFilename,
    exifDate: date,
    dateSource,
    status: 'done',
    error: null,
    thumbnailUrl,
    outputBlob,
    originalSize: file.size,
    // outputBlob still being the exact same File instance means nothing
    // upstream actually replaced it - every path that changes the bytes
    // (HEIC decode, squarify, a smaller recompress) reassigns outputBlob to
    // a new Blob, so this is a precise signal rather than a size guess.
    converted: outputBlob !== file,
    extensionFix,
  }
}

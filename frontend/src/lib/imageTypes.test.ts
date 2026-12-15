import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  filenameForFormat,
  isImageFilename,
  mimeTypeForFilename,
  READ_FORMAT_TIMEOUT_MS,
  readImageFormat,
  sniffImageFormat,
} from './imageTypes'

describe('isImageFilename', () => {
  it('accepts known photo extensions case-insensitively', () => {
    expect(isImageFilename('photo.jpg')).toBe(true)
    expect(isImageFilename('PHOTO.JPG')).toBe(true)
    expect(isImageFilename('photo.HEIC')).toBe(true)
    expect(isImageFilename('photo.png')).toBe(true)
  })

  it('rejects non-photo files', () => {
    expect(isImageFilename('readme.txt')).toBe(false)
    expect(isImageFilename('video.mov')).toBe(false)
    expect(isImageFilename('archive.zip')).toBe(false)
  })
})

describe('mimeTypeForFilename', () => {
  it('maps extensions to the right mime type', () => {
    expect(mimeTypeForFilename('a.jpg')).toBe('image/jpeg')
    expect(mimeTypeForFilename('a.jpeg')).toBe('image/jpeg')
    expect(mimeTypeForFilename('a.png')).toBe('image/png')
    expect(mimeTypeForFilename('a.heic')).toBe('image/heic')
  })

  it('falls back to a generic type for unknown extensions', () => {
    expect(mimeTypeForFilename('a.txt')).toBe('application/octet-stream')
  })
})

function ftyp(...brands: string[]): Uint8Array {
  // size(4) 'ftyp' major(4) minor(4) compatible...
  const size = 16 + (brands.length - 1) * 4
  const bytes = new Uint8Array(size)
  new DataView(bytes.buffer).setUint32(0, size)
  const put = (at: number, s: string) => [...s].forEach((c, i) => (bytes[at + i] = c.charCodeAt(0)))
  put(4, 'ftyp')
  put(8, brands[0])
  brands.slice(1).forEach((b, i) => put(16 + i * 4, b))
  return bytes
}

describe('sniffImageFormat', () => {
  it('recognizes JPEG, PNG and HEIC by their leading bytes', () => {
    expect(sniffImageFormat(new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0, 0]))).toBe('jpeg')
    expect(sniffImageFormat(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]))).toBe('png')
    expect(sniffImageFormat(ftyp('heic', 'mif1', 'heic'))).toBe('heic')
    expect(sniffImageFormat(ftyp('mif1', 'mif1', 'heic'))).toBe('heic')
  })

  it('does not mistake AVIF (which shares the mif1 brand) for HEIC', () => {
    expect(sniffImageFormat(ftyp('avif', 'mif1', 'miaf'))).toBeNull()
    expect(sniffImageFormat(ftyp('mif1', 'avif', 'miaf'))).toBeNull()
  })

  it('returns null for unrecognized or too-short data', () => {
    expect(sniffImageFormat(new Uint8Array([]))).toBeNull()
    expect(sniffImageFormat(new TextEncoder().encode('hello world, not an image'))).toBeNull()
  })
})

describe('filenameForFormat', () => {
  it('fixes an extension that does not match the real format', () => {
    expect(filenameForFormat('IMG_0498.heic', 'jpeg')).toBe('IMG_0498.jpg')
    expect(filenameForFormat('IMG_1.JPG', 'heic')).toBe('IMG_1.heic')
    expect(filenameForFormat('shot.jpg', 'png')).toBe('shot.png')
  })

  it('leaves matching names alone, including alternate extensions and casing', () => {
    expect(filenameForFormat('a.JPEG', 'jpeg')).toBe('a.JPEG')
    expect(filenameForFormat('a.HEIF', 'heic')).toBe('a.HEIF')
    expect(filenameForFormat('a.png', 'png')).toBe('a.png')
  })

  it('leaves the name alone when the format is unknown', () => {
    expect(filenameForFormat('mystery.heic', null)).toBe('mystery.heic')
  })
})

describe('readImageFormat', () => {
  afterEach(() => vi.useRealTimers())

  it('reads the format from the file itself', async () => {
    const jpeg = new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10])])
    expect(await readImageFormat(jpeg)).toBe('jpeg')
  })

  it('gives up on a read that hangs, so the photo is still processed', async () => {
    vi.useFakeTimers()
    const hanging = new Blob(['x'])
    hanging.slice = () => ({ arrayBuffer: () => new Promise<ArrayBuffer>(() => {}) }) as unknown as Blob
    const result = readImageFormat(hanging)
    await vi.advanceTimersByTimeAsync(READ_FORMAT_TIMEOUT_MS)
    expect(await result).toBeNull()
  })

  it('treats a failed read as unknown', async () => {
    const broken = new Blob(['x'])
    broken.slice = () => ({ arrayBuffer: () => Promise.reject(new Error('gone')) }) as unknown as Blob
    expect(await readImageFormat(broken)).toBeNull()
  })
})

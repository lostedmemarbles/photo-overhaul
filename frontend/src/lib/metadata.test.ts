import { describe, expect, it } from 'vitest'
import {
  exifForReencodedImage,
  insertMetadata,
  jpegDimensions,
  readSourceMetadata,
  withSourceMetadata,
  xmpForReencodedImage,
} from './metadata'

const enc = (s: string) => new TextEncoder().encode(s)
const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}
const be16 = (n: number) => new Uint8Array([n >> 8, n & 0xff])
const be32 = (n: number) => new Uint8Array([n >>> 24, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff])

/**
 * A small EXIF block (TIFF structure): IFD0 with Orientation 6 and a link to
 * the Exif IFD, which holds pixel size 600x300 and a date taken; IFD0 also
 * links to an IFD1 (where a thumbnail would be described).
 */
function makeTiff(littleEndian: boolean): Uint8Array {
  const buf = new Uint8Array(120)
  const v = new DataView(buf.buffer)
  const le = littleEndian
  buf.set(le ? [0x49, 0x49, 0x2a, 0] : [0x4d, 0x4d, 0, 0x2a])
  v.setUint32(4, 8, le) // IFD0 at 8
  // IFD0: 2 entries
  v.setUint16(8, 2, le)
  v.setUint16(10, 0x0112, le) // Orientation SHORT 1 = 6
  v.setUint16(12, 3, le)
  v.setUint32(14, 1, le)
  v.setUint16(18, 6, le)
  v.setUint16(22, 0x8769, le) // Exif IFD pointer LONG = 40
  v.setUint16(24, 4, le)
  v.setUint32(26, 1, le)
  v.setUint32(30, 40, le)
  v.setUint32(34, 104, le) // next IFD (IFD1) at 104, after the date string
  // Exif IFD at 40: 3 entries
  v.setUint16(40, 3, le)
  v.setUint16(42, 0x9003, le) // DateTimeOriginal ASCII 20 at 82
  v.setUint16(44, 2, le)
  v.setUint32(46, 20, le)
  v.setUint32(50, 82, le)
  v.setUint16(54, 0xa002, le) // PixelXDimension LONG 600
  v.setUint16(56, 4, le)
  v.setUint32(58, 1, le)
  v.setUint32(62, 600, le)
  v.setUint16(66, 0xa003, le) // PixelYDimension SHORT 300
  v.setUint16(68, 3, le)
  v.setUint32(70, 1, le)
  v.setUint16(74, 300, le)
  v.setUint32(78, 0, le)
  buf.set(enc('2019:03:08 22:08:37\0'), 82)
  v.setUint16(104, 0, le) // IFD1: empty
  return buf
}

const XMP = enc('<x:xmpmeta><rdf:Description tiff:Orientation="6" exif:PixelXDimension="600" xmp:Rating="5"/></x:xmpmeta>')

function segment(marker: number, payload: Uint8Array) {
  return concat(new Uint8Array([0xff, marker]), be16(payload.length + 2), payload)
}
const app1Exif = (tiff: Uint8Array) => segment(0xe1, concat(enc('Exif\0\0'), tiff))
const app1Xmp = (xmp: Uint8Array) => segment(0xe1, concat(enc('http://ns.adobe.com/xap/1.0/\0'), xmp))
const app0 = segment(0xe0, enc('JFIF\0\x01\x01\0\0\x01\0\x01\0\0'))
const sof = (w: number, h: number) => segment(0xc0, concat(new Uint8Array([8]), be16(h), be16(w), new Uint8Array([1, 1, 0x11, 0])))
const sosAndData = concat(segment(0xda, new Uint8Array([1, 1, 0, 0, 0x3f, 0])), new Uint8Array([0x12, 0x34, 0xff, 0xd9]))

/** A structurally valid (not decodable) JPEG with optional metadata segments. */
function makeJpeg(width: number, height: number, extra: Uint8Array[] = []) {
  return concat(new Uint8Array([0xff, 0xd8]), app0, ...extra, sof(width, height), sosAndData)
}

function box(type: string, ...payload: Uint8Array[]) {
  const body = concat(...payload)
  return concat(be32(body.length + 8), enc(type), body)
}
const fullBox = (type: string, version: number, ...payload: Uint8Array[]) =>
  box(type, new Uint8Array([version, 0, 0, 0]), ...payload)
const infe = (id: number, type: string, contentType = '') =>
  fullBox('infe', 2, be16(id), be16(0), enc(type), enc('\0'), contentType ? enc(`${contentType}\0`) : new Uint8Array())

/**
 * A HEIF file whose meta box lists an EXIF item (1) and an XMP item (2).
 * With `useIdat`, the items' bytes sit inside meta's idat box
 * (construction method 1) instead of in mdat (method 0, file offsets).
 */
function makeHeif(tiff: Uint8Array, xmp: Uint8Array, useIdat = false): Uint8Array {
  const exifItem = concat(be32(0), tiff) // 4-byte offset to the TIFF header, then TIFF
  const ftyp = box('ftyp', enc('heic'), be32(0), enc('mif1heic'))
  const iinf = fullBox('iinf', 0, be16(2), infe(1, 'Exif'), infe(2, 'mime', 'application/rdf+xml'))
  // iloc v1: offset_size 4, length_size 4, base_offset_size 0, index_size 0
  const ilocFor = (exifOffset: number, xmpOffset: number) =>
    fullBox(
      'iloc',
      1,
      new Uint8Array([0x44, 0x00]),
      be16(2),
      be16(1), be16(useIdat ? 1 : 0), be16(0), be16(1), be32(exifOffset), be32(exifItem.length),
      be16(2), be16(useIdat ? 1 : 0), be16(0), be16(1), be32(xmpOffset), be32(xmp.length),
    )
  if (useIdat) {
    const meta = fullBox('meta', 0, iinf, ilocFor(0, exifItem.length), box('idat', exifItem, xmp))
    return concat(ftyp, meta)
  }
  // Offsets point into mdat, which follows meta; sizes don't depend on the offsets.
  const metaSize = fullBox('meta', 0, iinf, ilocFor(0, 0)).length
  const mdatData = ftyp.length + metaSize + 8
  const meta = fullBox('meta', 0, iinf, ilocFor(mdatData, mdatData + exifItem.length))
  return concat(ftyp, meta, box('mdat', exifItem, xmp))
}

const blob = (b: Uint8Array) => new Blob([b as Uint8Array<ArrayBuffer>])

describe('readSourceMetadata', () => {
  it('reads EXIF and XMP from a JPEG', async () => {
    const tiff = makeTiff(true)
    const jpeg = makeJpeg(600, 300, [app1Exif(tiff), app1Xmp(XMP)])
    expect(await readSourceMetadata(blob(jpeg), 'jpeg')).toEqual({ exif: tiff, xmp: XMP })
  })

  it('reads EXIF and XMP items from a HEIC (data in mdat)', async () => {
    const tiff = makeTiff(false)
    expect(await readSourceMetadata(blob(makeHeif(tiff, XMP)), 'heic')).toEqual({ exif: tiff, xmp: XMP })
  })

  it('reads EXIF and XMP items from a HEIC (data in idat)', async () => {
    const tiff = makeTiff(true)
    expect(await readSourceMetadata(blob(makeHeif(tiff, XMP, true)), 'heic')).toEqual({ exif: tiff, xmp: XMP })
  })

  it('returns nothing - without throwing - for files without metadata or garbage', async () => {
    const none = { exif: null, xmp: null }
    expect(await readSourceMetadata(blob(makeJpeg(10, 10)), 'jpeg')).toEqual(none)
    expect(await readSourceMetadata(blob(enc('not an image at all')), 'jpeg')).toEqual(none)
    expect(await readSourceMetadata(blob(enc('not an image at all, longer')), 'heic')).toEqual(none)
    expect(await readSourceMetadata(blob(makeHeif(makeTiff(true), XMP).slice(0, 60)), 'heic')).toEqual(none)
    expect(await readSourceMetadata(blob(makeJpeg(10, 10)), 'png')).toEqual(none)
  })
})

describe('exifForReencodedImage', () => {
  for (const littleEndian of [true, false]) {
    it(`sets orientation upright, updates the size and drops the thumbnail (${littleEndian ? 'II' : 'MM'})`, () => {
      const tiff = makeTiff(littleEndian)
      const out = exifForReencodedImage(tiff, { width: 300, height: 600 })!
      const v = new DataView(out.buffer, out.byteOffset)
      expect(v.getUint16(18, littleEndian)).toBe(1) // Orientation
      expect(v.getUint32(62, littleEndian)).toBe(300) // PixelXDimension (LONG)
      expect(v.getUint16(74, littleEndian)).toBe(600) // PixelYDimension (SHORT)
      expect(v.getUint32(34, littleEndian)).toBe(0) // IFD1 unlinked
      // Nothing else changed - e.g. the date taken bytes are intact.
      const changed = [...out].flatMap((b, i) => (b !== tiff[i] ? [i] : []))
      expect(changed.every((i) => [18, 19, 34, 35, 36, 37, 62, 63, 64, 65, 74, 75].includes(i))).toBe(true)
      expect(tiff[18] === 6 || tiff[19] === 6).toBe(true) // the input wasn't modified
    })
  }

  it('rejects data that is not EXIF', () => {
    expect(exifForReencodedImage(enc('nope nope nope'), { width: 1, height: 1 })).toBeNull()
  })
})

describe('xmpForReencodedImage', () => {
  it('sets orientation and size, leaving everything else alone', () => {
    const out = new TextDecoder().decode(xmpForReencodedImage(XMP, { width: 300, height: 600 }))
    expect(out).toContain('tiff:Orientation="1"')
    expect(out).toContain('exif:PixelXDimension="300"')
    expect(out).toContain('xmp:Rating="5"')
  })
})

describe('insertMetadata / withSourceMetadata', () => {
  it('writes metadata into a JPEG after its JFIF header, readable back out', async () => {
    const tiff = makeTiff(true)
    const out = insertMetadata(makeJpeg(600, 300), { exif: tiff, xmp: XMP })
    expect(out.subarray(2, 4)).toEqual(new Uint8Array([0xff, 0xe0])) // JFIF still first
    expect(await readSourceMetadata(blob(out), 'jpeg')).toEqual({ exif: tiff, xmp: XMP })
    expect(jpegDimensions(out)).toEqual({ width: 600, height: 300 })
  })

  it('skips a block too big for one JPEG segment instead of corrupting the file', () => {
    const jpeg = makeJpeg(10, 10)
    const huge = new Uint8Array(70_000)
    expect(insertMetadata(jpeg, { exif: null, xmp: huge })).toEqual(jpeg)
  })

  it('carries HEIC metadata onto a re-encoded JPEG, adjusted to the new image', async () => {
    const source = await readSourceMetadata(blob(makeHeif(makeTiff(false), XMP)), 'heic')
    const reencoded = blob(makeJpeg(300, 600)) // e.g. the rotated decode
    const result = new Uint8Array(await (await withSourceMetadata(reencoded, source)).arrayBuffer())
    const carried = await readSourceMetadata(blob(result), 'jpeg')
    const v = new DataView(carried.exif!.buffer, carried.exif!.byteOffset)
    expect(v.getUint16(18, false)).toBe(1)
    expect(v.getUint32(62, false)).toBe(300)
    expect(new TextDecoder().decode(carried.exif!.subarray(82, 101))).toBe('2019:03:08 22:08:37')
    expect(new TextDecoder().decode(carried.xmp!)).toContain('xmp:Rating="5"')
  })
})

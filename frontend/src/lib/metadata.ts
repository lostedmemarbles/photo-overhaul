// Carries a photo's metadata over to a re-encoded JPEG.
//
// Every option that changes a photo (Convert HEIC, Reduce quality, Pad to
// square) has to draw it onto a canvas and save the canvas as a new JPEG -
// the only way a browser can re-encode an image. A canvas holds pixels only,
// so the new file comes out with no metadata at all: no date taken, camera,
// GPS location, exposure settings, etc. This reads the original file's EXIF
// and XMP blocks and writes them into the new JPEG, changing only what the
// re-encode made untrue:
// - Orientation becomes 1 (upright): the browser already applied the
//   rotation when decoding, so the pixels are upright. Keeping the old value
//   would make viewers rotate the photo a second time.
// - The pixel dimensions are updated to the new image's size.
// - EXIF's embedded preview thumbnail is dropped: it still shows the old,
//   unrotated/unpadded image, and some viewers (e.g. Windows Explorer) show
//   it in place of the real photo.
// The ICC color profile is deliberately not copied: the canvas converts
// pixels to sRGB, so the original profile (e.g. an iPhone's Display P3)
// would no longer describe them and colors would shift.

export interface PhotoMetadata {
  exif: Uint8Array | null // TIFF-structured EXIF block, starting with "II*\0" or "MM\0*"
  xmp: Uint8Array | null // XMP packet (XML)
}

const NO_METADATA: PhotoMetadata = { exif: null, xmp: null }

const EXIF_HEADER = new TextEncoder().encode('Exif\0\0')
const XMP_HEADER = new TextEncoder().encode('http://ns.adobe.com/xap/1.0/\0')
// A JPEG segment's length field is 16 bits and counts itself.
const MAX_SEGMENT_PAYLOAD = 0xffff - 2

type ReadRange = (start: number, end: number) => Promise<Uint8Array>

function startsWith(bytes: Uint8Array, prefix: Uint8Array, at = 0): boolean {
  if (bytes.length < at + prefix.length) return false
  return prefix.every((b, i) => bytes[at + i] === b)
}

const fourCC = (b: Uint8Array, at: number) => String.fromCharCode(b[at], b[at + 1], b[at + 2], b[at + 3])
const u16 = (b: Uint8Array, at: number) => (b[at] << 8) | b[at + 1]
const u32 = (b: Uint8Array, at: number) => ((b[at] << 24) >>> 0) + (b[at + 1] << 16) + (b[at + 2] << 8) + b[at + 3]
function uintN(b: Uint8Array, at: number, size: number): number {
  if (size === 0) return 0
  if (size === 2) return u16(b, at)
  if (size === 4) return u32(b, at)
  if (size === 8) return u32(b, at) * 2 ** 32 + u32(b, at + 4)
  throw new Error(`unsupported field size ${size}`)
}

function isTiff(b: Uint8Array): boolean {
  return (
    b.length >= 8 &&
    ((b[0] === 0x49 && b[1] === 0x49 && b[2] === 0x2a && b[3] === 0) ||
      (b[0] === 0x4d && b[1] === 0x4d && b[2] === 0 && b[3] === 0x2a))
  )
}

/** Reads the EXIF and XMP blocks from a JPEG's APP1 segments. */
async function readJpegMetadata(read: ReadRange, size: number): Promise<PhotoMetadata> {
  const result: PhotoMetadata = { exif: null, xmp: null }
  let pos = 2 // after SOI
  while (pos + 4 <= size) {
    const head = await read(pos, pos + 4)
    if (head[0] !== 0xff) break
    const marker = head[1]
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      pos += 2 // standalone markers have no length
      continue
    }
    if (marker === 0xda || marker === 0xd9) break // image data starts - metadata only comes before it
    const length = u16(head, 2)
    if (marker === 0xe1) {
      const body = await read(pos + 4, pos + 2 + length)
      if (!result.exif && startsWith(body, EXIF_HEADER)) {
        const tiff = body.slice(EXIF_HEADER.length)
        if (isTiff(tiff)) result.exif = tiff
      } else if (!result.xmp && startsWith(body, XMP_HEADER)) {
        result.xmp = body.slice(XMP_HEADER.length)
      }
    }
    pos += 2 + length
  }
  return result
}

interface Box {
  type: string
  start: number // absolute offset of the box
  dataStart: number // absolute offset of its payload
  end: number
}

/** Lists the boxes in bytes[from, to), whose positions are offset by `base`. */
function listBoxes(bytes: Uint8Array, from: number, to: number, base = 0): Box[] {
  const boxes: Box[] = []
  let pos = from
  while (pos + 8 <= to) {
    let size = u32(bytes, pos)
    const type = fourCC(bytes, pos + 4)
    let header = 8
    if (size === 1) {
      size = uintN(bytes, pos + 8, 8)
      header = 16
    } else if (size === 0) {
      size = to - pos
    }
    if (size < header) break
    boxes.push({ type, start: base + pos, dataStart: base + pos + header, end: base + pos + size })
    pos += size
  }
  return boxes
}

/**
 * Reads the EXIF and XMP items from a HEIC/HEIF file. These live as "items"
 * listed in the `meta` box: `iinf` says which item is which, `iloc` says
 * where each item's bytes are in the file.
 */
async function readHeifMetadata(read: ReadRange, size: number): Promise<PhotoMetadata> {
  // Find the top-level meta box (normally right after ftyp).
  let metaBox: Box | undefined
  let pos = 0
  while (pos + 16 <= size && !metaBox) {
    const head = await read(pos, pos + 16)
    const [box] = listBoxes(head, 0, 16, pos)
    if (!box) break
    if (box.type === 'meta') metaBox = box
    pos = box.end
  }
  if (!metaBox) return NO_METADATA
  const meta = await read(metaBox.start, metaBox.end)
  const rel = (abs: number) => abs - metaBox!.start
  // meta is a "full box": 4 bytes of version/flags before its children.
  const children = listBoxes(meta, rel(metaBox.dataStart) + 4, meta.length, metaBox.start)
  const iinf = children.find((b) => b.type === 'iinf')
  const iloc = children.find((b) => b.type === 'iloc')
  const idat = children.find((b) => b.type === 'idat')
  if (!iinf || !iloc) return NO_METADATA

  // iinf: which item id is the EXIF block, and which is XMP.
  let exifId: number | null = null
  let xmpId: number | null = null
  {
    const at = rel(iinf.dataStart)
    const version = meta[at]
    const entriesAt = at + 4 + (version === 0 ? 2 : 4)
    for (const infe of listBoxes(meta, entriesAt, rel(iinf.end), metaBox.start)) {
      if (infe.type !== 'infe') continue
      const p = rel(infe.dataStart)
      const v = meta[p]
      if (v < 2) continue
      const idSize = v === 2 ? 2 : 4
      const id = uintN(meta, p + 4, idSize)
      const itemType = fourCC(meta, p + 4 + idSize + 2)
      if (itemType === 'Exif') exifId = id
      if (itemType === 'mime') {
        // item_name then content_type, both NUL-terminated
        let s = p + 4 + idSize + 2 + 4
        while (s < rel(infe.end) && meta[s] !== 0) s++
        const typeStart = s + 1
        let e = typeStart
        while (e < rel(infe.end) && meta[e] !== 0) e++
        const contentType = new TextDecoder().decode(meta.subarray(typeStart, e))
        if (contentType === 'application/rdf+xml') xmpId = id
      }
    }
  }
  if (exifId === null && xmpId === null) return NO_METADATA

  // iloc: where those items' bytes are.
  const locations = new Map<number, Array<{ offset: number; length: number; inIdat: boolean }>>()
  {
    let p = rel(iloc.dataStart)
    const version = meta[p]
    p += 4
    const offsetSize = meta[p] >> 4
    const lengthSize = meta[p] & 0xf
    const baseOffsetSize = meta[p + 1] >> 4
    const indexSize = version === 1 || version === 2 ? meta[p + 1] & 0xf : 0
    p += 2
    const itemCount = version < 2 ? u16(meta, p) : u32(meta, p)
    p += version < 2 ? 2 : 4
    for (let i = 0; i < itemCount; i++) {
      const id = version < 2 ? u16(meta, p) : u32(meta, p)
      p += version < 2 ? 2 : 4
      let constructionMethod = 0
      if (version === 1 || version === 2) {
        constructionMethod = u16(meta, p) & 0xf
        p += 2
      }
      p += 2 // data_reference_index
      const baseOffset = uintN(meta, p, baseOffsetSize)
      p += baseOffsetSize
      const extentCount = u16(meta, p)
      p += 2
      const extents: Array<{ offset: number; length: number; inIdat: boolean }> = []
      for (let e = 0; e < extentCount; e++) {
        p += indexSize
        const offset = uintN(meta, p, offsetSize)
        p += offsetSize
        const length = uintN(meta, p, lengthSize)
        p += lengthSize
        extents.push({ offset: baseOffset + offset, length, inIdat: constructionMethod === 1 })
      }
      if (constructionMethod <= 1) locations.set(id, extents)
    }
  }

  const readItem = async (id: number | null): Promise<Uint8Array | null> => {
    if (id === null) return null
    const extents = locations.get(id)
    if (!extents || extents.length === 0) return null
    const parts: Uint8Array[] = []
    for (const { offset, length, inIdat } of extents) {
      if (inIdat) {
        if (!idat) return null
        parts.push(meta.slice(rel(idat.dataStart) + offset, rel(idat.dataStart) + offset + length))
      } else {
        parts.push(await read(offset, offset + length))
      }
    }
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
    let at = 0
    for (const part of parts) {
      out.set(part, at)
      at += part.length
    }
    return out
  }

  // The EXIF item starts with a 4-byte offset to the TIFF header.
  const exifItem = await readItem(exifId)
  let exif: Uint8Array | null = null
  if (exifItem && exifItem.length > 4) {
    const tiff = exifItem.slice(4 + u32(exifItem, 0))
    if (isTiff(tiff)) exif = tiff
  }
  return { exif, xmp: await readItem(xmpId) }
}

/** Reads a photo's EXIF and XMP. Never throws: unreadable metadata is just absent. */
export async function readSourceMetadata(file: Blob, kind: 'jpeg' | 'heic' | 'png' | null): Promise<PhotoMetadata> {
  const read: ReadRange = async (start, end) =>
    new Uint8Array(await file.slice(start, Math.min(end, file.size)).arrayBuffer())
  try {
    if (kind === 'jpeg') return await readJpegMetadata(read, file.size)
    if (kind === 'heic') return await readHeifMetadata(read, file.size)
  } catch {
    // malformed or truncated - carry nothing over rather than fail the photo
  }
  return NO_METADATA
}

/** Stored pixel dimensions of a JPEG, from its SOF segment. */
export function jpegDimensions(jpeg: Uint8Array): { width: number; height: number } | null {
  let i = 2
  while (i + 9 < jpeg.length) {
    if (jpeg[i] !== 0xff) return null
    const marker = jpeg[i + 1]
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
    if (isSof) return { height: u16(jpeg, i + 5), width: u16(jpeg, i + 7) }
    i += 2 + u16(jpeg, i + 2)
  }
  return null
}

const TAG_ORIENTATION = 0x0112
const TAG_EXIF_IFD = 0x8769
const TAG_PIXEL_X = 0xa002
const TAG_PIXEL_Y = 0xa003
const TYPE_SHORT = 3
const TYPE_LONG = 4

/**
 * Returns a copy of a TIFF-structured EXIF block made true for the re-encoded
 * image: Orientation 1, the new pixel size, and no embedded thumbnail. Every
 * other byte is left as-is, so all other tags - including maker notes, whose
 * internal offsets depend on their position - survive intact.
 */
export function exifForReencodedImage(tiff: Uint8Array, size: { width: number; height: number }): Uint8Array | null {
  if (!isTiff(tiff)) return null
  const out = tiff.slice()
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength)
  const le = out[0] === 0x49
  const get16 = (at: number) => view.getUint16(at, le)
  const get32 = (at: number) => view.getUint32(at, le)

  const setValue = (entryAt: number, value: number) => {
    const type = get16(entryAt + 2)
    if (type === TYPE_SHORT) view.setUint16(entryAt + 8, value, le)
    else if (type === TYPE_LONG) view.setUint32(entryAt + 8, value, le)
  }
  const entries = (ifdAt: number): number[] => {
    if (ifdAt + 2 > out.length) return []
    const count = get16(ifdAt)
    if (ifdAt + 2 + count * 12 + 4 > out.length) return []
    return Array.from({ length: count }, (_, i) => ifdAt + 2 + i * 12)
  }

  const ifd0 = get32(4)
  const ifd0Entries = entries(ifd0)
  if (ifd0Entries.length === 0) return null
  for (const e of ifd0Entries) {
    const tag = get16(e)
    if (tag === TAG_ORIENTATION) setValue(e, 1)
    if (tag === TAG_EXIF_IFD) {
      for (const x of entries(get32(e + 8))) {
        if (get16(x) === TAG_PIXEL_X) setValue(x, size.width)
        if (get16(x) === TAG_PIXEL_Y) setValue(x, size.height)
      }
    }
  }
  // Unlink IFD1 (the embedded thumbnail). Its bytes stay, unreferenced.
  view.setUint32(ifd0 + 2 + ifd0Entries.length * 12, 0, le)
  return out
}

/** XMP can repeat the orientation and size too - keep them consistent with EXIF. */
export function xmpForReencodedImage(xmp: Uint8Array, size: { width: number; height: number }): Uint8Array {
  const text = new TextDecoder().decode(xmp)
  const set = (s: string, name: string, value: number) =>
    s
      .replace(new RegExp(`(${name}\\s*=\\s*["'])\\d+(["'])`, 'g'), `$1${value}$2`)
      .replace(new RegExp(`(<${name}>)\\d+(</${name}>)`, 'g'), `$1${value}$2`)
  let updated = set(text, 'tiff:Orientation', 1)
  updated = set(updated, 'exif:PixelXDimension', size.width)
  updated = set(updated, 'exif:PixelYDimension', size.height)
  return updated === text ? xmp : new TextEncoder().encode(updated)
}

function app1(header: Uint8Array, payload: Uint8Array): Uint8Array | null {
  const length = header.length + payload.length
  if (length > MAX_SEGMENT_PAYLOAD) return null // won't fit in one segment
  const seg = new Uint8Array(4 + length)
  seg.set([0xff, 0xe1, (length + 2) >> 8, (length + 2) & 0xff])
  seg.set(header, 4)
  seg.set(payload, 4 + header.length)
  return seg
}

/** Inserts EXIF/XMP APP1 segments into a JPEG, after SOI and any JFIF APP0. */
export function insertMetadata(jpeg: Uint8Array, metadata: PhotoMetadata): Uint8Array {
  const segments = [
    metadata.exif ? app1(EXIF_HEADER, metadata.exif) : null,
    metadata.xmp ? app1(XMP_HEADER, metadata.xmp) : null,
  ].filter((s): s is Uint8Array => s !== null)
  if (segments.length === 0) return jpeg
  let at = 2
  if (jpeg[2] === 0xff && jpeg[3] === 0xe0) at = 4 + u16(jpeg, 4)
  const out = new Uint8Array(jpeg.length + segments.reduce((n, s) => n + s.length, 0))
  out.set(jpeg.subarray(0, at), 0)
  let pos = at
  for (const s of segments) {
    out.set(s, pos)
    pos += s.length
  }
  out.set(jpeg.subarray(at), pos)
  return out
}

/** Returns the re-encoded JPEG with the original photo's metadata carried over. */
export async function withSourceMetadata(jpeg: Blob, metadata: PhotoMetadata): Promise<Blob> {
  if (!metadata.exif && !metadata.xmp) return jpeg
  const bytes = new Uint8Array(await jpeg.arrayBuffer())
  const size = jpegDimensions(bytes)
  if (!size) return jpeg
  const result = insertMetadata(bytes, {
    exif: metadata.exif ? exifForReencodedImage(metadata.exif, size) : null,
    xmp: metadata.xmp ? xmpForReencodedImage(metadata.xmp, size) : null,
  })
  // `result` is always backed by a plain ArrayBuffer (built with new Uint8Array above).
  return new Blob([result as Uint8Array<ArrayBuffer>], { type: 'image/jpeg' })
}

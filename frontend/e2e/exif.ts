import exifr from 'exifr'

// Helpers for building test JPEGs with known EXIF metadata, and for reading
// back what a processed file kept.

type Entry = { tag: number; type: 'ascii' | 'short' | 'long' | 'rational'; value: string | number[] }

const TYPE_CODE = { ascii: 2, short: 3, long: 4, rational: 5 } as const

function valueBytes(e: Entry): Buffer {
  if (e.type === 'ascii') return Buffer.from(`${e.value}\0`, 'latin1')
  const nums = e.value as number[]
  if (e.type === 'short') {
    const b = Buffer.alloc(nums.length * 2)
    nums.forEach((n, i) => b.writeUInt16LE(n, i * 2))
    return b
  }
  // long, or rational (stored as [numerator, denominator] pairs of longs)
  const b = Buffer.alloc(nums.length * 4)
  nums.forEach((n, i) => b.writeUInt32LE(n, i * 4))
  return b
}

function count(e: Entry): number {
  if (e.type === 'ascii') return (e.value as string).length + 1
  return e.type === 'rational' ? (e.value as number[]).length / 2 : (e.value as number[]).length
}

const ifdSize = (entries: Entry[]) =>
  2 + entries.length * 12 + 4 + entries.reduce((n, e) => {
    const len = valueBytes(e).length
    return n + (len > 4 ? len + (len % 2) : 0)
  }, 0)

/** Encodes one IFD (little-endian) that will sit at `offset` in the TIFF block. */
function writeIfd(entries: Entry[], offset: number): Buffer {
  const out = Buffer.alloc(ifdSize(entries))
  out.writeUInt16LE(entries.length, 0)
  let dataAt = 2 + entries.length * 12 + 4
  entries.forEach((e, i) => {
    const at = 2 + i * 12
    const bytes = valueBytes(e)
    out.writeUInt16LE(e.tag, at)
    out.writeUInt16LE(TYPE_CODE[e.type], at + 2)
    out.writeUInt32LE(count(e), at + 4)
    if (bytes.length <= 4) {
      bytes.copy(out, at + 8)
    } else {
      out.writeUInt32LE(offset + dataAt, at + 8)
      bytes.copy(out, dataAt)
      dataAt += bytes.length + (bytes.length % 2)
    }
  })
  return out // next-IFD pointer left as 0
}

export interface TestExif {
  dateTaken: string // EXIF format, e.g. '2019:03:08 22:08:37'
  make: string
  model: string
  orientation: number // 1-8
  latitude: number // degrees, north positive
  longitude: number // degrees, east positive
}

const dms = (deg: number) => {
  const a = Math.abs(deg)
  const d = Math.floor(a)
  const m = Math.floor((a - d) * 60)
  const s = Math.round(((a - d) * 60 - m) * 60 * 100)
  return [d, 1, m, 1, s, 100]
}

/** Builds an EXIF APP1 segment (marker included) carrying the given fields. */
export function buildExifSegment(exif: TestExif): Buffer {
  const exifIfd: Entry[] = [{ tag: 0x9003, type: 'ascii', value: exif.dateTaken }]
  const gpsIfd: Entry[] = [
    { tag: 0x0001, type: 'ascii', value: exif.latitude >= 0 ? 'N' : 'S' },
    { tag: 0x0002, type: 'rational', value: dms(exif.latitude) },
    { tag: 0x0003, type: 'ascii', value: exif.longitude >= 0 ? 'E' : 'W' },
    { tag: 0x0004, type: 'rational', value: dms(exif.longitude) },
  ]
  const ifd0 = (exifAt: number, gpsAt: number): Entry[] => [
    { tag: 0x010f, type: 'ascii', value: exif.make },
    { tag: 0x0110, type: 'ascii', value: exif.model },
    { tag: 0x0112, type: 'short', value: [exif.orientation] },
    { tag: 0x8769, type: 'long', value: [exifAt] },
    { tag: 0x8825, type: 'long', value: [gpsAt] },
  ]
  const ifd0At = 8
  const exifAt = ifd0At + ifdSize(ifd0(0, 0))
  const gpsAt = exifAt + ifdSize(exifIfd)
  const tiff = Buffer.concat([
    Buffer.from([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00]), // "II", 42, IFD0 at 8
    writeIfd(ifd0(exifAt, gpsAt), ifd0At),
    writeIfd(exifIfd, exifAt),
    writeIfd(gpsIfd, gpsAt),
  ])
  const body = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff])
  const header = Buffer.alloc(4)
  header.writeUInt16BE(0xffe1, 0)
  header.writeUInt16BE(body.length + 2, 2)
  return Buffer.concat([header, body])
}

/** Inserts an APP1 segment into a JPEG, after SOI and any APP0 (JFIF). */
export function withExif(jpeg: Buffer, app1: Buffer): Buffer {
  let at = 2
  if (jpeg[2] === 0xff && jpeg[3] === 0xe0) at = 4 + jpeg.readUInt16BE(4)
  return Buffer.concat([jpeg.subarray(0, at), app1, jpeg.subarray(at)])
}

/** Stored pixel dimensions of a JPEG, from its SOF segment. */
export function jpegDimensions(jpeg: Buffer): { width: number; height: number } {
  let i = 2
  while (i + 9 < jpeg.length) {
    const marker = jpeg[i + 1]
    const isSof = marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)
    if (isSof) return { height: jpeg.readUInt16BE(i + 5), width: jpeg.readUInt16BE(i + 7) }
    i += 2 + jpeg.readUInt16BE(i + 2)
  }
  throw new Error('No SOF segment found - not a JPEG?')
}

export interface ReadMetadata {
  dateTaken: string | null // ISO, second precision
  camera: string | null
  gps: string | null // "lat,lon" to 4 decimals
  orientation: number // 1 if absent
}

export async function readMetadata(file: Buffer): Promise<ReadMetadata> {
  let tags: Record<string, unknown> | undefined
  try {
    tags = await exifr.parse(file, { tiff: true, exif: true, gps: true, translateValues: false })
  } catch {
    tags = undefined
  }
  const date = tags?.DateTimeOriginal as Date | undefined
  const lat = tags?.latitude as number | undefined
  const lon = tags?.longitude as number | undefined
  return {
    // exifr reads EXIF dates as local time, so format in local time too.
    dateTaken: date
      ? new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 19)
      : null,
    camera: tags?.Make ? `${tags.Make} ${tags.Model ?? ''}`.trim() : null,
    gps: lat != null && lon != null ? `${lat.toFixed(4)},${lon.toFixed(4)}` : null,
    orientation: (tags?.Orientation as number | undefined) ?? 1,
  }
}

/** Width x height as the photo is meant to be seen, after its EXIF orientation. */
export function displayedSize(jpeg: Buffer, orientation: number): string {
  const { width, height } = jpegDimensions(jpeg)
  return orientation >= 5 ? `${height}x${width}` : `${width}x${height}`
}

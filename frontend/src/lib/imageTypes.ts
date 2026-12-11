export const ACCEPTED_IMAGE_EXTENSIONS = ['.heic', '.heif', '.jpg', '.jpeg', '.png']

const EXTENSION_TO_MIME: Record<string, string> = {
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
}

export function isImageFilename(name: string): boolean {
  const lower = name.toLowerCase()
  return ACCEPTED_IMAGE_EXTENSIONS.some((ext) => lower.endsWith(ext))
}

export function mimeTypeForFilename(name: string): string {
  const lower = name.toLowerCase()
  const ext = ACCEPTED_IMAGE_EXTENSIONS.find((e) => lower.endsWith(e))
  return (ext && EXTENSION_TO_MIME[ext]) || 'application/octet-stream'
}

export type ImageFormat = 'jpeg' | 'png' | 'heic'

const EXTENSIONS_FOR_FORMAT: Record<ImageFormat, string[]> = {
  jpeg: ['.jpg', '.jpeg'],
  png: ['.png'],
  heic: ['.heic', '.heif'],
}

// ISO-BMFF brands that mean HEIC/HEIF. 'mif1'/'msf1' are generic and also
// used by AVIF, so those only count if an AVIF brand isn't listed too.
const HEIF_BRANDS = ['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'hevm', 'hevs', 'mif1', 'msf1']
const AVIF_BRANDS = ['avif', 'avis']

/** How many leading bytes sniffImageFormat needs. */
export const SNIFF_BYTES = 64

/** Identifies a file's real format from its leading bytes, regardless of its
 *  name - or null if it isn't one we recognize. */
export function sniffImageFormat(bytes: Uint8Array): ImageFormat | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg'
  if (
    bytes.length >= 8 &&
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((b, i) => bytes[i] === b)
  ) {
    return 'png'
  }
  // HEIF: a leading 'ftyp' box listing a major brand plus compatible brands.
  const ascii = (start: number) => String.fromCharCode(...bytes.subarray(start, start + 4))
  if (bytes.length >= 12 && ascii(4) === 'ftyp') {
    const boxSize = (bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3]
    const end = Math.min(boxSize > 0 ? boxSize : bytes.length, bytes.length)
    const brands = [ascii(8)]
    for (let i = 16; i + 4 <= end; i += 4) brands.push(ascii(i)) // skip minor version at 12-15
    if (brands.some((b) => AVIF_BRANDS.includes(b))) return null
    if (brands.some((b) => HEIF_BRANDS.includes(b))) return 'heic'
  }
  return null
}

/** Swaps a filename's extension for one matching its real format, if they
 *  disagree (e.g. a JPEG saved as IMG_0498.heic becomes IMG_0498.jpg). */
export function filenameForFormat(name: string, format: ImageFormat | null): string {
  if (!format) return name
  const lower = name.toLowerCase()
  if (EXTENSIONS_FOR_FORMAT[format].some((ext) => lower.endsWith(ext))) return name
  return `${name.replace(/\.[^./\\]+$/, '')}${EXTENSIONS_FOR_FORMAT[format][0]}`
}

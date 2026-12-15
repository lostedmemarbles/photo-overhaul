import { expect, test, type Page } from '@playwright/test'
import fs from 'node:fs'
import path from 'node:path'
import JSZip from 'jszip'
import { buildExifSegment, displayedSize, jpegDimensions, readMetadata, withExif, type TestExif } from './exif'

// Checks a photo's metadata before and after each action: date taken, camera,
// GPS location and orientation. Test images are generated here (no personal
// photos in the repo); set PHOTO_FIXTURES_DIR to a folder of real photos to
// also cover HEIC conversion.

const EXIF: TestExif = {
  dateTaken: '2019:03:08 22:08:37',
  make: 'TestMake',
  model: 'TestCam 1',
  orientation: 6, // stored sideways: shown rotated 90° clockwise
  latitude: 40.6892,
  longitude: -74.0445,
}
const EXPECTED_DATE = '2019-03-08T22:08:37'
const EXPECTED_CAMERA = 'TestMake TestCam 1'
const EXPECTED_GPS = '40.6892,-74.0445'

type Upload = { name: string; mimeType: string; buffer: Buffer }

/** Draws a noisy 600x300 image in the browser and returns it as JPEG or PNG. */
async function drawImage(page: Page, type: 'image/jpeg' | 'image/png'): Promise<Buffer> {
  const bytes = await page.evaluate(async (type) => {
    const canvas = document.createElement('canvas')
    canvas.width = 600
    canvas.height = 300
    const ctx = canvas.getContext('2d')!
    let seed = 1
    for (let y = 0; y < 300; y += 4) {
      for (let x = 0; x < 600; x += 4) {
        seed = (seed * 16807) % 2147483647
        ctx.fillStyle = `hsl(${(x / 600) * 360}, 70%, ${30 + (seed % 40)}%)`
        ctx.fillRect(x, y, 4, 4)
      }
    }
    const blob = await new Promise<Blob>((r) => canvas.toBlob((b) => r(b!), type, 0.95))
    return [...new Uint8Array(await blob.arrayBuffer())]
  }, type)
  return Buffer.from(bytes)
}

async function makeFixtures(page: Page) {
  await page.goto('/')
  const jpeg = withExif(await drawImage(page, 'image/jpeg'), buildExifSegment(EXIF))
  const png = await drawImage(page, 'image/png')
  return { jpeg, png }
}

/** Uploads files with the given options checked, processes them, downloads the zip, returns its files by name. */
async function processAndDownload(
  page: Page,
  uploads: Upload[],
  options: { check?: string[]; quality?: number } = {},
): Promise<Map<string, Buffer>> {
  await page.goto('/')
  for (const label of options.check ?? []) await page.getByLabel(label).check()
  if (options.quality !== undefined) await page.locator('input[type="range"]').fill(String(options.quality))
  await page.locator('input[type="file"]').setInputFiles(uploads)
  await page.getByRole('button', { name: 'Process', exact: true }).click()
  await page.getByAltText('Processing').waitFor({ state: 'detached' })
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'Download organized zip' }).click(),
  ])
  const zip = await JSZip.loadAsync(fs.readFileSync(await download.path()))
  const files = new Map<string, Buffer>()
  for (const entry of Object.values(zip.files)) {
    if (!entry.dir) files.set(path.basename(entry.name), Buffer.from(await entry.async('uint8array')))
  }
  return files
}

/** The output must look the same way up as the input did. */
function expectSameWayUp(output: Buffer, outputOrientation: number, input: Buffer) {
  expect(displayedSize(output, outputOrientation)).toBe(displayedSize(input, EXIF.orientation))
}

test.describe('metadata', () => {
  test('the test image really carries the metadata the other tests look for', async ({ page }) => {
    const { jpeg } = await makeFixtures(page)
    expect(await readMetadata(jpeg)).toEqual({
      dateTaken: EXPECTED_DATE,
      camera: EXPECTED_CAMERA,
      gps: EXPECTED_GPS,
      orientation: 6,
    })
    expect(displayedSize(jpeg, 6)).toBe('300x600')
  })

  test('with no options, photos come out byte-for-byte identical, metadata and all', async ({ page }) => {
    const { jpeg, png } = await makeFixtures(page)
    const out = await processAndDownload(page, [
      { name: 'photo.jpg', mimeType: 'image/jpeg', buffer: jpeg },
      { name: 'graphic.png', mimeType: 'image/png', buffer: png },
    ])
    expect(out.get('photo.jpg')?.equals(jpeg)).toBe(true)
    expect(out.get('graphic.png')?.equals(png)).toBe(true)
  })

  test('a misnamed file is renamed but otherwise untouched, metadata and all', async ({ page }) => {
    const { jpeg } = await makeFixtures(page)
    const out = await processAndDownload(page, [{ name: 'misnamed.heic', mimeType: 'image/heic', buffer: jpeg }])
    expect([...out.keys()]).toEqual(['misnamed.jpg'])
    expect(out.get('misnamed.jpg')!.equals(jpeg)).toBe(true)

    // The list says its type was fixed (not "unchanged"), and the tooltip says how.
    const status = page.locator('tbody tr', { hasText: 'misnamed.heic' }).locator('td').last().locator('span')
    await expect(status).toHaveText('type fixed')
    await expect(status).toHaveAttribute('title', /really a JPEG file, but it was named \.heic.*changed to \.jpg.*unchanged/)
  })

  test('a misnamed file that is also re-encoded shows both', async ({ page }) => {
    const { jpeg } = await makeFixtures(page)
    const out = await processAndDownload(page, [{ name: 'misnamed.heic', mimeType: 'image/heic', buffer: jpeg }], {
      check: ['Pad to square (1:1)'],
    })
    expect([...out.keys()]).toEqual(['misnamed.jpg'])
    const status = page.locator('tbody tr', { hasText: 'misnamed.heic' }).locator('td').last().locator('span')
    await expect(status).toHaveText('converted, type fixed')
    await expect(status).toHaveAttribute('title', /changed this file's bytes[\s\S]*really a JPEG file.*processed as a JPEG/)
  })

  test('Reduce quality leaves PNGs byte-for-byte identical', async ({ page }) => {
    const { png } = await makeFixtures(page)
    const out = await processAndDownload(page, [{ name: 'graphic.png', mimeType: 'image/png', buffer: png }], {
      check: ['Reduce quality to save space'],
      quality: 50,
    })
    expect(out.get('graphic.png')!.equals(png)).toBe(true)
  })

  test('Reduce quality keeps date taken, camera and GPS, and the photo the right way up', async ({ page }) => {
    const { jpeg } = await makeFixtures(page)
    const out = await processAndDownload(page, [{ name: 'photo.jpg', mimeType: 'image/jpeg', buffer: jpeg }], {
      check: ['Reduce quality to save space'],
      quality: 50,
    })
    const output = out.get('photo.jpg')!
    expect(output.length).toBeLessThan(jpeg.length) // really re-encoded
    const meta = await readMetadata(output)
    expectSameWayUp(output, meta.orientation, jpeg)
    expect(meta.dateTaken).toBe(EXPECTED_DATE)
    expect(meta.camera).toBe(EXPECTED_CAMERA)
    expect(meta.gps).toBe(EXPECTED_GPS)
  })

  test('Pad to square keeps date taken, camera and GPS, and pads the right way up', async ({ page }) => {
    const { jpeg } = await makeFixtures(page)
    const out = await processAndDownload(page, [{ name: 'photo.jpg', mimeType: 'image/jpeg', buffer: jpeg }], {
      check: ['Pad to square (1:1)'],
    })
    const output = out.get('photo.jpg')!
    const meta = await readMetadata(output)
    expect(jpegDimensions(output)).toEqual({ width: 600, height: 600 })
    expect(meta.orientation).toBe(1) // padding is drawn upright, so no rotation flag may remain
    expect(meta.dateTaken).toBe(EXPECTED_DATE)
    expect(meta.camera).toBe(EXPECTED_CAMERA)
    expect(meta.gps).toBe(EXPECTED_GPS)
  })
})

// Real HEIC photos can't be generated here, so this part runs only when
// pointed at a folder of them: PHOTO_FIXTURES_DIR=C:/path/to/photos.
const fixturesDir = process.env.PHOTO_FIXTURES_DIR
const realHeics = fixturesDir
  ? fs.readdirSync(fixturesDir).filter((f) => /\.hei[cf]$/i.test(f)).slice(0, 3)
  : []

test.describe('metadata (real HEIC photos)', () => {
  test.skip(!fixturesDir, 'set PHOTO_FIXTURES_DIR to a folder with HEIC photos to run these')

  test('Convert HEIC keeps date taken, camera and GPS', async ({ page }) => {
    const uploads: Upload[] = []
    const before = new Map<string, Awaited<ReturnType<typeof readMetadata>>>()
    for (const name of realHeics) {
      const buffer = fs.readFileSync(path.join(fixturesDir!, name))
      const meta = await readMetadata(buffer)
      if (!meta.dateTaken) continue // nothing to compare against
      uploads.push({ name, mimeType: 'image/heic', buffer })
      before.set(name.replace(/\.[^.]+$/, '.jpg'), meta)
    }
    test.skip(uploads.length === 0, 'no HEIC photos with a date taken in PHOTO_FIXTURES_DIR')

    const out = await processAndDownload(page, uploads, { check: ['Convert HEIC to JPEG'] })
    for (const [name, original] of before) {
      const output = out.get(name)
      expect(output, `${name} missing from the zip`).toBeDefined()
      const meta = await readMetadata(output!)
      expect.soft(meta.dateTaken, `${name} date taken`).toBe(original.dateTaken)
      expect.soft(meta.camera, `${name} camera`).toBe(original.camera)
      expect.soft(meta.gps, `${name} GPS`).toBe(original.gps)
      expect.soft(meta.orientation, `${name} orientation (pixels are already upright)`).toBe(1)
    }
  })
})

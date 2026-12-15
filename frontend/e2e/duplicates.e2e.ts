import { expect, test, type Page } from '@playwright/test'
import fs from 'node:fs'
import JSZip from 'jszip'

// Your own include/exclude choices on duplicates must stick, and turning
// duplicate checking off must bring back what auto-remove had excluded.

async function drawJpeg(page: Page, color: string): Promise<Buffer> {
  const bytes = await page.evaluate(async (color) => {
    const canvas = document.createElement('canvas')
    canvas.width = 40
    canvas.height = 20
    const ctx = canvas.getContext('2d')!
    ctx.fillStyle = color
    ctx.fillRect(0, 0, 40, 20)
    const blob = await new Promise<Blob>((r) => canvas.toBlob((b) => r(b!), 'image/jpeg'))
    return [...new Uint8Array(await blob.arrayBuffer())]
  }, color)
  return Buffer.from(bytes)
}

const jpg = (name: string, buffer: Buffer) => ({ name, mimeType: 'image/jpeg', buffer })

async function upload(page: Page, files: ReturnType<typeof jpg>[]) {
  await page.locator('input[type="file"]').setInputFiles(files)
  await processAgain(page)
}

async function processAgain(page: Page) {
  await page.getByRole('button', { name: 'Process', exact: true }).click()
  await page.getByAltText('Processing').waitFor({ state: 'detached' })
}

async function zipNames(page: Page): Promise<string[]> {
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'Download organized zip' }).click(),
  ])
  const zip = await JSZip.loadAsync(fs.readFileSync(await download.path()))
  return Object.values(zip.files)
    .filter((e) => !e.dir)
    .map((e) => e.name)
    .sort()
}

const excludedSection = (page: Page) => page.getByRole('heading', { name: /Excluded duplicates/ })

test('a duplicate you bring back stays in, through more uploads and Process', async ({ page }) => {
  await page.goto('/')
  const red = await drawJpeg(page, 'red')
  const blue = await drawJpeg(page, 'blue')
  await page.getByLabel('Check for duplicates').check()
  await page.getByLabel('Automatically remove duplicates').check()

  await upload(page, [jpg('red.jpg', red), jpg('red-copy.jpg', red)])
  await expect(excludedSection(page)).toContainText('(1)')

  // Bring the copy back. (click, not check(): the row leaves the Excluded table as soon as it's ticked)
  await page.getByRole('checkbox', { name: 'Include red-copy.jpg in the download' }).click()
  await expect(excludedSection(page)).toHaveCount(0)

  await upload(page, [jpg('blue.jpg', blue)])
  await expect(excludedSection(page)).toHaveCount(0)
  await processAgain(page)
  await expect(excludedSection(page)).toHaveCount(0)
  expect(await zipNames(page)).toEqual(['blue.jpg', 'red-copy.jpg', 'red.jpg'])
})

test('turning duplicate checking off and processing brings auto-removed copies back, but not ones you excluded', async ({ page }) => {
  await page.goto('/')
  const red = await drawJpeg(page, 'red')
  const blue = await drawJpeg(page, 'blue')
  await page.getByLabel('Check for duplicates').check()

  // Review duplicates by hand first: exclude blue-copy yourself in the duplicates panel.
  await upload(page, [jpg('red.jpg', red), jpg('red-copy.jpg', red), jpg('blue.jpg', blue), jpg('blue-copy.jpg', blue)])
  await page.locator('label', { hasText: 'blue-copy.jpg' }).locator('input[type="checkbox"]').uncheck()
  await expect(excludedSection(page)).toContainText('(1)')

  // Then let auto-remove handle the rest: it excludes red-copy.
  await page.getByLabel('Automatically remove duplicates').check()
  await processAgain(page)
  await expect(excludedSection(page)).toContainText('(2)')

  // Turn duplicate checking off: red-copy (auto-removed) comes back, blue-copy (your choice) stays out.
  await page.getByLabel('Check for duplicates').uncheck()
  await processAgain(page)
  await expect(excludedSection(page)).toContainText('(1)')
  expect(await zipNames(page)).toEqual(['blue.jpg', 'red-copy.jpg', 'red.jpg'])
})

test('auto-remove keeps the copy that was processed, not one a Cancel left unprocessed', async ({ page }) => {
  // Make processing red.jpg slow (its format check reads file.slice(...)),
  // while hashing it for duplicate checking (whole-file read) stays fast -
  // so it's matched as a duplicate but still unprocessed when Cancel lands.
  await page.addInitScript(`
    const slice = File.prototype.slice
    File.prototype.slice = function (...args) {
      const part = slice.apply(this, args)
      if (this.name !== 'red.jpg') return part
      const read = part.arrayBuffer.bind(part)
      part.arrayBuffer = () => new Promise((resolve) => setTimeout(resolve, 2000)).then(read)
      return part
    }
  `)
  await page.goto('/')
  const red = await drawJpeg(page, 'red')
  await page.getByLabel('Check for duplicates').check()
  await page.getByLabel('Automatically remove duplicates').check()

  await page.locator('input[type="file"]').setInputFiles([jpg('red.jpg', red), jpg('red-copy.jpg', red)])
  await page.getByRole('button', { name: 'Process', exact: true }).click()
  // red-copy is processed while red.jpg is still held up: Cancel then.
  await expect(page.getByText('1/2 processed').first()).toBeVisible()
  await page.getByRole('button', { name: 'Cancel' }).click()
  await expect(page.getByRole('button', { name: 'Continue' })).toBeVisible()

  // The processed copy is the one to keep.
  expect(await zipNames(page)).toEqual(['red-copy.jpg'])

  // Once the earlier copy is processed too, exactly one copy is downloaded.
  await page.getByRole('button', { name: 'Continue' }).click()
  await page.getByAltText('Processing').waitFor({ state: 'detached' })
  expect(await zipNames(page)).toHaveLength(1)
})

test('a failed photo excluded as a duplicate stays out of failed-to-process/', async ({ page }) => {
  await page.goto('/')
  const red = await drawJpeg(page, 'red')
  const broken = Buffer.from('not really a photo')
  await page.getByLabel('Pad to square (1:1)').check() // decoding is what makes the broken file fail
  await page.getByLabel('Check for duplicates').check()
  await page.getByLabel('Automatically remove duplicates').check()

  await upload(page, [jpg('red.jpg', red), jpg('broken.jpg', broken), jpg('broken-copy.jpg', broken)])
  await expect(excludedSection(page)).toContainText('(1)')
  await expect(page.getByText('+ 1 file that failed to process will be included')).toBeVisible()
  await expect(page.getByRole('main').getByText(/^1\/3 processed \(1 failed\)/)).toBeVisible() // the excluded copy isn't counted
  expect(await zipNames(page)).toEqual(['failed-to-process/broken.jpg', 'red.jpg'])

  // Brought back, it's included again.
  await page.getByRole('checkbox', { name: 'Include broken-copy.jpg in the download' }).click()
  await expect(page.getByText('+ 2 files that failed to process will be included')).toBeVisible()
  expect(await zipNames(page)).toEqual(['failed-to-process/broken-copy.jpg', 'failed-to-process/broken.jpg', 'red.jpg'])
})

test('a duplicate preview made after Cancel is released, not leaked', async ({ page }) => {
  // Track preview images (image object URLs) still held. red.jpg is held up (its
  // format check reads file.slice(...)) so its preview is made after Cancel.
  await page.addInitScript(`
    window.__liveUrls = new Set()
    const create = URL.createObjectURL
    const revoke = URL.revokeObjectURL
    URL.createObjectURL = (obj) => {
      const url = create(obj)
      if (obj.type.startsWith('image/')) window.__liveUrls.add(url) // not heic2any's own script URLs
      return url
    }
    URL.revokeObjectURL = (url) => { window.__liveUrls.delete(url); revoke(url) }
    const slice = File.prototype.slice
    File.prototype.slice = function (...args) {
      const part = slice.apply(this, args)
      if (this.name !== 'red.jpg') return part
      const read = part.arrayBuffer.bind(part)
      part.arrayBuffer = () => new Promise((resolve) => setTimeout(resolve, 1500)).then(read)
      return part
    }
  `)
  await page.goto('/')
  const red = await drawJpeg(page, 'red')
  await page.getByLabel('Check for duplicates').check()
  await page.locator('input[type="file"]').setInputFiles([jpg('red.jpg', red), jpg('red-copy.jpg', red)])
  await page.getByRole('button', { name: 'Process', exact: true }).click()
  await expect(page.getByText('1/2 processed').first()).toBeVisible()
  await page.getByRole('button', { name: 'Cancel' }).click()
  await page.waitForTimeout(2500) // red.jpg finishes in the background, its result discarded

  // Reset releases every preview still shown; none may be left over.
  await page.getByRole('button', { name: 'Reset' }).click()
  await expect.poll(() => page.evaluate(() => (window as unknown as { __liveUrls: Set<string> }).__liveUrls.size)).toBe(0)
})

import { expect, test, type Page } from '@playwright/test'
import JSZip from 'jszip'

// Cancel keeps what the run didn't reach - including an upload that was
// still being unpacked from a zip when Cancel was pressed.

// Slow down reading .zip files so Cancel reliably lands during unpacking.
const SLOW_ZIP_READ = `
  const read = File.prototype.arrayBuffer
  File.prototype.arrayBuffer = function () {
    if (!this.name.toLowerCase().endsWith('.zip')) return read.call(this)
    return new Promise((resolve) => setTimeout(resolve, 1500)).then(() => read.call(this))
  }
`

async function makeZip(page: Page): Promise<Buffer> {
  const jpegs = await page.evaluate(async () => {
    const out: number[][] = []
    for (const color of ['red', 'green', 'blue']) {
      const canvas = document.createElement('canvas')
      canvas.width = 40
      canvas.height = 20
      const ctx = canvas.getContext('2d')!
      ctx.fillStyle = color
      ctx.fillRect(0, 0, 40, 20)
      const blob = await new Promise<Blob>((r) => canvas.toBlob((b) => r(b!), 'image/jpeg'))
      out.push([...new Uint8Array(await blob.arrayBuffer())])
    }
    return out
  })
  const zip = new JSZip()
  jpegs.forEach((bytes, i) => zip.file(`photos/photo${i + 1}.jpg`, Buffer.from(bytes)))
  zip.file('photos/notes.txt', 'hello')
  return zip.generateAsync({ type: 'nodebuffer' })
}

async function dropZipAndCancelWhileUnpacking(page: Page) {
  await page.addInitScript(SLOW_ZIP_READ)
  await page.goto('/')
  const zip = await makeZip(page)
  await page.locator('input[type="file"]').setInputFiles({ name: 'photos.zip', mimeType: 'application/zip', buffer: zip })
  await expect(page.getByText('Reading files…')).toBeVisible() // still unpacking
  await page.getByRole('button', { name: 'Cancel' }).click()
}

test('cancelling while a zip is unpacking keeps its files for Continue', async ({ page }) => {
  await dropZipAndCancelWhileUnpacking(page)

  // Once unpacking finishes, the upload shows up as not processed.
  await expect(page.getByRole('heading', { name: /Not processed \(4\)/ })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Continue' })).toBeVisible()
  await expect(page.getByAltText('Processing')).toHaveCount(0) // Cancel stays cancelled
  const statuses = await page.locator('table').last().locator('tbody tr td:last-child').allInnerTexts()
  expect(statuses.sort()).toEqual(['not a photo', 'not processed', 'not processed', 'not processed'])

  // Continue processes them.
  await page.getByRole('button', { name: 'Continue' }).click()
  await page.getByAltText('Processing').waitFor({ state: 'detached' })
  await expect(page.locator('table').first().locator('tbody tr')).toHaveCount(3)
  await expect(page.getByRole('heading', { name: /Not processed \(1\)/ })).toBeVisible() // just notes.txt
  await expect(page.getByRole('button', { name: 'Process', exact: true })).toBeVisible()
})

test('resetting after that cancel drops the upload once unpacking finishes', async ({ page }) => {
  await dropZipAndCancelWhileUnpacking(page)
  await page.getByRole('button', { name: 'Reset' }).click()

  await page.waitForTimeout(2500) // past the slowed-down unpacking
  await expect(page.locator('table')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Process', exact: true })).toBeVisible()
})

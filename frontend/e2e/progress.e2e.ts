import { expect, test, type Page } from '@playwright/test'

// What the page shows while a Process run is going.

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
const overlayText = (page: Page) => page.getByAltText('Processing').locator('xpath=..')

test("while hashing, the overlay doesn't show the last run's finished count", async ({ page }) => {
  // Hashing reads the whole file (file.arrayBuffer()): make that slow for the second photo.
  await page.addInitScript(`
    const read = File.prototype.arrayBuffer
    File.prototype.arrayBuffer = function () {
      if (this.name !== 'slow.jpg') return read.call(this)
      return new Promise((resolve) => setTimeout(resolve, 1500)).then(() => read.call(this))
    }
  `)
  await page.goto('/')
  await page.getByLabel('Check for duplicates').check()
  const input = page.locator('input[type="file"]')
  const process = page.getByRole('button', { name: 'Process', exact: true })

  await input.setInputFiles([jpg('first.jpg', await drawJpeg(page, 'red'))])
  await process.click()
  await page.getByAltText('Processing').waitFor({ state: 'detached' })

  await input.setInputFiles([jpg('slow.jpg', await drawJpeg(page, 'blue'))])
  await process.click()
  await expect(overlayText(page)).toContainText('Reading files…')
  await expect(overlayText(page)).not.toContainText('1/1 processed')
  await page.getByAltText('Processing').waitFor({ state: 'detached' })
  await expect(page.getByRole('main').getByText('2/2 processed')).toBeVisible()
})

test("during a run, photos waiting their turn aren't labelled as cancelled", async ({ page }) => {
  // Hold up processing held.jpg (its format check reads file.slice(...)).
  await page.addInitScript(`
    const slice = File.prototype.slice
    File.prototype.slice = function (...args) {
      const part = slice.apply(this, args)
      if (this.name !== 'held.jpg') return part
      const read = part.arrayBuffer.bind(part)
      part.arrayBuffer = () => new Promise((resolve) => setTimeout(resolve, 1500)).then(read)
      return part
    }
  `)
  await page.goto('/')
  await page.locator('input[type="file"]').setInputFiles([jpg('held.jpg', await drawJpeg(page, 'red'))])
  await page.getByRole('button', { name: 'Process', exact: true }).click()
  await expect(page.getByAltText('Processing')).toBeVisible()
  const status = page.locator('tbody tr', { hasText: 'held.jpg' }).locator('td').last()
  await expect(status).toHaveText('loaded')
  await page.getByAltText('Processing').waitFor({ state: 'detached' })
})

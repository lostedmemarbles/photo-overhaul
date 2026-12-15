import { expect, test } from '@playwright/test'
import fs from 'node:fs'
import JSZip from 'jszip'

// Files that can't be processed are listed in the Not processed table, each
// with a status saying what happens to it in the download.

test('failed photos and non-photo files are listed as not processed, with the right status', async ({ page }) => {
  await page.goto('/')
  const jpeg = Buffer.from(
    await page.evaluate(async () => {
      const canvas = document.createElement('canvas')
      canvas.width = 40
      canvas.height = 20
      canvas.getContext('2d')!.fillRect(0, 0, 20, 20)
      const blob = await new Promise<Blob>((r) => canvas.toBlob((b) => r(b!), 'image/jpeg'))
      return [...new Uint8Array(await blob.arrayBuffer())]
    }),
  )
  await page.getByLabel('Pad to square (1:1)').check()
  await page.locator('input[type="file"]').setInputFiles([
    { name: 'good.jpg', mimeType: 'image/jpeg', buffer: jpeg },
    { name: 'corrupt.jpg', mimeType: 'image/jpeg', buffer: Buffer.from('definitely not a photo') },
    { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('hello') },
    { name: 'broken.zip', mimeType: 'application/zip', buffer: Buffer.from('not really a zip') },
  ])

  // Uploading only loads the photos: nothing is processed until Process is clicked.
  await expect(page.getByRole('heading', { name: /Not processed \(4\)/ })).toBeVisible()
  await expect(page.locator('table')).toHaveCount(1)
  await expect(page.getByRole('main').getByText('0/2 processed')).toBeVisible()
  await expect(page.getByText('2 photos loaded. Click Process to run every photo through these settings.')).toBeVisible()
  const loadedStatuses = await page.locator('table tbody tr td:last-child').allInnerTexts()
  expect(loadedStatuses.sort()).toEqual(['loaded', 'loaded', 'not a photo', 'not a photo'])

  await page.getByRole('button', { name: 'Process', exact: true }).click()
  await page.getByAltText('Processing').waitFor({ state: 'detached' })

  const [mainTable, notProcessedTable] = await page.locator('table').all()
  await expect(mainTable.locator('tbody tr')).toHaveCount(1)
  await expect(mainTable.locator('tbody tr')).toContainText('good.jpg')
  await expect(page.getByRole('heading', { name: /Not processed \(3\)/ })).toBeVisible()

  const status = (name: string) =>
    notProcessedTable.locator('tbody tr', { hasText: name }).locator('td').last().locator('span')
  await expect(status('corrupt.jpg')).toHaveText('failed')
  await expect(status('corrupt.jpg')).toHaveAttribute('title', /included unchanged in failed-to-process\//)
  await expect(status('notes.txt')).toHaveText('not a photo')
  await expect(status('notes.txt')).toHaveAttribute('title', /included as-is in other-files\//)
  await expect(status('broken.zip')).toHaveText('not a photo')

  // And the download really does what the statuses say.
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'Download organized zip' }).click(),
  ])
  const zip = await JSZip.loadAsync(fs.readFileSync(await download.path()))
  const names = Object.values(zip.files)
    .filter((e) => !e.dir)
    .map((e) => e.name)
    .sort()
  expect(names).toEqual(['failed-to-process/corrupt.jpg', 'good.jpg', 'other-files/broken.zip', 'other-files/notes.txt'])
})

test('a photo whose format check hangs is still processed, by its name', async ({ page }) => {
  test.setTimeout(60_000)
  // The format check reads the first 64 bytes via file.slice(0, 64): make that one read never finish.
  await page.addInitScript(`
    const slice = File.prototype.slice
    File.prototype.slice = function (...args) {
      const part = slice.apply(this, args)
      if (this.name === 'stuck.jpg' && args[0] === 0 && args[1] === 64) part.arrayBuffer = () => new Promise(() => {})
      return part
    }
  `)
  await page.goto('/')
  const jpeg = Buffer.from(
    await page.evaluate(async () => {
      const canvas = document.createElement('canvas')
      canvas.width = 40
      canvas.height = 20
      canvas.getContext('2d')!.fillRect(0, 0, 20, 20)
      const blob = await new Promise<Blob>((r) => canvas.toBlob((b) => r(b!), 'image/jpeg'))
      return [...new Uint8Array(await blob.arrayBuffer())]
    }),
  )
  await page.locator('input[type="file"]').setInputFiles([
    { name: 'stuck.jpg', mimeType: 'image/jpeg', buffer: jpeg },
    { name: 'fine.jpg', mimeType: 'image/jpeg', buffer: jpeg },
  ])
  await page.getByRole('button', { name: 'Process', exact: true }).click()
  await page.getByAltText('Processing').waitFor({ state: 'detached', timeout: 30_000 })
  await expect(page.getByRole('main').getByText('2/2 processed')).toBeVisible()
})

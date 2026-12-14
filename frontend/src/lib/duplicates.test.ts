import { describe, expect, it } from 'vitest'
import { applyExclusions, findDuplicateGroups } from './duplicates'
import type { ProcessedPhoto } from './types'

function photo(overrides: Partial<ProcessedPhoto>): ProcessedPhoto {
  return {
    id: overrides.id ?? Math.random().toString(),
    originalFilename: 'a.jpg',
    outputFilename: 'a.jpg',
    exifDate: null,
    dateSource: null,
    status: 'done',
    error: null,
    thumbnailUrl: null,
    outputBlob: null,
    contentHash: null,
    excluded: false,
    userExcluded: null,
    originalSize: 1000,
    converted: false,
    extensionFix: null,
    ...overrides,
  }
}

describe('findDuplicateGroups', () => {
  it('groups photos that share a content hash', () => {
    const photos = [
      photo({ id: '1', contentHash: 'hashA' }),
      photo({ id: '2', contentHash: 'hashB' }),
      photo({ id: '3', contentHash: 'hashA' }),
    ]
    const groups = findDuplicateGroups(photos)
    expect(groups).toHaveLength(1)
    expect(groups[0].map((p) => p.id)).toEqual(['1', '3'])
  })

  it('ignores photos with no hash yet (still processing) and unique hashes', () => {
    const photos = [photo({ id: '1', contentHash: null }), photo({ id: '2', contentHash: 'hashC' })]
    expect(findDuplicateGroups(photos)).toEqual([])
  })
})

describe('applyExclusions', () => {
  const excludedIds = (photos: ProcessedPhoto[]) => photos.filter((p) => p.excluded).map((p) => p.id)

  it('with auto-remove on, keeps the first copy in each group and excludes the rest', () => {
    const photos = [
      photo({ id: '1', contentHash: 'A' }),
      photo({ id: '2', contentHash: 'A' }),
      photo({ id: '3', contentHash: 'A' }),
      photo({ id: '4', contentHash: 'B' }),
      photo({ id: '5', contentHash: 'B' }),
      photo({ id: '6', contentHash: 'C' }),
    ]
    expect(excludedIds(applyExclusions(photos, true))).toEqual(['2', '3', '5'])
  })

  it("never re-excludes a copy the user brought back (the next upload/Process used to undo it)", () => {
    const photos = [
      photo({ id: '1', contentHash: 'A' }),
      photo({ id: '2', contentHash: 'A', excluded: false, userExcluded: false }),
    ]
    expect(excludedIds(applyExclusions(photos, true))).toEqual([])
  })

  it('with auto-remove off, lifts earlier auto-exclusions but keeps the user\'s own', () => {
    const photos = [
      photo({ id: '1', contentHash: 'A' }),
      photo({ id: '2', contentHash: 'A', excluded: true }), // auto-excluded earlier
      photo({ id: '3', contentHash: 'B' }),
      photo({ id: '4', contentHash: 'B', excluded: true, userExcluded: true }), // the user's choice
    ]
    expect(excludedIds(applyExclusions(photos, false))).toEqual(['4'])
  })

  it('keeps a copy the user did not exclude, so a group is never wiped out by auto-remove', () => {
    const photos = [
      photo({ id: '1', contentHash: 'A', excluded: true, userExcluded: true }),
      photo({ id: '2', contentHash: 'A' }),
      photo({ id: '3', contentHash: 'A' }),
    ]
    expect(excludedIds(applyExclusions(photos, true))).toEqual(['1', '3'])
  })

  it('keeps a processed copy rather than one that failed or was never processed', () => {
    const photos = [
      photo({ id: '1', contentHash: 'A', status: 'pending' }), // e.g. not reached before a Cancel
      photo({ id: '2', contentHash: 'A', status: 'done' }),
      photo({ id: '3', contentHash: 'B', status: 'failed' }),
      photo({ id: '4', contentHash: 'B', status: 'done' }),
    ]
    expect(excludedIds(applyExclusions(photos, true))).toEqual(['1', '3'])
  })

  it('falls back to the earliest copy when none has been processed yet', () => {
    const photos = [
      photo({ id: '1', contentHash: 'A', status: 'pending' }),
      photo({ id: '2', contentHash: 'A', status: 'pending' }),
    ]
    expect(excludedIds(applyExclusions(photos, true))).toEqual(['2'])
  })

  it('returns the same photo objects when nothing changes', () => {
    const photos = [photo({ id: '1', contentHash: 'A' }), photo({ id: '2', contentHash: 'B' })]
    const result = applyExclusions(photos, true)
    expect(result[0]).toBe(photos[0])
    expect(result[1]).toBe(photos[1])
  })
})

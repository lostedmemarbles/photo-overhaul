import type { ProcessedPhoto } from './types'

/** Groups photos sharing an identical content hash (byte-for-byte duplicates), across the whole session. */
export function findDuplicateGroups(photos: ProcessedPhoto[]): ProcessedPhoto[][] {
  const byHash = new Map<string, ProcessedPhoto[]>()
  for (const photo of photos) {
    if (!photo.contentHash) continue
    if (!byHash.has(photo.contentHash)) byHash.set(photo.contentHash, [])
    byHash.get(photo.contentHash)!.push(photo)
  }
  return [...byHash.values()].filter((group) => group.length > 1)
}

/**
 * Works out which photos are excluded from the download. A photo the user
 * included or excluded themselves keeps that choice. For the rest: with
 * `autoRemove` on, each duplicate group keeps one copy - the earliest-added
 * one the user hasn't excluded - and the other copies are excluded; with it
 * off (or duplicate checking off), nothing is auto-excluded, so earlier
 * auto-exclusions are lifted. Returns the same photo objects where nothing
 * changed.
 */
export function applyExclusions(photos: ProcessedPhoto[], autoRemove: boolean): ProcessedPhoto[] {
  const autoExcluded = new Set<string>()
  if (autoRemove) {
    for (const group of findDuplicateGroups(photos)) {
      const keeper = group.find((p) => p.userExcluded !== true) ?? group[0]
      for (const p of group) if (p !== keeper) autoExcluded.add(p.id)
    }
  }
  return photos.map((p) => {
    const excluded = p.userExcluded ?? autoExcluded.has(p.id)
    return excluded === p.excluded ? p : { ...p, excluded }
  })
}

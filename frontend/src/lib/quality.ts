import type { ProcessingOptions } from './types'

/** The user's quality slider only applies when "reduce quality" is on and set
 *  below 100%; otherwise use the given default. 100% means "don't reduce", so
 *  it must not raise the default either - quality 1.0 makes a much bigger JPEG
 *  than the 0.9-ish defaults when converting HEIC or padding to square. */
export function resolveQuality(
  options: Pick<ProcessingOptions, 'reduceQuality' | 'qualityPercent'>,
  fallback: number,
): number {
  if (!options.reduceQuality || options.qualityPercent >= 100) return fallback
  return Math.min(1, Math.max(0.01, options.qualityPercent / 100))
}

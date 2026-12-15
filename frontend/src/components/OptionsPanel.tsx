import type { DateGranularity, ProcessingOptions } from '../lib/types'

const DATE_GRANULARITY_OPTIONS: Array<{ value: DateGranularity; label: string; example: string }> = [
  { value: 'year', label: 'Year', example: '2023/' },
  { value: 'month', label: 'Month', example: '2023/2023-07/' },
  { value: 'day', label: 'Day', example: '2023/2023-07/2023-07-04/' },
]

interface Field {
  key: keyof Pick<
    ProcessingOptions,
    'sortByDate' | 'checkDuplicates' | 'convertHeic' | 'squarify' | 'reduceQuality'
  >
  label: string
  hint: string
}

const FIELDS: Field[] = [
  {
    key: 'sortByDate',
    label: 'Organize by date',
    hint: 'Group the zip download into date folders based on when each photo was taken (or its file date, if no EXIF date is found). Folder depth is chosen below.',
  },
  {
    key: 'checkDuplicates',
    label: 'Check for duplicates',
    hint: 'Flags likely duplicates (identical file content) in a panel for review before downloading. Checked when you click Process.',
  },
  {
    key: 'convertHeic',
    label: 'Convert HEIC to JPEG',
    hint: "iPhone photos are often HEIC, which many apps and tools can't open directly. Leave unchecked to keep them as-is.",
  },
  {
    key: 'squarify',
    label: 'Pad to square (1:1)',
    hint: 'Adds black borders so every photo becomes a square. Always re-encodes to JPEG, even for HEIC photos, since padding requires redrawing the image.',
  },
  {
    key: 'reduceQuality',
    label: 'Reduce quality to save space',
    hint: 'Re-compresses photos at the quality level below to shrink file size. PNGs remain unchanged. 100% leaves photos exactly as uploaded - below that only ever makes a file smaller, never bigger.',
  },
]

function plural(n: number): string {
  return `${n} photo${n === 1 ? '' : 's'}`
}

export function OptionsPanel({
  options,
  onChange,
  onProcess,
  canProcess,
  isProcessing,
  remainingCount,
  loadedCount,
}: {
  options: ProcessingOptions
  onChange: (options: ProcessingOptions) => void
  onProcess: () => void
  canProcess: boolean
  isProcessing: boolean
  // Photos a cancelled run didn't reach. While there are any, the button
  // reads "Continue" and finishes just those.
  remainingCount: number
  // Photos uploaded but not processed yet (not counting remainingCount).
  loadedCount: number
}) {
  return (
    <fieldset style={{ border: '1px solid #ddd', borderRadius: 8, padding: '0.75rem 1rem' }}>
      <legend style={{ padding: '0 0.5rem', fontSize: '0.85rem', color: '#444' }}>Options</legend>
      {FIELDS.map(({ key, label, hint }) => (
        <div key={key}>
          <label
            title={hint}
            style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', marginBottom: '0.35rem', cursor: 'pointer' }}
          >
            <input
              type="checkbox"
              checked={options[key]}
              onChange={(e) => onChange({ ...options, [key]: e.target.checked })}
            />
            {label}
          </label>

          {key === 'sortByDate' && options.sortByDate && (
            <div style={{ marginLeft: '1.6rem', marginBottom: '0.35rem' }}>
              {DATE_GRANULARITY_OPTIONS.map(({ value, label, example }) => (
                <label
                  key={value}
                  title={`Folders will look like ${example}filename.jpg`}
                  style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', cursor: 'pointer', fontSize: '0.9rem' }}
                >
                  <input
                    type="radio"
                    name="dateGranularity"
                    checked={options.dateGranularity === value}
                    onChange={() => onChange({ ...options, dateGranularity: value })}
                  />
                  {label}
                  <span style={{ color: '#888', fontSize: '0.8rem' }}>({example})</span>
                </label>
              ))}
            </div>
          )}

          {key === 'checkDuplicates' && options.checkDuplicates && (
            <label
              title="Keeps only the first copy of each duplicate found and excludes the rest from the download automatically - no manual review needed, so preview thumbnails aren't generated at all, which is faster for large batches."
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '0.5rem',
                marginLeft: '1.6rem',
                marginBottom: '0.35rem',
                cursor: 'pointer',
              }}
            >
              <input
                type="checkbox"
                checked={options.autoRemoveDuplicates}
                onChange={(e) => onChange({ ...options, autoRemoveDuplicates: e.target.checked })}
              />
              Automatically remove duplicates
            </label>
          )}

          {key === 'reduceQuality' && options.reduceQuality && (
            <label
              style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', marginLeft: '1.6rem', marginBottom: '0.35rem' }}
            >
              <input
                type="range"
                min={10}
                max={100}
                step={5}
                value={options.qualityPercent}
                onChange={(e) => onChange({ ...options, qualityPercent: Number(e.target.value) })}
                style={{ width: 160 }}
              />
              <span style={{ fontSize: '0.85rem', color: '#444', minWidth: '7em' }}>
                {options.qualityPercent}% {options.qualityPercent >= 100 && '(original)'}
              </span>
            </label>
          )}
        </div>
      ))}

      <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', marginTop: '0.6rem' }}>
        <button
          onClick={onProcess}
          disabled={!canProcess || isProcessing}
          title={
            remainingCount > 0
              ? "Finish processing the photos that haven't been processed yet"
              : 'Process every photo with these settings'
          }
        >
          {isProcessing ? 'Processing…' : remainingCount > 0 ? 'Continue' : 'Process'}
        </button>
        <p style={{ fontSize: '0.75rem', color: '#888', margin: 0 }}>
          {remainingCount > 0
            ? `Processing was cancelled. Click Continue to finish the remaining ${plural(remainingCount + loadedCount)} with the current settings.`
            : loadedCount > 0
              ? `${plural(loadedCount)} loaded. Click Process to process ${loadedCount === 1 ? 'it' : 'them'} with these settings.`
              : 'Add photos, choose options, then click Process. Changed an option? Click Process again to apply it.'}
        </p>
      </div>
    </fieldset>
  )
}

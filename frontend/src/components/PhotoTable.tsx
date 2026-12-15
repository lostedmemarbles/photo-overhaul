import type { CSSProperties } from 'react'
import { compareSizes, formatBytes } from '../lib/formatSize'
import { groupByDate } from '../lib/groupByDate'
import type { DateGranularity, ProcessedPhoto } from '../lib/types'

/** A file that was never a candidate for processing, listed alongside photos. */
export interface OtherFile {
  name: string
  size: number | null // null when unknown (an unreadable zip)
  kind: 'not-a-photo' | 'unreadable-zip'
}

/**
 * A scrollable table of photos with fixed columns, so names, dates and sizes
 * line up and a big batch scrolls inside the table instead of making the page
 * endlessly long.
 *
 * Deliberately text-only, no thumbnail - decoding an image just to preview
 * it is the slowest step in the pipeline (worse still for HEIC), so this
 * view stays free of that cost even for large batches. Actual thumbnails
 * only ever get generated for photos flagged as likely duplicates, and
 * those are shown separately in DuplicatesPanel where a visual comparison
 * is actually useful.
 */
interface Props {
  photos: ProcessedPhoto[]
  // When set, rows are grouped under date headings matching the zip's folder depth.
  groupBy?: DateGranularity
  // Photos a cancelled run didn't reach: they still hold an earlier result.
  staleIds?: ReadonlySet<string>
  // When provided, each row gets a checkbox to toggle `excluded` directly -
  // used for the "Excluded duplicates" section, since that's otherwise the
  // only place a photo can end up excluded with no way back short of
  // disabling "Automatically remove duplicates" first to reach the
  // DuplicatesPanel's checkboxes instead.
  onToggleExcluded?: (id: string) => void
  // Non-photo files and unreadable zips, listed after the photos (Not processed table).
  otherFiles?: OtherFile[]
}

const cell: CSSProperties = {
  padding: '0.35rem 0.6rem',
  borderBottom: '1px solid #eee',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  textAlign: 'left',
}
const headerCell: CSSProperties = {
  ...cell,
  position: 'sticky',
  top: 0,
  zIndex: 1,
  background: '#f7f7f7',
  borderBottom: '1px solid #ddd',
  fontWeight: 600,
  color: '#444',
}
const numeric: CSSProperties = { textAlign: 'right' }

export function PhotoTable({ photos, groupBy, staleIds, onToggleExcluded, otherFiles = [] }: Props) {
  const groups: Array<[string | null, ProcessedPhoto[]]> = groupBy ? groupByDate(photos, groupBy) : [[null, photos]]
  const columnCount = onToggleExcluded ? 5 : 4

  return (
    <div style={{ maxHeight: 420, overflowY: 'auto', border: '1px solid #ddd', borderRadius: 6 }}>
      <table style={{ width: '100%', borderCollapse: 'collapse', tableLayout: 'fixed', fontSize: '0.85rem' }}>
        <colgroup>
          {onToggleExcluded && <col style={{ width: '2.4em' }} />}
          <col />
          <col style={{ width: '7.5em' }} />
          <col style={{ width: '10em' }} />
          <col style={{ width: '12em' }} />
        </colgroup>
        <thead>
          <tr>
            {onToggleExcluded && (
              <th style={headerCell}>
                <span style={{ position: 'absolute', left: -9999 }}>Include</span>
              </th>
            )}
            <th style={headerCell}>File</th>
            <th style={headerCell}>Date</th>
            <th style={{ ...headerCell, ...numeric }}>Size</th>
            <th style={headerCell}>Status</th>
          </tr>
        </thead>
        {groups.map(([groupLabel, groupPhotos]) => (
          <tbody key={groupLabel ?? 'all'}>
            {groupLabel !== null && (
              <tr>
                <th
                  colSpan={columnCount}
                  scope="rowgroup"
                  style={{ ...cell, background: '#fafafa', fontWeight: 600, paddingTop: '0.6rem' }}
                >
                  {groupLabel} <span style={{ color: '#888', fontWeight: 400 }}>({groupPhotos.length})</span>
                </th>
              </tr>
            )}
            {groupPhotos.map((photo) => (
              <PhotoRow
                key={photo.id}
                photo={photo}
                stale={staleIds?.has(photo.id) ?? false}
                onToggleExcluded={onToggleExcluded}
              />
            ))}
          </tbody>
        ))}
        {otherFiles.length > 0 && (
          <tbody>
            {otherFiles.map((file, i) => (
              <OtherFileRow key={`${file.kind}-${i}-${file.name}`} file={file} withCheckboxColumn={!!onToggleExcluded} />
            ))}
          </tbody>
        )}
      </table>
    </div>
  )
}

function PhotoRow({
  photo,
  stale,
  onToggleExcluded,
}: {
  photo: ProcessedPhoto
  stale: boolean
  onToggleExcluded?: (id: string) => void
}) {
  // Shows the name it'll have in the zip whenever that differs - a
  // corrected extension, or HEIC/re-encoded output saved as .jpg.
  const name =
    photo.outputFilename !== photo.originalFilename
      ? `${photo.originalFilename}  ---> ${photo.outputFilename}`
      : photo.originalFilename

  return (
    <tr style={{ opacity: photo.excluded ? 0.6 : 1 }}>
      {onToggleExcluded && (
        <td style={cell}>
          <input
            type="checkbox"
            checked={!photo.excluded}
            onChange={() => onToggleExcluded(photo.id)}
            aria-label={`Include ${photo.originalFilename} in the download`}
            title={photo.excluded ? 'Include this photo in the download' : 'Exclude this photo from the download'}
          />
        </td>
      )}
      <td style={{ ...cell, whiteSpace: 'pre' }} title={name}>
        {name}
      </td>
      <td style={{ ...cell, color: '#666' }}>
        {photo.status === 'pending' || photo.status === 'processing' ? (
          '—'
        ) : (
          <>
            {photo.exifDate ?? 'Unknown'}
            {photo.dateSource === 'file-modified' && (
              <span
                style={{ marginLeft: 4, cursor: 'help' }}
                title="No EXIF date found (often stripped by social media/messaging apps). Using this file's last-modified date instead, which may just be when it was downloaded."
              >
                *
              </span>
            )}
          </>
        )}
      </td>
      <td style={{ ...cell, ...numeric, color: '#666' }}>
        <SizeCell photo={photo} />
      </td>
      <td style={cell}>
        <StatusCell photo={photo} stale={stale} />
      </td>
    </tr>
  )
}

const OTHER_FILE_STATUS: Record<OtherFile['kind'], { label: string; title: string; color: string }> = {
  'not-a-photo': {
    label: 'not a photo',
    title: "Not a photo type this app processes (HEIC, JPG, PNG). It's included as-is in other-files/ in the download.",
    color: '#888',
  },
  'unreadable-zip': {
    label: "couldn't read",
    title: "This zip couldn't be read (likely too large for available memory), so it's left out of the download.",
    color: 'crimson',
  },
}

function OtherFileRow({ file, withCheckboxColumn }: { file: OtherFile; withCheckboxColumn: boolean }) {
  const status = OTHER_FILE_STATUS[file.kind]
  return (
    <tr>
      {withCheckboxColumn && <td style={cell} />}
      <td style={{ ...cell, whiteSpace: 'pre' }} title={file.name}>
        {file.name}
      </td>
      <td style={{ ...cell, color: '#666' }}>—</td>
      <td style={{ ...cell, ...numeric, color: '#666' }}>{file.size === null ? '—' : formatBytes(file.size)}</td>
      <td style={cell}>
        <span style={{ color: status.color, cursor: 'help' }} title={status.title}>
          {status.label}
        </span>
      </td>
    </tr>
  )
}

function SizeCell({ photo }: { photo: ProcessedPhoto }) {
  if (photo.status !== 'done' || !photo.converted) return <>{formatBytes(photo.originalSize)}</>
  const outputSize = photo.outputBlob?.size ?? photo.originalSize
  const { percentChange } = compareSizes(photo.originalSize, outputSize)
  return (
    <span title={`${formatBytes(photo.originalSize)} → ${formatBytes(outputSize)}`}>
      {formatBytes(outputSize)}{' '}
      <span style={{ color: percentChange <= 0 ? '#0a7d32' : '#b8590a' }}>
        ({percentChange <= 0 ? '-' : '+'}
        {Math.abs(percentChange).toFixed(0)}%)
      </span>
    </span>
  )
}

const FORMAT_NAMES: Record<string, string> = { '.jpg': 'JPEG', '.jpeg': 'JPEG', '.png': 'PNG', '.heic': 'HEIC', '.heif': 'HEIF' }

/** Explains a corrected file type, e.g. a JPEG that was named .heic. */
function extensionFixNote(fix: NonNullable<ProcessedPhoto['extensionFix']>, converted: boolean): string {
  const format = FORMAT_NAMES[fix.to.toLowerCase()] ?? fix.to.slice(1).toUpperCase()
  const found = `File type fixed: this is really a ${format} file, but it was named ${fix.from}`
  return converted
    ? `${found}, so it was processed as a ${format}.`
    : `${found}, so its extension was changed to ${fix.to}. Its contents are unchanged.`
}

function StatusCell({ photo, stale }: { photo: ProcessedPhoto; stale: boolean }) {
  const fixNote = photo.extensionFix ? extensionFixNote(photo.extensionFix, photo.converted) : null
  const withFixNote = (text: string) => (fixNote ? `${text}\n\n${fixNote}` : text)
  if (photo.excluded) {
    return (
      <span style={{ color: '#b00000' }} title={withFixNote("Excluded as a duplicate - won't be included in the download")}>
        excluded
      </span>
    )
  }
  if (photo.status === 'failed') {
    return (
      <span
        style={{ color: 'crimson', cursor: 'help' }}
        title={withFixNote(
          `${photo.error ? `${photo.error}\n\n` : ''}Couldn't be processed, so the original is included unchanged in failed-to-process/ in the download.`,
        )}
      >
        failed
      </span>
    )
  }
  if (photo.status === 'pending' || photo.status === 'processing') {
    // `stale` here means a cancelled run didn't reach it; otherwise it was
    // just uploaded and no run has started on it yet.
    return stale ? (
      <span style={{ color: '#888' }} title="Processing was cancelled before this photo was reached. It's left out of the download until you click Continue to process it.">
        not processed
      </span>
    ) : (
      <span style={{ color: '#888' }} title="Loaded, not processed yet. Click Process to process it with the current settings. It's left out of the download until then.">
        loaded
      </span>
    )
  }
  if (stale) {
    return (
      <span
        style={{ color: '#b8590a' }}
        title="Processing was cancelled before the current settings reached this photo - click Continue to apply them"
      >
        old settings
      </span>
    )
  }
  if (fixNote) {
    // A corrected file type is a change even when the contents weren't touched.
    return (
      <span
        style={{ color: '#1a5fb4', cursor: 'help' }}
        title={photo.converted ? `Processing changed this file's bytes.\n\n${fixNote}` : fixNote}
      >
        {photo.converted ? 'converted, type fixed' : 'type fixed'}
      </span>
    )
  }
  return (
    <span
      style={{ color: photo.converted ? '#0a7d32' : '#888' }}
      title={photo.converted ? "Processing changed this file's bytes" : 'Included as-is, unchanged by current options'}
    >
      {photo.converted ? 'converted' : 'unchanged'}
    </span>
  )
}

import type { NoteConflict } from '@shared/note-model'
import { diffHasChanges, diffLines } from '@shared/text-diff'

export function ConflictDiff({
  conflict,
  onClose,
  onResolve
}: {
  conflict: NoteConflict
  onClose: () => void
  onResolve: (resolution: 'keep_local' | 'keep_disk' | 'keep_both') => void
}) {
  const localBody = conflict.localBody ?? ''
  const diskMissing = conflict.kind === 'deleted_externally'
  const diskBody = diskMissing ? '' : (conflict.diskBody ?? '')
  const lines = diffLines(localBody, diskBody)
  const colorsDiffer =
    Boolean(conflict.localColor && conflict.diskColor) && conflict.localColor !== conflict.diskColor

  return (
    <div className="conflict-diff" role="dialog" aria-modal="true" aria-labelledby="conflict-diff-title">
      <div className="conflict-diff-header">
        <h2 id="conflict-diff-title">Conflict diff</h2>
        <button type="button" className="conflict-diff-close" onClick={onClose}>
          Close
        </button>
      </div>
      <p className="conflict-diff-help">
        Lines only in your edit are marked Mine. Lines only in the file on disk are marked Disk.
      </p>
      {colorsDiffer && (
        <p className="conflict-diff-colors">
          Color: mine is {conflict.localColor}, disk is {conflict.diskColor}.
        </p>
      )}
      {diskMissing && (
        <p className="conflict-diff-colors">The note file is missing on disk. Your edits are still here.</p>
      )}
      {!diskMissing && !diffHasChanges(lines) && !colorsDiffer && (
        <p className="conflict-diff-colors">The note text is the same in both versions.</p>
      )}
      <div className="conflict-diff-panes">
        <section>
          <h3>Mine</h3>
          <pre>{localBody || '(empty)'}</pre>
        </section>
        <section>
          <h3>Disk</h3>
          <pre>{diskMissing ? '(file missing)' : diskBody || '(empty)'}</pre>
        </section>
      </div>
      <div className="conflict-diff-unified" aria-label="Line differences">
        {lines.map((line, index) => (
          <div key={`${line.kind}-${index}`} className={`diff-line ${line.kind}`}>
            <span className="diff-mark">
              {line.kind === 'remove' ? 'Mine' : line.kind === 'add' ? 'Disk' : ' '}
            </span>
            <span className="diff-text">{line.text || ' '}</span>
          </div>
        ))}
      </div>
      <div className="conflict-diff-actions">
        <button type="button" onClick={() => onResolve('keep_local')}>
          Keep mine
        </button>
        <button type="button" onClick={() => onResolve('keep_disk')}>
          Keep disk
        </button>
        <button type="button" onClick={() => onResolve('keep_both')}>
          Keep both
        </button>
      </div>
    </div>
  )
}

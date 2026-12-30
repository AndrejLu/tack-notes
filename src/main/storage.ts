/**
 * Filesystem storage service — sole owner of note persistence.
 * All reads/writes go through this module in the main process.
 *
 * Concurrency rules:
 * - Everything that changes a known note runs in that note's queue (`enqueue`), so saves,
 *   rescans and conflict resolution never interleave. Queued tasks must not await `rescan()`.
 * - Editor changes (`setEditorBody`, `setColor`) are synchronous and may land while a save is
 *   writing; a save therefore only marks as saved what it actually wrote.
 * - Writes check that the file still holds the expected content immediately before replacing it.
 */

import fs from 'fs'
import path from 'path'
import { createHash } from 'crypto'
import { TextDecoder } from 'util'
import chokidar, { type FSWatcher } from 'chokidar'
import {
  generateNoteId,
  inspectBody,
  mergeBodies,
  mergeFrontMatter,
  noteFileName,
  parseNoteMarkdown,
  serializeNoteMarkdown,
  trashFileName
} from '@shared/markdown'
import {
  createEmptyFrontMatter,
  derivePreview,
  deriveTitle,
  isSafeNoteId,
  type NoteColor,
  type NoteConflict,
  type NoteDocument,
  type NoteFrontMatter,
  type NoteSnapshot,
  type NoteSummary,
  DEFAULT_NOTE_COLOR
} from '@shared/note-model'
import type { ActionResult, EditorMode } from '@shared/ipc'
import {
  clearPendingRecovery,
  listPendingRecovery,
  readPendingMeta,
  writePendingMeta,
  writeRecoverySnapshot
} from './app-paths'

const TEMP_SUFFIX_RE = /\.\d+\.tmp$/i
const TRASH_DIR = '.tack-trash'
const SCAN_INTERVAL_MS = 30_000
const WATCH_DEBOUNCE_MS = 400
/** Sync clients often replace a file by delete + create; wait before treating it as deleted. */
const REPLACE_GRACE_MS = 500
const STABLE_READ_RETRIES = 5
const STABLE_READ_DELAY_MS = 80
/** A file not modified for this long is assumed to be completely written. */
const SETTLED_AGE_MS = 2000
const READ_CONCURRENCY = 16
const WRITE_RETRIES = 4
const SAVE_ATTEMPTS = 3
const REVISION_HISTORY = 20

export type StorageEvent =
  | { type: 'notes-changed' }
  | { type: 'note-external'; noteId: string }
  | { type: 'conflict'; conflict: NoteConflict }
  | { type: 'storage-unavailable'; reason: string }
  | { type: 'storage-restored' }

export type SaveResult = { ok: boolean; conflict?: NoteConflict; error?: string }

type ReadResult =
  | { status: 'ok'; raw: string; hash: string; mtimeMs: number }
  | { status: 'missing' }
  | { status: 'unreadable'; error: string }

interface FileCopy {
  filePath: string
  hash: string
}

interface LiveNote {
  id: string
  fileName: string
  filePath: string
  /** Last content the editor state was derived from. */
  baseRaw: string
  baseHash: string
  baseFrontMatter: NoteFrontMatter
  baseBody: string
  editorBody: string
  editorFrontMatter: NoteFrontMatter
  /** Last content seen in the file. */
  diskRaw: string
  diskHash: string
  dirty: boolean
  unsupportedMarkup: boolean
  unsupportedReason?: string
  conflict: NoteConflict | null
  saveQueue: Promise<void>
  mtimeMs: number
  missingOnDisk: boolean
  /** Increments whenever the body is replaced by anything but the editor's own edits. */
  revision: number
  /** Earlier revision -> last body the editor had at that revision. */
  history: Map<number, string>
  /** Copies seen with content identical to this note; not a conflict until they change. */
  identicalCopies: Map<string, string>
  /** Base hash already recorded next to the pending recovery snapshot. */
  pendingMetaHash: string | null
}

/** The file no longer has the content the caller based its write on. */
class DiskChangedError extends Error {
  constructor() {
    super('The note file changed while it was being saved')
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

function contentSha(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex')
}

function errorCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | undefined)?.code
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** Stable ID for a file without a usable one, so every scan sees the same note. */
function idFromFileName(baseName: string): string {
  if (/^[0-9a-f-]{36}$/i.test(baseName)) return baseName
  const h = createHash('sha256').update(`tack-note:${baseName}`, 'utf8').digest('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`
}

function sameMetadata(a: NoteFrontMatter, b: NoteFrontMatter): boolean {
  const ignored = ['id', 'schema_version', 'created_at', 'updated_at']
  const keys = new Set([...Object.keys(a), ...Object.keys(b)].filter((k) => !ignored.includes(k)))
  return [...keys].every((k) => JSON.stringify(a[k]) === JSON.stringify(b[k]))
}

function readOnce(filePath: string): ReadResult {
  try {
    const bytes = fs.readFileSync(filePath)
    const mtimeMs = fs.statSync(filePath).mtimeMs
    let raw: string
    try {
      raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
    } catch {
      return { status: 'unreadable', error: 'The note file is not valid UTF-8 text.' }
    }
    return { status: 'ok', raw, hash: contentSha(raw), mtimeMs }
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return { status: 'missing' }
    return { status: 'unreadable', error: errorMessage(err) }
  }
}

/** Read a file once it stopped changing. Content matching `knownHash` is accepted immediately. */
async function stableRead(filePath: string, knownHash?: string): Promise<ReadResult> {
  let last = readOnce(filePath)
  for (let i = 0; i < STABLE_READ_RETRIES; i++) {
    if (last.status === 'missing') return last
    if (last.status === 'ok') {
      if (last.hash === knownHash || Date.now() - last.mtimeMs > SETTLED_AGE_MS) return last
    }
    await sleep(STABLE_READ_DELAY_MS)
    const next = readOnce(filePath)
    if (last.status === 'ok' && next.status === 'ok' && last.hash === next.hash) return next
    last = next
  }
  return last
}

function writeTemp(tmp: string, content: string): void {
  const fd = fs.openSync(tmp, 'w')
  try {
    fs.writeFileSync(fd, content, { encoding: 'utf8' })
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
}

/**
 * Replace `filePath` through a temp file + rename. The original is never truncated in place.
 * `expectedHash`: content the file must still have, or null when it must not exist.
 */
async function writeAtomic(filePath: string, content: string, expectedHash: string | null): Promise<void> {
  const tmp = `${filePath}.${process.pid}.tmp`
  let lastErr: unknown
  for (let i = 0; i < WRITE_RETRIES; i++) {
    try {
      writeTemp(tmp, content)
      const current = readOnce(filePath)
      if (current.status === 'unreadable') throw new Error(current.error)
      if ((current.status === 'ok' ? current.hash : null) !== expectedHash) throw new DiskChangedError()
      fs.renameSync(tmp, filePath)
      return
    } catch (err) {
      lastErr = err
      try {
        fs.rmSync(tmp, { force: true })
      } catch {
        /* ignore */
      }
      if (err instanceof DiskChangedError) throw err
      if (i < WRITE_RETRIES - 1) await sleep(50 * (i + 1))
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr))
}

/** Delete a file only if it still has the content that was preserved elsewhere. */
function removeIfUnchanged(filePath: string, hash: string): boolean {
  const current = readOnce(filePath)
  if (current.status === 'missing') return true
  if (current.status !== 'ok' || current.hash !== hash) return false
  try {
    fs.unlinkSync(filePath)
    return true
  } catch {
    return false
  }
}

export class StorageService {
  private folder: string | null = null
  private notes = new Map<string, LiveNote>()
  /** Notes whose file was removed externally; kept so an open window can still save its edits. */
  private removed = new Map<string, LiveNote>()
  private watcher: FSWatcher | null = null
  private scanTimer: NodeJS.Timeout | null = null
  private watchTimer: NodeJS.Timeout | null = null
  private listeners = new Set<(e: StorageEvent) => void>()
  private available = true
  /** Changes whenever the folder changes; async work from an older epoch is dropped. */
  private epoch = 0
  private runningScan: Promise<void> | null = null
  private queuedScan: Promise<void> | null = null
  private recoveryChecked = false

  onEvent(cb: (e: StorageEvent) => void): () => void {
    this.listeners.add(cb)
    return () => this.listeners.delete(cb)
  }

  private emit(e: StorageEvent): void {
    for (const cb of this.listeners) cb(e)
  }

  getFolder(): string | null {
    return this.folder
  }

  isAvailable(): boolean {
    return this.available
  }

  trashDir(): string {
    if (!this.folder) throw new Error('No storage folder')
    return path.join(this.folder, TRASH_DIR)
  }

  /**
   * Switch to a collection. With `create: false` a missing folder is reported as unavailable
   * instead of being created, and picked up once it returns (e.g. an unmounted drive).
   */
  async setFolder(folder: string, opts: { create?: boolean } = {}): Promise<void> {
    // Before closing, so a folder that cannot be created leaves the current collection open
    if (opts.create !== false) fs.mkdirSync(path.join(folder, TRASH_DIR), { recursive: true })
    await this.close()
    this.folder = folder
    this.available = true
    this.recoveryChecked = false
    await this.rescan()
    this.scanTimer = setInterval(() => {
      void this.rescan()
    }, SCAN_INTERVAL_MS)
  }

  async close(): Promise<void> {
    if (this.scanTimer) clearInterval(this.scanTimer)
    if (this.watchTimer) clearTimeout(this.watchTimer)
    this.scanTimer = null
    this.watchTimer = null
    this.epoch++
    if (this.watcher) {
      await this.watcher.close()
      this.watcher = null
    }
    await this.queuedScan
    await this.runningScan
    await Promise.all([...this.notes.values()].map((live) => live.saveQueue))
    this.notes.clear()
    this.removed.clear()
    this.folder = null
  }

  private startWatching(): void {
    const folder = this.folder
    if (!folder || this.watcher) return
    this.watcher = chokidar.watch(folder, {
      ignoreInitial: true,
      awaitWriteFinish: { stabilityThreshold: 300, pollInterval: 100 },
      ignored: (p) => {
        const base = path.basename(p)
        return TEMP_SUFFIX_RE.test(base) || (base.startsWith('.') && path.resolve(p) !== path.resolve(folder))
      },
      depth: 0
    })
    const schedule = (filePath: string, delay: number) => {
      if (!filePath.endsWith('.md')) return
      if (this.watchTimer) clearTimeout(this.watchTimer)
      this.watchTimer = setTimeout(() => {
        this.watchTimer = null
        void this.rescan()
      }, delay)
    }
    this.watcher.on('add', (p) => schedule(p, WATCH_DEBOUNCE_MS))
    this.watcher.on('change', (p) => schedule(p, WATCH_DEBOUNCE_MS))
    this.watcher.on('unlink', (p) => schedule(p, WATCH_DEBOUNCE_MS + REPLACE_GRACE_MS))
    // The periodic rescan still covers changes if watching fails
    this.watcher.on('error', () => undefined)
  }

  /** Run `task` after all earlier work for this note. */
  private enqueue<T>(live: LiveNote, task: () => Promise<T> | T): Promise<T> {
    const result = live.saveQueue.then(task)
    live.saveQueue = result.then(
      () => undefined,
      () => undefined
    )
    return result
  }

  // --- Recovery snapshots -------------------------------------------------------------------

  /** Recovery is a safety net: failing to write it must not block editing or saving. */
  private snapshot(noteId: string, kind: 'base' | 'local' | 'disk' | 'pending', raw: string): void {
    try {
      writeRecoverySnapshot(noteId, kind, raw)
    } catch (err) {
      console.error(`Could not write ${kind} recovery snapshot`, err)
    }
  }

  private persistPending(live: LiveNote): void {
    this.snapshot(live.id, 'pending', this.serializeLive(live))
    if (!this.folder || live.pendingMetaHash === live.baseHash) return
    try {
      writePendingMeta(live.id, { folder: this.folder, baseRaw: live.baseRaw })
      live.pendingMetaHash = live.baseHash
    } catch (err) {
      console.error('Could not write recovery metadata', err)
    }
  }

  private clearPending(live: LiveNote): void {
    live.pendingMetaHash = null
    try {
      clearPendingRecovery(live.id)
    } catch {
      /* ignore */
    }
  }

  /** Bring back edits that never reached the note file (crash, forced quit, failed save). */
  private async restorePending(folder: string): Promise<void> {
    for (const entry of listPendingRecovery()) {
      const { noteId } = entry
      const pending = readOnce(entry.file)
      if (pending.status !== 'ok' || !isSafeNoteId(noteId)) continue
      const meta = readPendingMeta(noteId)
      if (meta && path.resolve(meta.folder) !== path.resolve(folder)) continue
      const doc = parseNoteMarkdown(pending.raw, noteId)

      let live = this.notes.get(noteId)
      if (!live) {
        // Without metadata we cannot tell which collection it belongs to; leave the snapshot alone
        if (!meta || fs.existsSync(path.join(folder, TRASH_DIR, trashFileName(noteId)))) continue
        const filePath = path.join(folder, noteFileName(noteId))
        if (fs.existsSync(filePath)) continue
        live = this.liveFromSnapshot(this.snapshotFromRaw(filePath, meta.baseRaw, 0, noteId), filePath)
        live.missingOnDisk = true
        this.notes.set(noteId, live)
      }
      const target = live
      await this.enqueue(target, () => {
        if (target.dirty) return
        if (doc.bodyMarkdown === target.editorBody && sameMetadata(doc.frontMatter, target.editorFrontMatter)) {
          if (!target.missingOnDisk) {
            this.clearPending(target)
            return
          }
        }
        // Older versions stored no base. If the file was written later, the edit was superseded
        // or cannot be placed; keep the snapshot on disk without touching the note.
        if (!meta && entry.mtimeMs < target.mtimeMs) return

        this.snapshot(noteId, 'local', pending.raw)
        this.replaceBody(target, doc.bodyMarkdown, {
          unsupported: doc.unsupportedMarkup,
          reason: doc.unsupportedReason
        })
        target.editorFrontMatter = { ...doc.frontMatter, id: noteId }
        target.dirty = true
        if (target.missingOnDisk) {
          this.setDeletedConflict(target)
        } else if (!meta) {
          this.setBodyConflict(target, 'Unsaved edits from an earlier session differ from this note.')
        } else if (contentSha(meta.baseRaw) !== target.diskHash) {
          const base = parseNoteMarkdown(meta.baseRaw, noteId)
          target.baseRaw = meta.baseRaw
          target.baseHash = contentSha(meta.baseRaw)
          target.baseBody = base.bodyMarkdown
          target.baseFrontMatter = base.frontMatter
          this.reconcile(target)
        } else {
          this.emit({ type: 'note-external', noteId })
        }
      })
    }
  }

  // --- Note state ---------------------------------------------------------------------------

  private snapshotFromRaw(filePath: string, raw: string, mtimeMs: number, knownId?: string): NoteSnapshot {
    const doc = parseNoteMarkdown(raw, knownId ?? idFromFileName(path.basename(filePath, '.md')))
    return {
      id: doc.frontMatter.id,
      fileName: path.basename(filePath),
      raw,
      contentHash: contentSha(raw),
      frontMatter: doc.frontMatter,
      bodyMarkdown: doc.bodyMarkdown,
      mtimeMs,
      unsupportedMarkup: doc.unsupportedMarkup,
      unsupportedReason: doc.unsupportedReason
    }
  }

  private liveFromSnapshot(snap: NoteSnapshot, filePath: string): LiveNote {
    return {
      id: snap.id,
      fileName: snap.fileName,
      filePath,
      baseRaw: snap.raw,
      baseHash: snap.contentHash,
      baseFrontMatter: { ...snap.frontMatter },
      baseBody: snap.bodyMarkdown,
      editorBody: snap.bodyMarkdown,
      editorFrontMatter: { ...snap.frontMatter },
      diskRaw: snap.raw,
      diskHash: snap.contentHash,
      dirty: false,
      unsupportedMarkup: snap.unsupportedMarkup,
      unsupportedReason: snap.unsupportedReason,
      conflict: null,
      saveQueue: Promise.resolve(),
      mtimeMs: snap.mtimeMs,
      missingOnDisk: false,
      revision: 1,
      history: new Map(),
      identicalCopies: new Map(),
      pendingMetaHash: null
    }
  }

  /**
   * Change the body from outside the editor; edits based on the old body become stale.
   * `support` is recomputed only here and for source edits: an open rich editor keeps working
   * on text it produced itself, and must be told (new revision) before that changes.
   */
  private replaceBody(
    live: LiveNote,
    body: string,
    support: { unsupported: boolean; reason?: string } = inspectBody(body)
  ): void {
    if (body === live.editorBody && (!support.unsupported || live.unsupportedMarkup)) return
    live.history.set(live.revision, live.editorBody)
    live.history.delete(live.revision - REVISION_HISTORY)
    live.revision++
    live.editorBody = body
    live.unsupportedMarkup = support.unsupported
    live.unsupportedReason = support.reason
  }

  private refreshSupport(live: LiveNote): void {
    const { unsupported, reason } = inspectBody(live.editorBody)
    live.unsupportedMarkup = unsupported
    live.unsupportedReason = reason
  }

  private refreshDirty(live: LiveNote): void {
    live.dirty =
      live.editorBody !== live.baseBody || !sameMetadata(live.editorFrontMatter, live.baseFrontMatter)
    if (live.dirty) this.persistPending(live)
    else this.clearPending(live)
  }

  private setDisk(live: LiveNote, read: { raw: string; hash: string; mtimeMs: number }): void {
    live.diskRaw = read.raw
    live.diskHash = read.hash
    live.mtimeMs = read.mtimeMs
  }

  /** Make the last seen file content the note's state, discarding editor state. */
  private adoptDisk(live: LiveNote): void {
    const doc = parseNoteMarkdown(live.diskRaw, live.id)
    live.baseRaw = live.diskRaw
    live.baseHash = live.diskHash
    live.baseBody = doc.bodyMarkdown
    live.baseFrontMatter = { ...doc.frontMatter }
    this.replaceBody(live, doc.bodyMarkdown, {
      unsupported: doc.unsupportedMarkup,
      reason: doc.unsupportedReason
    })
    live.editorFrontMatter = { ...doc.frontMatter }
    live.dirty = false
    live.conflict = null
    this.clearPending(live)
    this.emit({ type: 'note-external', noteId: live.id })
  }

  private serializeLive(live: LiveNote): string {
    return serializeNoteMarkdown({
      frontMatter: live.editorFrontMatter,
      bodyMarkdown: live.editorBody,
      unsupportedMarkup: live.unsupportedMarkup,
      unsupportedReason: live.unsupportedReason
    })
  }

  private setConflict(live: LiveNote, conflict: Omit<NoteConflict, 'noteId' | 'baseHash' | 'localHash'>): void {
    live.conflict = {
      noteId: live.id,
      baseHash: live.baseHash,
      localHash: contentSha(this.serializeLive(live)),
      localBody: live.editorBody,
      ...conflict
    }
    this.emit({ type: 'conflict', conflict: live.conflict })
  }

  private setBodyConflict(live: LiveNote, message: string): void {
    this.setConflict(live, {
      kind: 'body',
      message,
      diskHash: live.diskHash,
      diskBody: parseNoteMarkdown(live.diskRaw, live.id).bodyMarkdown
    })
  }

  private setDeletedConflict(live: LiveNote): void {
    this.setConflict(live, {
      kind: 'deleted_externally',
      message: 'This note file disappeared while you had unsaved edits. Your edits are preserved locally.',
      diskHash: live.diskHash
    })
  }

  private markMissing(live: LiveNote): void {
    live.missingOnDisk = true
    if (live.dirty || (live.conflict && live.conflict.kind !== 'duplicate_id')) {
      live.dirty = true
      this.persistPending(live)
      this.setDeletedConflict(live)
    } else {
      live.conflict = null
      this.notes.delete(live.id)
      this.removed.set(live.id, live)
    }
  }

  /** Merge editor changes with a file that changed since `base`, or raise a conflict. */
  private reconcile(live: LiveNote): void {
    const diskDoc = parseNoteMarkdown(live.diskRaw, live.id)
    this.snapshot(live.id, 'base', live.baseRaw)
    this.snapshot(live.id, 'local', this.serializeLive(live))
    this.snapshot(live.id, 'disk', live.diskRaw)

    const bodyMerge = mergeBodies(live.baseBody, live.editorBody, diskDoc.bodyMarkdown)
    const metaMerge = mergeFrontMatter(live.baseFrontMatter, live.editorFrontMatter, diskDoc.frontMatter)

    if (!bodyMerge.clean || metaMerge.conflicts.length > 0) {
      const color = metaMerge.conflicts.includes('color')
      this.setConflict(live, {
        kind: !bodyMerge.clean ? 'body' : color ? 'color' : 'metadata',
        message: !bodyMerge.clean
          ? 'This note changed on disk and locally in overlapping ways.'
          : color
            ? 'Note color changed both locally and on disk.'
            : 'Note properties changed both locally and on disk.',
        diskHash: live.diskHash,
        diskBody: diskDoc.bodyMarkdown,
        localColor: live.editorFrontMatter.color,
        diskColor: diskDoc.frontMatter.color
      })
      return
    }

    live.baseBody = diskDoc.bodyMarkdown
    live.baseFrontMatter = { ...diskDoc.frontMatter }
    live.baseRaw = live.diskRaw
    live.baseHash = live.diskHash
    this.replaceBody(live, bodyMerge.merged)
    live.editorFrontMatter = metaMerge.merged
    live.conflict = null
    this.refreshDirty(live)
    if (!live.dirty) live.editorFrontMatter = { ...live.baseFrontMatter }
    this.emit({ type: 'note-external', noteId: live.id })
  }

  // --- Scanning -----------------------------------------------------------------------------

  /** Bring memory in line with the folder. Scans never overlap; a request during one queues another. */
  rescan(): Promise<void> {
    if (this.queuedScan) return this.queuedScan
    if (!this.runningScan) return this.startScan()
    this.queuedScan = this.runningScan.then(() => {
      this.queuedScan = null
      return this.startScan()
    })
    return this.queuedScan
  }

  private startScan(): Promise<void> {
    const scan = this.scan()
      .catch((err) => console.error('Rescan failed', err))
      .then(() => {
        this.runningScan = null
      })
    this.runningScan = scan
    return scan
  }

  private setUnavailable(reason: string): void {
    if (!this.available) return
    this.available = false
    this.emit({ type: 'storage-unavailable', reason })
  }

  private async scan(): Promise<void> {
    const folder = this.folder
    const epoch = this.epoch
    if (!folder) return

    let files: string[]
    try {
      files = fs
        .readdirSync(folder, { withFileTypes: true })
        .filter((e) => !e.isDirectory() && e.name.endsWith('.md') && !e.name.startsWith('.'))
        .map((e) => path.join(folder, e.name))
        .sort()
    } catch (err) {
      const missing = errorCode(err) === 'ENOENT'
      this.setUnavailable(
        missing ? 'Storage folder is missing or unavailable.' : `Storage folder cannot be read: ${errorMessage(err)}`
      )
      return
    }
    if (!this.available) {
      this.available = true
      this.emit({ type: 'storage-restored' })
    }
    this.startWatching()

    const known = new Map([...this.notes.values()].map((live) => [live.filePath, live]))
    const reads = new Map<string, ReadResult>()
    for (let i = 0; i < files.length; i += READ_CONCURRENCY) {
      const batch = files.slice(i, i + READ_CONCURRENCY)
      const results = await Promise.all(batch.map((f) => stableRead(f, known.get(f)?.diskHash)))
      if (epoch !== this.epoch) return
      batch.forEach((f, j) => reads.set(f, results[j]))
    }

    const byId = new Map<string, FileCopy[]>()
    const ownerByPath = new Map<string, string>()
    for (const [filePath, read] of reads) {
      if (read.status !== 'ok') continue
      const owner = known.get(filePath)
      const id =
        owner && owner.diskHash === read.hash
          ? owner.id
          : this.snapshotFromRaw(filePath, read.raw, read.mtimeMs, owner?.id).id
      ownerByPath.set(filePath, id)
      byId.set(id, [...(byId.get(id) ?? []), { filePath, hash: read.hash }])
    }

    for (const [id, copies] of byId) {
      await this.applyCopies(id, copies, epoch)
      if (epoch !== this.epoch) return
    }

    for (const live of [...this.notes.values()]) {
      await this.enqueue(live, () => {
        if (epoch !== this.epoch || this.notes.get(live.id) !== live || live.missingOnDisk) return
        const owner = ownerByPath.get(live.filePath)
        const gone = readOnce(live.filePath).status === 'missing'
        if (gone && !fs.existsSync(folder)) return
        if (gone || (owner !== undefined && owner !== live.id)) this.markMissing(live)
      })
    }
    if (epoch !== this.epoch) return

    if (!this.recoveryChecked) {
      this.recoveryChecked = true
      await this.restorePending(folder)
    }
    this.emit({ type: 'notes-changed' })
  }

  /** Apply the files that carry one note ID: one is the note, any others are sync copies. */
  private async applyCopies(id: string, copies: FileCopy[], epoch: number): Promise<void> {
    let live = this.notes.get(id) ?? this.removed.get(id)
    let primary = copies.find((c) => c.filePath === live?.filePath)
    if (!primary) {
      // The note keeps its own file while that exists, even if it is briefly unreadable
      const own = live && !live.missingOnDisk ? readOnce(live.filePath) : null
      if (own?.status === 'unreadable') return
      primary = copies.find((c) => path.basename(c.filePath) === noteFileName(id)) ?? copies[0]
    }

    if (!live) {
      // Files may have changed since they were read; a deleted note must not come back
      const now = readOnce(primary.filePath)
      if (now.status !== 'ok' || now.hash !== primary.hash) {
        void this.rescan()
        return
      }
      live = this.liveFromSnapshot(
        this.snapshotFromRaw(primary.filePath, now.raw, now.mtimeMs, id),
        primary.filePath
      )
      this.notes.set(id, live)
    } else if (this.removed.delete(id)) {
      this.notes.set(id, live)
    }

    const target = live
    const primaryPath = primary.filePath
    await this.enqueue(target, () => {
      if (epoch !== this.epoch || this.notes.get(id) !== target) return
      this.syncFromFile(target, primaryPath)
      this.checkCopies(target, copies.filter((c) => c.filePath !== primaryPath))
    })
  }

  private syncFromFile(live: LiveNote, filePath: string): void {
    const read = readOnce(filePath)
    if (read.status !== 'ok') return
    if (
      read.hash !== live.diskHash &&
      this.snapshotFromRaw(filePath, read.raw, read.mtimeMs, live.id).id !== live.id
    ) {
      return
    }
    live.filePath = filePath
    live.fileName = path.basename(filePath)
    live.missingOnDisk = false
    const wasDeleted = live.conflict?.kind === 'deleted_externally'
    if (wasDeleted) live.conflict = null

    const changed = read.hash !== live.diskHash
    this.setDisk(live, read)
    if (changed) {
      const editorInUse = live.dirty || (live.conflict && live.conflict.kind !== 'duplicate_id')
      if (editorInUse) this.reconcile(live)
      else this.adoptDisk(live)
    } else if (wasDeleted) {
      this.emit({ type: 'note-external', noteId: live.id })
    }
  }

  private checkCopies(live: LiveNote, others: FileCopy[]): void {
    let divergent: { filePath: string; raw: string; hash: string } | null = null
    for (const { filePath } of others) {
      const read = readOnce(filePath)
      if (read.status !== 'ok') continue
      if (read.hash === live.diskHash) live.identicalCopies.set(filePath, read.hash)
      else if (live.identicalCopies.get(filePath) !== read.hash) {
        divergent ??= { filePath, raw: read.raw, hash: read.hash }
      }
    }
    const current = live.conflict
    if (!divergent) {
      if (current?.kind === 'duplicate_id') {
        live.conflict = null
        this.emit({ type: 'note-external', noteId: live.id })
      }
      return
    }
    if (current && current.kind !== 'duplicate_id') return
    if (current?.duplicatePath === divergent.filePath && current.diskHash === divergent.hash) return
    this.snapshot(live.id, 'disk', divergent.raw)
    this.setConflict(live, {
      kind: 'duplicate_id',
      message: 'Another file shares this note ID but has different content (likely a sync conflict copy).',
      diskHash: divergent.hash,
      diskBody: parseNoteMarkdown(divergent.raw, live.id).bodyMarkdown,
      duplicatePath: divergent.filePath
    })
  }

  // --- Reading notes ------------------------------------------------------------------------

  listNotes(): NoteSummary[] {
    const items: NoteSummary[] = []
    for (const live of this.notes.values()) {
      items.push({
        id: live.id,
        color: live.editorFrontMatter.color,
        title: deriveTitle(live.editorBody),
        preview: derivePreview(live.editorBody),
        createdAt: String(live.editorFrontMatter.created_at),
        updatedAt: String(live.editorFrontMatter.updated_at),
        fileName: live.fileName,
        trashed: false,
        unsupportedMarkup: live.unsupportedMarkup
      })
    }
    items.sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0))
    return items
  }

  searchNotes(query: string): NoteSummary[] {
    const q = query.trim().toLowerCase()
    if (!q) return this.listNotes()
    return this.listNotes().filter(
      (n) =>
        n.title.toLowerCase().includes(q) ||
        n.preview.toLowerCase().includes(q) ||
        this.notes.get(n.id)?.editorBody.toLowerCase().includes(q)
    )
  }

  getLive(noteId: string): LiveNote | undefined {
    return this.notes.get(noteId)
  }

  dirtyNoteIds(): string[] {
    return [...this.notes.values()].filter((live) => live.dirty).map((live) => live.id)
  }

  // --- Editing and saving -------------------------------------------------------------------

  createNote(color: NoteColor = DEFAULT_NOTE_COLOR): NoteSummary {
    if (!this.folder) throw new Error('No storage folder')
    if (!this.available) throw new Error('Storage unavailable')

    const id = generateNoteId()
    const filePath = path.join(this.folder, noteFileName(id))
    const raw = serializeNoteMarkdown({
      frontMatter: createEmptyFrontMatter(id, color),
      bodyMarkdown: '',
      unsupportedMarkup: false
    })
    const tmp = `${filePath}.${process.pid}.tmp`
    writeTemp(tmp, raw)
    fs.renameSync(tmp, filePath)
    this.notes.set(id, this.liveFromSnapshot(this.snapshotFromRaw(filePath, raw, Date.now()), filePath))
    this.emit({ type: 'notes-changed' })
    return this.listNotes().find((n) => n.id === id)!
  }

  /**
   * Accept an edit. `baseRevision` is the revision the editor was showing: if the body was
   * replaced since then, the edit is merged into the newer body instead of overwriting it.
   */
  setEditorBody(
    noteId: string,
    bodyMarkdown: string,
    context: { baseRevision?: number; mode?: EditorMode } = {}
  ): ActionResult {
    const live = this.notes.get(noteId) ?? this.removed.get(noteId)
    if (!live) return { ok: false, error: 'This note no longer exists.' }

    const text = bodyMarkdown.replace(/\r\n/g, '\n')
    const incoming = text.length === 0 || text.endsWith('\n') ? text : text + '\n'
    const baseRevision = context.baseRevision ?? live.revision

    if (baseRevision === live.revision) {
      if (incoming === live.editorBody) return { ok: true }
      if (context.mode === 'rich' && live.unsupportedMarkup) {
        // The rich editor cannot have loaded this body, so its content must not replace it
        this.snapshot(noteId, 'local', incoming)
        return { ok: false, error: 'This note can only be edited as source.' }
      }
      live.editorBody = incoming
      if (context.mode !== 'rich') this.refreshSupport(live)
      this.refreshDirty(live)
    } else {
      const base = live.history.get(baseRevision)
      if (base === incoming) return { ok: true }
      this.snapshot(noteId, 'local', incoming)
      const merge =
        base === undefined
          ? { merged: incoming, clean: false }
          : mergeBodies(base, incoming, live.editorBody)
      // Later edits from the same stale editor build on this one
      if (base !== undefined) live.history.set(baseRevision, incoming)
      if (!merge.clean) this.snapshot(noteId, 'disk', this.serializeLive(live))
      this.replaceBody(live, merge.clean ? merge.merged : incoming)
      this.refreshDirty(live)
      if (!merge.clean && live.dirty && !live.missingOnDisk) {
        this.setBodyConflict(live, 'This note changed while you were editing it.')
      } else {
        this.emit({ type: 'note-external', noteId })
      }
    }

    if (live.dirty && this.removed.delete(noteId)) {
      this.notes.set(noteId, live)
      this.setDeletedConflict(live)
    }
    return { ok: true }
  }

  setColor(noteId: string, color: NoteColor): void {
    const live = this.notes.get(noteId)
    if (!live || live.editorFrontMatter.color === color) return
    live.editorFrontMatter = {
      ...live.editorFrontMatter,
      color,
      updated_at: new Date().toISOString()
    }
    this.refreshDirty(live)
  }

  async saveNote(noteId: string): Promise<SaveResult> {
    const live = this.notes.get(noteId)
    if (!live) {
      // Removed externally with nothing unsaved
      return this.removed.has(noteId) ? { ok: true } : { ok: false, error: 'Note not found' }
    }
    return this.enqueue(live, () => this.saveLive(live))
  }

  /** Must run inside the note's queue. */
  private async saveLive(live: LiveNote): Promise<SaveResult> {
    if (live.conflict && live.conflict.kind !== 'duplicate_id') return { ok: false, conflict: live.conflict }
    if (!live.dirty && !live.missingOnDisk) return { ok: true }

    for (let attempt = 0; attempt < SAVE_ATTEMPTS; attempt++) {
      const folder = this.folder
      if (!folder || !this.available || !fs.existsSync(folder)) {
        return { ok: false, error: 'Storage folder unavailable' }
      }
      if (live.missingOnDisk) {
        live.fileName = noteFileName(live.id)
        live.filePath = path.join(folder, live.fileName)
      }

      let read = await stableRead(live.filePath, live.diskHash)
      if (read.status === 'missing' && !live.missingOnDisk) {
        await sleep(REPLACE_GRACE_MS)
        read = await stableRead(live.filePath, live.diskHash)
        if (read.status === 'missing') {
          if (!fs.existsSync(folder)) return { ok: false, error: 'Storage folder unavailable' }
          this.markMissing(live)
          return live.conflict ? { ok: false, conflict: live.conflict } : { ok: true }
        }
      }
      if (read.status === 'unreadable') return { ok: false, error: read.error }
      if (read.status === 'ok') {
        live.missingOnDisk = false
        this.setDisk(live, read)
        if (read.hash !== live.baseHash) {
          this.reconcile(live)
          if (live.conflict) return { ok: false, conflict: live.conflict }
          if (!live.dirty) return { ok: true }
        }
      }

      if (live.editorBody !== live.baseBody || !sameMetadata(live.editorFrontMatter, live.baseFrontMatter)) {
        live.editorFrontMatter = { ...live.editorFrontMatter, updated_at: new Date().toISOString() }
      }
      // The editor may change while the write is retried; remember exactly what is written
      const body = live.editorBody
      const frontMatter = { ...live.editorFrontMatter }
      const raw = this.serializeLive(live)
      try {
        await writeAtomic(live.filePath, raw, read.status === 'ok' ? read.hash : null)
      } catch (err) {
        if (err instanceof DiskChangedError) continue
        this.persistPending(live)
        return { ok: false, error: errorMessage(err) }
      }

      this.setDisk(live, { raw, hash: contentSha(raw), mtimeMs: Date.now() })
      live.baseRaw = raw
      live.baseHash = live.diskHash
      live.baseBody = body
      live.baseFrontMatter = frontMatter
      live.missingOnDisk = false
      this.snapshot(live.id, 'base', raw)
      this.refreshDirty(live)
      this.emit({ type: 'notes-changed' })
      return { ok: true }
    }
    this.persistPending(live)
    return { ok: false, error: 'The note file keeps changing on disk. Your edits are kept; try again.' }
  }

  /** Save everything; returns the IDs that still have unsaved edits. */
  async flushAll(): Promise<string[]> {
    const failed: string[] = []
    for (const id of this.dirtyNoteIds()) {
      const result = await this.saveNote(id)
      if (!result.ok || this.notes.get(id)?.dirty) failed.push(id)
    }
    return failed
  }

  // --- Trash --------------------------------------------------------------------------------

  async deleteNote(noteId: string): Promise<ActionResult> {
    const live = this.notes.get(noteId)
    if (!live || !this.folder) return { ok: true }
    return this.enqueue(live, async () => {
      if (live.dirty) await this.saveLive(live)
      const read = live.missingOnDisk
        ? ({ status: 'missing' } as const)
        : await stableRead(live.filePath, live.diskHash)
      if (read.status === 'unreadable') return { ok: false, error: read.error }

      const written: Array<{ file: string; hash: string }> = []
      try {
        const keepsEdits = live.dirty || live.conflict !== null || read.status === 'missing'
        const main = keepsEdits ? this.serializeLive(live) : read.raw
        written.push(await this.writeToTrash(parseNoteMarkdown(main, noteId), noteId))
        // Unsaved edits replaced a different version on disk: keep that one recoverable as well
        if (keepsEdits && read.status === 'ok') {
          const disk = parseNoteMarkdown(read.raw, noteId)
          if (disk.bodyMarkdown !== live.editorBody) {
            written.push(await this.writeToTrash(disk, generateNoteId()))
          }
        }
        if (read.status === 'ok' && !removeIfUnchanged(live.filePath, read.hash)) {
          throw new Error('The note file is in use or just changed. Try again.')
        }
      } catch (err) {
        for (const w of written) removeIfUnchanged(w.file, w.hash)
        return { ok: false, error: errorMessage(err) }
      }
      this.notes.delete(noteId)
      this.clearPending(live)
      this.emit({ type: 'notes-changed' })
      return { ok: true }
    })
  }

  private async writeToTrash(doc: NoteDocument, id: string): Promise<{ file: string; hash: string }> {
    fs.mkdirSync(this.trashDir(), { recursive: true })
    const file = path.join(this.trashDir(), trashFileName(id))
    // Never overwrite an older deleted version of the same note
    if (fs.existsSync(file)) fs.renameSync(file, path.join(this.trashDir(), trashFileName(generateNoteId())))
    const raw = serializeNoteMarkdown({
      ...doc,
      frontMatter: { ...doc.frontMatter, id, deleted_at: new Date().toISOString() }
    })
    await writeAtomic(file, raw, null)
    return { file, hash: contentSha(raw) }
  }

  listTrash(): Array<NoteSummary & { deletedAt: string }> {
    if (!this.folder || !fs.existsSync(this.trashDir())) return []
    const out: Array<NoteSummary & { deletedAt: string }> = []
    for (const f of fs.readdirSync(this.trashDir())) {
      // Trash actions address entries by file name, so that is their ID
      const id = path.basename(f, '.md')
      if (!f.endsWith('.md') || !isSafeNoteId(id)) continue
      const read = readOnce(path.join(this.trashDir(), f))
      if (read.status !== 'ok') continue
      const doc = parseNoteMarkdown(read.raw, id)
      out.push({
        id,
        color: doc.frontMatter.color,
        title: deriveTitle(doc.bodyMarkdown),
        preview: derivePreview(doc.bodyMarkdown),
        createdAt: String(doc.frontMatter.created_at),
        updatedAt: String(doc.frontMatter.updated_at),
        fileName: f,
        trashed: true,
        unsupportedMarkup: doc.unsupportedMarkup,
        deletedAt: String(doc.frontMatter.deleted_at ?? doc.frontMatter.updated_at)
      })
    }
    out.sort((a, b) => (Date.parse(b.deletedAt) || 0) - (Date.parse(a.deletedAt) || 0))
    return out
  }

  async restoreFromTrash(noteId: string): Promise<ActionResult> {
    if (!this.folder) return { ok: false, error: 'No storage folder' }
    if (!isSafeNoteId(noteId)) return { ok: false, error: 'Invalid note ID' }
    const trashPath = path.join(this.trashDir(), trashFileName(noteId))
    const trashed = readOnce(trashPath)
    if (trashed.status === 'missing') return { ok: false, error: 'Not in trash' }
    if (trashed.status === 'unreadable') return { ok: false, error: trashed.error }

    const doc = parseNoteMarkdown(trashed.raw, noteId)
    delete doc.frontMatter.deleted_at
    doc.frontMatter.id = noteId
    const raw = serializeNoteMarkdown(doc)

    const existing = this.notes.get(noteId)
    if (existing && this.serializeLive(existing) !== raw) {
      return {
        ok: false,
        error:
          'An active note with the same ID already exists and differs. Use Keep both from conflicts, or permanently delete one first.'
      }
    }
    const dest = path.join(this.folder, noteFileName(noteId))
    const current = readOnce(dest)
    if (current.status === 'unreadable' || (current.status === 'ok' && current.raw !== raw)) {
      return {
        ok: false,
        error: 'A divergent active file with this ID exists. Restore canceled to avoid overwrite.'
      }
    }
    try {
      if (!existing && current.status === 'missing') await writeAtomic(dest, raw, null)
    } catch (err) {
      return { ok: false, error: errorMessage(err) }
    }
    removeIfUnchanged(trashPath, trashed.hash)
    await this.rescan()
    return { ok: true }
  }

  async permanentlyDelete(noteId: string): Promise<void> {
    if (!this.folder || !isSafeNoteId(noteId)) return
    const trashPath = path.join(this.trashDir(), trashFileName(noteId))
    if (fs.existsSync(trashPath)) fs.unlinkSync(trashPath)
  }

  async emptyTrash(): Promise<void> {
    if (!this.folder || !fs.existsSync(this.trashDir())) return
    for (const f of fs.readdirSync(this.trashDir())) {
      if (f.endsWith('.md')) {
        try {
          fs.unlinkSync(path.join(this.trashDir(), f))
        } catch {
          /* ignore */
        }
      }
    }
  }

  // --- Conflicts ----------------------------------------------------------------------------

  async resolveConflict(
    noteId: string,
    resolution: 'keep_local' | 'keep_disk' | 'keep_both'
  ): Promise<ActionResult> {
    const live = this.notes.get(noteId)
    if (!live) return { ok: false, error: 'Note not found' }
    return this.enqueue(live, async () => {
      if (!live.conflict) return { ok: true }
      try {
        if (live.conflict.kind === 'duplicate_id') await this.resolveDuplicate(live, resolution)
        else if (live.conflict.kind === 'deleted_externally') await this.resolveDeleted(live, resolution)
        else await this.resolveOverlap(live, resolution)
        return { ok: true }
      } catch (err) {
        return { ok: false, error: errorMessage(err) }
      } finally {
        this.emit({ type: 'notes-changed' })
      }
    })
  }

  private async saveResolved(live: LiveNote): Promise<void> {
    live.conflict = null
    live.dirty = true
    const result = await this.saveLive(live)
    if (!result.ok) throw new Error(result.error ?? result.conflict?.message ?? 'Could not save the note')
  }

  private async resolveDeleted(live: LiveNote, resolution: string): Promise<void> {
    if (resolution !== 'keep_disk') return this.saveResolved(live)
    // Accept the deletion; the discarded edits stay in the recovery folder
    this.snapshot(live.id, 'local', this.serializeLive(live))
    this.notes.delete(live.id)
    this.clearPending(live)
  }

  private async resolveOverlap(live: LiveNote, resolution: string): Promise<void> {
    const read = await stableRead(live.filePath, live.diskHash)
    if (read.status === 'unreadable') throw new Error(read.error)
    if (read.status === 'ok') this.setDisk(live, read)

    if (resolution === 'keep_local') {
      const disk = parseNoteMarkdown(live.diskRaw, live.id)
      this.snapshot(live.id, 'disk', live.diskRaw)
      live.baseRaw = live.diskRaw
      live.baseHash = live.diskHash
      live.baseBody = disk.bodyMarkdown
      live.baseFrontMatter = { ...disk.frontMatter }
      return this.saveResolved(live)
    }
    this.snapshot(live.id, 'local', this.serializeLive(live))
    if (resolution === 'keep_both') await this.addAsNewNote(this.serializeLive(live))
    this.adoptDisk(live)
  }

  /** Every choice keeps both versions; they differ in which one stays under this note's ID. */
  private async resolveDuplicate(live: LiveNote, resolution: string): Promise<void> {
    const copyPath = live.conflict!.duplicatePath!
    const copy = await stableRead(copyPath)
    if (copy.status === 'unreadable') throw new Error(copy.error)
    if (copy.status === 'ok') {
      if (resolution === 'keep_disk') {
        const own = readOnce(live.filePath)
        if (own.status !== 'ok' || own.hash !== live.diskHash) {
          throw new Error('The note file just changed. Try again.')
        }
        await this.addAsNewNote(this.serializeLive(live))
        await writeAtomic(live.filePath, copy.raw, own.hash)
        this.setDisk(live, copy)
        this.adoptDisk(live)
      } else {
        await this.addAsNewNote(copy.raw)
      }
      // If the copy is locked it stays behind; do not report it again while unchanged
      if (!removeIfUnchanged(copyPath, copy.hash)) live.identicalCopies.set(copyPath, copy.hash)
    }
    live.conflict = null
    this.emit({ type: 'note-external', noteId: live.id })
  }

  private async addAsNewNote(sourceRaw: string): Promise<void> {
    if (!this.folder) throw new Error('No storage folder')
    const id = generateNoteId()
    const doc = parseNoteMarkdown(sourceRaw, id)
    doc.frontMatter = { ...doc.frontMatter, id, updated_at: new Date().toISOString() }
    const raw = serializeNoteMarkdown(doc)
    const filePath = path.join(this.folder, noteFileName(id))
    await writeAtomic(filePath, raw, null)
    // A scan may already have picked the new file up
    if (!this.notes.has(id)) {
      this.notes.set(id, this.liveFromSnapshot(this.snapshotFromRaw(filePath, raw, Date.now()), filePath))
    }
  }

  // --- Collections --------------------------------------------------------------------------

  private async flushOrThrow(): Promise<void> {
    const failed = await this.flushAll()
    if (failed.length > 0) {
      throw new Error(
        `${failed.length} note(s) could not be saved. Resolve conflicts or save errors before changing folders.`
      )
    }
  }

  /** Open an existing collection folder without merging into the previous one. */
  async openCollection(folder: string): Promise<void> {
    if (this.folder && this.available) await this.flushOrThrow()
    await this.setFolder(folder)
  }

  /** Copy notes from current folder into a new folder (explicit migrate). */
  async migrateCollection(destFolder: string): Promise<void> {
    if (!this.folder) throw new Error('No current folder')
    if (path.resolve(destFolder) === path.resolve(this.folder)) {
      throw new Error('The selected folder is already the current notes folder.')
    }
    await this.flushOrThrow()

    const copies: Array<{ src: string; dest: string }> = []
    for (const sub of ['', TRASH_DIR]) {
      const srcDir = path.join(this.folder, sub)
      if (!fs.existsSync(srcDir)) continue
      for (const e of fs.readdirSync(srcDir, { withFileTypes: true })) {
        if (e.isDirectory() || !e.name.endsWith('.md')) continue
        const dest = path.join(destFolder, sub, e.name)
        if (fs.existsSync(dest)) {
          throw new Error(`Destination already contains ${path.join(sub, e.name)}. Migrate canceled to avoid overwrite.`)
        }
        copies.push({ src: path.join(srcDir, e.name), dest })
      }
    }

    fs.mkdirSync(path.join(destFolder, TRASH_DIR), { recursive: true })
    const done: string[] = []
    try {
      for (const { src, dest } of copies) {
        fs.copyFileSync(src, dest, fs.constants.COPYFILE_EXCL)
        done.push(dest)
      }
    } catch (err) {
      // Remove only the copies made here, so a retry is not blocked by them
      for (const dest of done) fs.rmSync(dest, { force: true })
      throw err
    }
    await this.setFolder(destFolder)
  }
}

export const storage = new StorageService()

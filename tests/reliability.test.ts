import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readPendingMeta, setAppDataRootForTests, writeRecoverySnapshot } from '../src/main/app-paths'
import { StorageService } from '../src/main/storage'
import { parseNoteMarkdown, serializeNoteMarkdown } from '../src/shared/markdown'
import { createEmptyFrontMatter } from '../src/shared/note-model'

const mktemp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'tack-reliability-'))

describe('storage reliability', () => {
  let appData: string
  let notesDir: string
  let storage: StorageService

  const fileOf = (id: string) => path.join(notesDir, `${id}.md`)
  const bodyOf = (file: string) => parseNoteMarkdown(fs.readFileSync(file, 'utf8')).bodyMarkdown
  const mdFiles = () => fs.readdirSync(notesDir).filter((f) => f.endsWith('.md'))
  const noteText = (id: string, body: string, extra: Record<string, unknown> = {}) =>
    serializeNoteMarkdown({
      frontMatter: { ...createEmptyFrontMatter(id), ...extra },
      bodyMarkdown: body,
      unsupportedMarkup: false
    })
  /** Change a note's body on disk, as a sync client or another editor would. */
  const editOnDisk = (id: string, body: string) => {
    const doc = parseNoteMarkdown(fs.readFileSync(fileOf(id), 'utf8'), id)
    fs.writeFileSync(fileOf(id), serializeNoteMarkdown({ ...doc, bodyMarkdown: body }), 'utf8')
  }
  const savedNote = async (body: string) => {
    const { id } = storage.createNote()
    storage.setEditorBody(id, body)
    expect((await storage.saveNote(id)).ok).toBe(true)
    return id
  }
  const failRenamesTo = (target: string) => {
    const rename = fs.renameSync
    return vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (to === target) throw Object.assign(new Error('EPERM: file is locked'), { code: 'EPERM' })
      rename(from, to)
    })
  }

  beforeEach(async () => {
    appData = mktemp()
    notesDir = mktemp()
    setAppDataRootForTests(appData)
    storage = new StorageService()
    await storage.setFolder(notesDir)
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await storage.close()
    setAppDataRootForTests(null)
    fs.rmSync(appData, { recursive: true, force: true })
    fs.rmSync(notesDir, { recursive: true, force: true })
  })

  describe('editor revisions', () => {
    it('rejects rich edits of a source-only note and keeps the note', async () => {
      const id = await savedNote('start\n')
      editOnDisk(id, 'see ![x](a.png)\n')
      await storage.rescan()
      const live = storage.getLive(id)!
      const result = storage.setEditorBody(id, '', { baseRevision: live.revision, mode: 'rich' })
      expect(result.ok).toBe(false)
      expect(live.editorBody).toBe('see ![x](a.png)\n')
      expect(live.dirty).toBe(false)
    })

    it('merges an edit made on an older body instead of overwriting the newer one', async () => {
      const id = await savedNote('one\ntwo\nthree\n')
      const revision = storage.getLive(id)!.revision
      editOnDisk(id, 'one\ntwo\nDISK\n')
      await storage.rescan()
      expect(storage.getLive(id)!.revision).toBeGreaterThan(revision)

      storage.setEditorBody(id, 'L\ntwo\nthree\n', { baseRevision: revision, mode: 'rich' })
      // A second keystroke sent before the window saw the new revision
      storage.setEditorBody(id, 'LO\ntwo\nthree\n', { baseRevision: revision, mode: 'rich' })
      expect(storage.getLive(id)!.conflict).toBeNull()
      expect(storage.getLive(id)!.editorBody).toBe('LO\ntwo\nDISK\n')
    })

    it('raises a conflict when a stale edit overlaps, and saving does not overwrite the file', async () => {
      const id = await savedNote('one\n')
      const revision = storage.getLive(id)!.revision
      editOnDisk(id, 'disk\n')
      await storage.rescan()
      storage.setEditorBody(id, 'mine\n', { baseRevision: revision, mode: 'rich' })
      expect(storage.getLive(id)!.conflict?.kind).toBe('body')
      expect((await storage.saveNote(id)).ok).toBe(false)
      expect(bodyOf(fileOf(id))).toBe('disk\n')

      expect((await storage.resolveConflict(id, 'keep_both')).ok).toBe(true)
      expect(storage.listNotes().map((n) => n.title).sort()).toEqual(['disk', 'mine'])
    })

    it('does not change the revision for the editor\'s own edits and saves', async () => {
      const id = await savedNote('one\n')
      const revision = storage.getLive(id)!.revision
      storage.setEditorBody(id, 'two\n', { baseRevision: revision, mode: 'rich' })
      await storage.saveNote(id)
      await storage.rescan()
      expect(storage.getLive(id)!.revision).toBe(revision)
    })
  })

  describe('saving', () => {
    it('keeps text typed while a write is being retried', async () => {
      const id = await savedNote('one\n')
      storage.setEditorBody(id, 'first\n')
      const rename = fs.renameSync
      let failed = false
      vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        if (to === fileOf(id) && !failed) {
          failed = true
          setTimeout(() => storage.setEditorBody(id, 'second\n'), 5)
          throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' })
        }
        rename(from, to)
      })
      expect((await storage.saveNote(id)).ok).toBe(true)
      expect(bodyOf(fileOf(id))).toBe('first\n')
      expect(storage.getLive(id)!.editorBody).toBe('second\n')
      expect(storage.getLive(id)!.dirty).toBe(true)
      expect(await storage.flushAll()).toEqual([])
      expect(bodyOf(fileOf(id))).toBe('second\n')
    })

    it('merges a file change that lands while a write is being retried', async () => {
      const id = await savedNote('one\ntwo\nthree\n')
      storage.setEditorBody(id, 'MINE\ntwo\nthree\n')
      const rename = fs.renameSync
      let failed = false
      vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        if (to === fileOf(id) && !failed) {
          failed = true
          editOnDisk(id, 'one\ntwo\nDISK\n')
          throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' })
        }
        rename(from, to)
      })
      expect((await storage.saveNote(id)).ok).toBe(true)
      expect(bodyOf(fileOf(id))).toBe('MINE\ntwo\nDISK\n')
    })

    it('reports a failed save, leaves the file intact and keeps the edit', async () => {
      const id = await savedNote('one\n')
      storage.setEditorBody(id, 'two\n')
      const spy = failRenamesTo(fileOf(id))
      const result = await storage.saveNote(id)
      expect(result.ok).toBe(false)
      expect(result.error).toContain('EPERM')
      expect(await storage.flushAll()).toEqual([id])
      expect(bodyOf(fileOf(id))).toBe('one\n')
      expect(storage.getLive(id)!.dirty).toBe(true)
      expect(fs.readdirSync(notesDir).some((f) => f.endsWith('.tmp'))).toBe(false)
      await expect(storage.openCollection(mktempIn(appData))).rejects.toThrow('could not be saved')

      spy.mockRestore()
      expect((await storage.saveNote(id)).ok).toBe(true)
      expect(bodyOf(fileOf(id))).toBe('two\n')
    })

    it('never replaces a file that is not valid UTF-8', async () => {
      const id = await savedNote('one\n')
      storage.setEditorBody(id, 'two\n')
      const bytes = Buffer.from([0xff, 0xfe, 0x41, 0x00])
      fs.writeFileSync(fileOf(id), bytes)
      expect((await storage.saveNote(id)).ok).toBe(false)
      expect(fs.readFileSync(fileOf(id)).equals(bytes)).toBe(true)
    })
  })

  describe('rescans', () => {
    it('does not drop or revert notes created and saved during a scan', async () => {
      const id = await savedNote('old\n')
      const scan = storage.rescan()
      const created = storage.createNote()
      storage.setEditorBody(id, 'new\n')
      await Promise.all([scan, storage.saveNote(id)])
      await storage.rescan()
      expect(storage.getLive(created.id)).toBeTruthy()
      expect(storage.getLive(id)!.editorBody).toBe('new\n')
      expect(bodyOf(fileOf(id))).toBe('new\n')
    })

    it('gives a file without an ID the same ID on every scan and restart', async () => {
      fs.writeFileSync(path.join(notesDir, 'groceries.md'), 'milk\n', 'utf8')
      await storage.rescan()
      await storage.rescan()
      expect(storage.listNotes()).toHaveLength(1)
      const { id } = storage.listNotes()[0]
      await storage.setFolder(notesDir)
      expect(storage.listNotes().map((n) => n.id)).toEqual([id])
    })

    it('keeps an edit to a note whose file was removed externally', async () => {
      const id = await savedNote('one\n')
      fs.unlinkSync(fileOf(id))
      await storage.rescan()
      expect(storage.listNotes()).toHaveLength(0)
      expect(storage.setEditorBody(id, 'still typing\n').ok).toBe(true)
      expect(storage.getLive(id)!.conflict?.kind).toBe('deleted_externally')
      expect((await storage.resolveConflict(id, 'keep_local')).ok).toBe(true)
      expect(bodyOf(fileOf(id))).toBe('still typing\n')
    })

    it('does not create a missing folder when told not to, and recovers when it appears', async () => {
      const missing = path.join(notesDir, 'drive')
      await storage.setFolder(missing, { create: false })
      expect(fs.existsSync(missing)).toBe(false)
      expect(storage.isAvailable()).toBe(false)
      fs.mkdirSync(missing)
      await storage.rescan()
      expect(storage.isAvailable()).toBe(true)
    })
  })

  describe('sync copies', () => {
    const addCopy = async (id: string, body: string) => {
      const copy = path.join(notesDir, `${id} (conflicted copy).md`)
      fs.writeFileSync(copy, noteText(id, body), 'utf8')
      await storage.rescan()
      return copy
    }

    it('keeps the note bound to its own file when a conflict copy appears', async () => {
      const id = await savedNote('original\n')
      const copy = await addCopy(id, 'copy\n')
      const live = storage.getLive(id)!
      expect(live.filePath).toBe(fileOf(id))
      expect(live.editorBody).toBe('original\n')
      expect(live.conflict?.duplicatePath).toBe(copy)

      // Editing goes on in the original and does not hide the unresolved copy
      storage.setEditorBody(id, 'edited\n')
      expect((await storage.saveNote(id)).ok).toBe(true)
      expect(live.conflict?.kind).toBe('duplicate_id')
      expect(bodyOf(copy)).toBe('copy\n')
    })

    it.each([
      ['keep_local', 'original'],
      ['keep_disk', 'copy'],
      ['keep_both', 'original']
    ] as const)('%s keeps both versions and settles the shared ID', async (resolution, kept) => {
      const id = await savedNote('original\n')
      const copy = await addCopy(id, 'copy\n')
      expect((await storage.resolveConflict(id, resolution)).ok).toBe(true)
      await storage.rescan()
      expect(fs.existsSync(copy)).toBe(false)
      expect(mdFiles()).toHaveLength(2)
      expect(bodyOf(fileOf(id))).toBe(`${kept}\n`)
      expect(storage.getLive(id)!.conflict).toBeNull()
      expect(storage.listNotes().map((n) => n.title).sort()).toEqual(['copy', 'original'])
    })

    it('ignores an unchanged identical copy after the note is edited', async () => {
      const id = await savedNote('same\n')
      fs.copyFileSync(fileOf(id), path.join(notesDir, `${id} copy.md`))
      await storage.rescan()
      storage.setEditorBody(id, 'edited\n')
      await storage.saveNote(id)
      await storage.rescan()
      expect(storage.getLive(id)!.conflict).toBeNull()
    })

    it('follows a renamed file', async () => {
      const id = await savedNote('one\n')
      const renamed = path.join(notesDir, 'renamed.md')
      fs.renameSync(fileOf(id), renamed)
      await storage.rescan()
      expect(storage.getLive(id)!.filePath).toBe(renamed)
      expect(storage.listNotes()).toHaveLength(1)
    })
  })

  describe('recovery after restart', () => {
    const restart = async () => {
      await storage.close()
      storage = new StorageService()
      await storage.setFolder(notesDir)
    }

    it('restores edits that never reached the file', async () => {
      const id = await savedNote('one\n')
      storage.setEditorBody(id, 'unsaved\n')
      await restart()
      expect(storage.getLive(id)!.editorBody).toBe('unsaved\n')
      expect(storage.getLive(id)!.dirty).toBe(true)
      expect((await storage.saveNote(id)).ok).toBe(true)
      expect(readPendingMeta(id)).toBeNull()
      await restart()
      expect(storage.getLive(id)!.dirty).toBe(false)
    })

    it('merges or reports edits when the file changed in the meantime', async () => {
      const a = await savedNote('one\ntwo\nthree\n')
      const b = await savedNote('same\n')
      storage.setEditorBody(a, 'MINE\ntwo\nthree\n')
      storage.setEditorBody(b, 'mine\n')
      await storage.close()
      editOnDisk(a, 'one\ntwo\nDISK\n')
      editOnDisk(b, 'disk\n')
      await restart()
      expect(storage.getLive(a)!.editorBody).toBe('MINE\ntwo\nDISK\n')
      expect(storage.getLive(b)!.conflict?.kind).toBe('body')
      expect(bodyOf(fileOf(b))).toBe('disk\n')
    })

    it('does not bring back an edit the user undid', async () => {
      const id = await savedNote('one\n')
      storage.setEditorBody(id, 'two\n')
      storage.setEditorBody(id, 'one\n')
      await restart()
      expect(storage.getLive(id)!.dirty).toBe(false)
      expect(storage.getLive(id)!.editorBody).toBe('one\n')
    })

    it('does not apply edits that belong to another folder', async () => {
      const id = await savedNote('one\n')
      storage.setEditorBody(id, 'unsaved\n')
      await storage.close()
      const other = mktempIn(appData)
      fs.copyFileSync(fileOf(id), path.join(other, `${id}.md`))
      await storage.setFolder(other)
      expect(storage.getLive(id)!.editorBody).toBe('one\n')
      expect(readPendingMeta(id)).not.toBeNull()
    })

    it('keeps conflict snapshots when many pending ones are written', async () => {
      const file = writeRecoverySnapshot('note', 'disk', 'disk version')
      const now = vi.spyOn(Date, 'now')
      for (let i = 0; i < 30; i++) {
        now.mockReturnValue(1_000_000 + i)
        writeRecoverySnapshot('note', 'pending', `edit ${i}`)
      }
      expect(fs.readFileSync(file, 'utf8')).toBe('disk version')
    })
  })

  describe('trash and IDs', () => {
    it('trashes both versions when deleting a note in conflict', async () => {
      const id = await savedNote('base\n')
      storage.setEditorBody(id, 'mine\n')
      editOnDisk(id, 'disk\n')
      await storage.rescan()
      expect((await storage.deleteNote(id)).ok).toBe(true)
      expect(storage.listTrash().map((t) => t.title).sort()).toEqual(['disk', 'mine'])
    })

    it('keeps an older trashed version with the same ID', async () => {
      const id = await savedNote('new\n')
      fs.writeFileSync(path.join(notesDir, '.tack-trash', `${id}.md`), noteText(id, 'old\n'), 'utf8')
      await storage.deleteNote(id)
      const trash = storage.listTrash()
      expect(trash.map((t) => t.title).sort()).toEqual(['new', 'old'])
      for (const t of trash) expect((await storage.restoreFromTrash(t.id)).ok).toBe(true)
      expect(storage.listNotes()).toHaveLength(2)
    })

    it('keeps the note when its file cannot be removed', async () => {
      const id = await savedNote('one\n')
      const unlink = fs.unlinkSync
      vi.spyOn(fs, 'unlinkSync').mockImplementation((p) => {
        if (p === fileOf(id)) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' })
        unlink(p)
      })
      expect((await storage.deleteNote(id)).ok).toBe(false)
      expect(storage.getLive(id)).toBeTruthy()
      expect(storage.listTrash()).toHaveLength(0)
    })

    it('ignores trash requests whose ID is not a plain file name', async () => {
      const outside = path.join(notesDir, 'keep.md')
      fs.writeFileSync(outside, 'keep\n', 'utf8')
      await storage.permanentlyDelete('../keep')
      expect((await storage.restoreFromTrash('../keep')).ok).toBe(false)
      expect(fs.existsSync(outside)).toBe(true)
    })

    it('leaves nothing behind when migration is refused', async () => {
      const id = await savedNote('one\n')
      await savedNote('two\n')
      const dest = mktempIn(appData)
      fs.writeFileSync(path.join(dest, `${id}.md`), 'other\n', 'utf8')
      await expect(storage.migrateCollection(dest)).rejects.toThrow('already contains')
      expect(fs.readdirSync(dest)).toEqual([`${id}.md`])
      expect(storage.getFolder()).toBe(notesDir)
    })
  })
})

function mktempIn(root: string): string {
  return fs.mkdtempSync(path.join(root, 'folder-'))
}

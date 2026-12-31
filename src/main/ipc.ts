import { app, BrowserWindow, dialog, ipcMain, nativeTheme, shell } from 'electron'
import {
  getDefaultStorageFolder,
  loadSettings,
  patchSettings,
  resolveTheme,
  sanitizeSettingsPatch
} from './app-paths'
import path from 'path'
import { storage, type SaveResult } from './storage'
import { isTrustedPage, listDisplays, windows } from './windows'
import { applyTrayVisibility } from './tray'
import { quitApp } from './lifecycle'
import { IPC_CHANNELS, type SaveStatus } from '@shared/ipc'
import {
  deriveTitle,
  isNoteColor,
  isNoteFontSize,
  type NoteColor,
  type ThemePreference
} from '@shared/note-model'
import type { BodyEditContext, NoteEditorPayload } from '@shared/ipc'

const autosaveTimers = new Map<string, NodeJS.Timeout>()
/** Wait after typing stops before writing to disk (avoids Nextcloud lock churn). */
const AUTOSAVE_MS = 2000
/** After a failed save, keep trying with growing pauses. */
const RETRY_MIN_MS = 10_000
const RETRY_MAX_MS = 60_000
/** Notes whose last save failed: message to show and pause before the next attempt. */
const saveFailures = new Map<string, { error: string; retryMs: number }>()

/** Register a handler that only answers the app's own pages. */
function handle(channel: string, listener: Parameters<typeof ipcMain.handle>[1]): void {
  ipcMain.handle(channel, (event, ...args) => {
    if (!event.senderFrame || !isTrustedPage(event.senderFrame.url)) {
      throw new Error('Request rejected')
    }
    return listener(event, ...args)
  })
}

function editorPayload(noteId: string): NoteEditorPayload | null {
  const live = storage.getLive(noteId)
  if (!live) return null
  const failure = live.dirty ? saveFailures.get(noteId) : undefined
  let status: SaveStatus = 'saved'
  if (live.conflict) status = 'conflict'
  else if (failure) status = 'error'
  else if (live.dirty) status = 'unsaved'
  return {
    id: live.id,
    color: live.editorFrontMatter.color,
    bodyMarkdown: live.editorBody,
    title: deriveTitle(live.editorBody),
    updatedAt: String(live.editorFrontMatter.updated_at),
    unsupportedMarkup: live.unsupportedMarkup,
    unsupportedReason: live.unsupportedReason,
    alwaysOnTop: windows.isAlwaysOnTop(noteId),
    saveStatus: status,
    saveError: failure?.error,
    conflict: live.conflict,
    revision: live.revision
  }
}

function broadcastNotes(): void {
  windows.broadcast(IPC_CHANNELS.events.notesChanged, storage.listNotes())
}

function emitSaveStatus(noteId: string, status: SaveStatus, error?: string): void {
  windows.broadcast(IPC_CHANNELS.events.saveStatus, { noteId, status, error })
  const payload = editorPayload(noteId)
  if (payload) {
    windows.setNoteWindowTitle(noteId, payload.title)
    windows.sendToNote(noteId, IPC_CHANNELS.events.noteUpdated, { ...payload, saveStatus: status })
  }
}

function cancelAutosave(noteId: string): void {
  const timer = autosaveTimers.get(noteId)
  if (timer) clearTimeout(timer)
  autosaveTimers.delete(noteId)
}

function scheduleAutosave(noteId: string, delay = AUTOSAVE_MS): void {
  cancelAutosave(noteId)
  autosaveTimers.set(
    noteId,
    setTimeout(() => {
      autosaveTimers.delete(noteId)
      void saveAndReport(noteId)
    }, delay)
  )
}

/** Save, tell the windows what really happened, and retry later if edits are still unsaved. */
async function saveAndReport(noteId: string): Promise<{ status: SaveStatus; error?: string }> {
  if (!storage.getLive(noteId)) {
    // Deleted here or removed externally with nothing left to save
    saveFailures.delete(noteId)
    return { status: 'saved' }
  }
  emitSaveStatus(noteId, 'saving')
  let result: SaveResult
  try {
    result = await storage.saveNote(noteId)
  } catch (err) {
    result = { ok: false, error: err instanceof Error ? err.message : String(err) }
  }

  let status: SaveStatus = 'saved'
  let error: string | undefined
  if (result.ok || result.conflict) {
    saveFailures.delete(noteId)
    if (result.conflict) {
      status = 'conflict'
    } else if (storage.getLive(noteId)?.dirty) {
      // Typed while the file was being written
      status = 'unsaved'
      if (!autosaveTimers.has(noteId)) scheduleAutosave(noteId)
    }
  } else {
    status = 'error'
    error = result.error ?? 'The note could not be saved.'
    const previous = saveFailures.get(noteId)?.retryMs
    const retryMs = previous ? Math.min(previous * 2, RETRY_MAX_MS) : RETRY_MIN_MS
    saveFailures.set(noteId, { error, retryMs })
    if (!autosaveTimers.has(noteId)) scheduleAutosave(noteId, retryMs)
  }
  emitSaveStatus(noteId, status, error)
  if (status === 'saved') broadcastNotes()
  return { status, error }
}

function requireFolder(folder: unknown): string {
  if (typeof folder !== 'string' || !folder.trim() || !path.isAbsolute(folder)) {
    throw new Error('Invalid folder')
  }
  return folder
}

export function registerIpc(): void {
  const ch = IPC_CHANNELS.invoke

  handle(ch.getSettings, () => loadSettings())
  handle(ch.getAppVersion, () => app.getVersion())
  handle(ch.updateSettings, (_e, patch: Partial<ReturnType<typeof loadSettings>>) => {
    const prev = loadSettings()
    const next = patchSettings(sanitizeSettingsPatch(patch))
    if (
      typeof patch?.rememberWindowLayout === 'boolean' &&
      patch.rememberWindowLayout === false &&
      prev.rememberWindowLayout !== false
    ) {
      windows.clearStoredBounds()
    }
    if (typeof patch?.hideTaskbarIcon === 'boolean') {
      windows.applyTaskbarVisibility()
    }
    if (typeof patch?.hideTrayIcon === 'boolean') {
      applyTrayVisibility()
    }
    if (isNoteFontSize(next.noteFontSize) && next.noteFontSize !== prev.noteFontSize) {
      windows.broadcast(IPC_CHANNELS.events.noteFontSizeChanged, next.noteFontSize)
    }
    windows.broadcast(IPC_CHANNELS.events.settingsChanged, next)
    return next
  })
  handle(ch.getDefaultStorageFolder, () => getDefaultStorageFolder())
  handle(ch.pickStorageFolder, async () => {
    const win = BrowserWindow.getFocusedWindow()
    const result = await dialog.showOpenDialog(win ?? undefined!, {
      title: 'Choose notes folder',
      properties: ['openDirectory', 'createDirectory']
    })
    if (result.canceled || !result.filePaths[0]) return null
    return result.filePaths[0]
  })

  handle(ch.completeSetup, async (_e, storageFolder: string) => {
    await storage.setFolder(requireFolder(storageFolder))
    patchSettings({ storageFolder, setupComplete: true })
    windows.closeSetup()
    windows.showCentral()
    broadcastNotes()
  })

  handle(ch.changeStorageFolder, async (_e, folder: string, mode: 'open' | 'migrate') => {
    if (mode !== 'open' && mode !== 'migrate') {
      return { ok: false, error: 'Invalid arguments' }
    }
    try {
      requireFolder(folder)
      if (mode === 'migrate') {
        await storage.migrateCollection(folder)
      } else {
        await storage.openCollection(folder)
      }
      patchSettings({ storageFolder: folder })
      // Close all note windows — different collection
      for (const id of [...windows.notes.keys()]) {
        windows.closeNoteWindow(id)
      }
      broadcastNotes()
      return { ok: true }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  })

  handle(ch.openStorageFolder, async () => {
    const folder = storage.getFolder() ?? loadSettings().storageFolder
    if (!folder) {
      return { ok: false, error: 'Notes folder is not set' }
    }
    const err = await shell.openPath(folder)
    if (err) return { ok: false, error: err }
    return { ok: true }
  })

  handle(ch.setTheme, (_e, theme: ThemePreference) => {
    if (theme !== 'system' && theme !== 'light' && theme !== 'dark') return
    patchSettings({ theme })
    nativeTheme.themeSource = theme === 'system' ? 'system' : theme
    windows.broadcast(IPC_CHANNELS.events.themeChanged, resolveTheme(theme))
  })

  handle(ch.getThemeResolved, () => resolveTheme(loadSettings().theme))

  handle(ch.setLaunchAtLogin, (_e, enabled: boolean) => {
    if (typeof enabled !== 'boolean') return
    patchSettings({ launchAtLogin: enabled })
    app.setLoginItemSettings({ openAtLogin: enabled, path: process.execPath })
  })

  handle(ch.listNotes, () => storage.listNotes())
  handle(ch.searchNotes, (_e, query: string) =>
    storage.searchNotes(typeof query === 'string' ? query : '')
  )

  handle(ch.createNote, async (_e, color?: NoteColor) => {
    const c = isNoteColor(color) ? color : undefined
    const note = storage.createNote(c)
    broadcastNotes()
    windows.openNote(note.id)
    return note
  })

  handle(ch.openNote, (_e, noteId: string) => {
    if (typeof noteId !== 'string') return
    if (!storage.getLive(noteId)) return
    windows.openNote(noteId)
  })

  handle(ch.deleteNote, async (_e, noteId: string) => {
    if (typeof noteId !== 'string') return { ok: false, error: 'Invalid id' }
    const result = await storage.deleteNote(noteId)
    if (result.ok) {
      cancelAutosave(noteId)
      saveFailures.delete(noteId)
      windows.closeNoteWindow(noteId)
    }
    broadcastNotes()
    return result
  })

  handle(ch.getNote, (_e, noteId: string) => {
    if (typeof noteId !== 'string') return null
    return editorPayload(noteId)
  })

  handle(ch.updateNoteBody, (_e, noteId: string, bodyMarkdown: string, context: BodyEditContext) => {
    if (
      typeof noteId !== 'string' ||
      typeof bodyMarkdown !== 'string' ||
      !Number.isInteger(context?.baseRevision) ||
      (context.mode !== 'rich' && context.mode !== 'source')
    ) {
      return { status: 'error' as const, error: 'Invalid arguments' }
    }
    const accepted = storage.setEditorBody(noteId, bodyMarkdown, {
      baseRevision: context.baseRevision,
      mode: context.mode
    })
    if (!accepted.ok) return { status: 'error' as const, error: accepted.error }
    scheduleAutosave(noteId)
    const live = storage.getLive(noteId)
    windows.setNoteWindowTitle(noteId, deriveTitle(live?.editorBody ?? bodyMarkdown))
    return {
      status: (live?.conflict ? 'conflict' : 'unsaved') as SaveStatus,
      conflict: live?.conflict ?? undefined
    }
  })

  handle(ch.setNoteColor, async (_e, noteId: string, color: NoteColor) => {
    if (typeof noteId !== 'string' || !isNoteColor(color)) return
    storage.setColor(noteId, color)
    scheduleAutosave(noteId)
    const payload = editorPayload(noteId)
    if (payload) windows.sendToNote(noteId, IPC_CHANNELS.events.noteUpdated, payload)
    broadcastNotes()
  })

  handle(ch.setAlwaysOnTop, (_e, noteId: string, value: boolean) => {
    if (typeof noteId !== 'string' || typeof value !== 'boolean') return
    windows.setAlwaysOnTop(noteId, value)
  })

  handle(ch.closeNoteWindow, (_e, noteId: string) => {
    if (typeof noteId !== 'string') return
    // The window's close handler saves first and asks before closing with unsaved edits
    windows.requestCloseNote(noteId)
  })

  handle(ch.minimizeNoteWindow, (_e, noteId: string) => {
    if (typeof noteId !== 'string') return
    windows.minimizeNoteWindow(noteId)
  })

  handle(ch.flushNote, async (_e, noteId: string) => {
    if (typeof noteId !== 'string') return { status: 'error' as const, error: 'Invalid id' }
    return saveAndReport(noteId)
  })

  handle(ch.retrySave, async (_e, noteId: string) => {
    if (typeof noteId !== 'string') return { status: 'error' as const, error: 'Invalid id' }
    return saveAndReport(noteId)
  })

  handle(ch.resolveConflict, async (_e, noteId: string, resolution: 'keep_local' | 'keep_disk' | 'keep_both') => {
    if (typeof noteId !== 'string' || !['keep_local', 'keep_disk', 'keep_both'].includes(resolution)) {
      return { ok: false, error: 'Invalid arguments' }
    }
    const result = await storage.resolveConflict(noteId, resolution)
    const payload = editorPayload(noteId)
    if (payload) {
      windows.sendToNote(noteId, IPC_CHANNELS.events.noteUpdated, payload)
      if (payload.saveStatus === 'unsaved') scheduleAutosave(noteId)
    } else {
      // The external deletion was accepted
      cancelAutosave(noteId)
      windows.closeNoteWindow(noteId)
    }
    broadcastNotes()
    return result
  })

  handle(ch.listTrash, () => storage.listTrash())
  handle(ch.restoreFromTrash, async (_e, noteId: string) => {
    if (typeof noteId !== 'string') return { ok: false, error: 'Invalid id' }
    const result = await storage.restoreFromTrash(noteId)
    broadcastNotes()
    return result
  })
  handle(ch.permanentlyDelete, async (_e, noteId: string) => {
    if (typeof noteId !== 'string') return
    await storage.permanentlyDelete(noteId)
  })
  handle(ch.emptyTrash, async () => {
    await storage.emptyTrash()
  })

  handle(ch.showCentral, () => windows.showCentral())
  handle(ch.hideCentral, () => windows.hideCentral())
  handle(ch.openSettings, () => windows.openSettings())
  handle(ch.resizeSettingsWindow, (_e, contentHeight: number) => {
    if (typeof contentHeight !== 'number' || !Number.isFinite(contentHeight)) return
    windows.resizeSettingsToContent(contentHeight)
  })
  handle(ch.listDisplays, () => listDisplays())
  handle(ch.hideNotesOnDisplay, (_e, displayId: number) => {
    if (typeof displayId !== 'number' || !Number.isFinite(displayId)) return
    windows.hideNotesOnDisplay(displayId)
  })
  handle(ch.showNotesOnDisplay, (_e, displayId: number) => {
    if (typeof displayId !== 'number' || !Number.isFinite(displayId)) return
    windows.showNotesOnDisplay(displayId)
  })
  handle(ch.quitApp, async () => {
    await quitApp()
  })

  storage.onEvent((e) => {
    if (e.type === 'notes-changed') broadcastNotes()
    if (e.type === 'note-external') {
      const payload = editorPayload(e.noteId)
      if (payload) {
        windows.setNoteWindowTitle(e.noteId, payload.title)
        windows.sendToNote(e.noteId, IPC_CHANNELS.events.noteUpdated, payload)
        // Merged or recovered edits still have to reach the file
        if (payload.saveStatus === 'unsaved' && !autosaveTimers.has(e.noteId)) scheduleAutosave(e.noteId)
      }
      broadcastNotes()
    }
    if (e.type === 'storage-restored') {
      for (const noteId of storage.dirtyNoteIds()) scheduleAutosave(noteId)
    }
    if (e.type === 'conflict') {
      const payload = editorPayload(e.conflict.noteId)
      if (payload) {
        windows.setNoteWindowTitle(e.conflict.noteId, payload.title)
        windows.sendToNote(e.conflict.noteId, IPC_CHANNELS.events.noteUpdated, payload)
      }
    }
  })
}

export function refreshNoteWindow(noteId: string): void {
  const payload = editorPayload(noteId)
  if (payload) windows.sendToNote(noteId, IPC_CHANNELS.events.noteUpdated, payload)
}

export { editorPayload, broadcastNotes }

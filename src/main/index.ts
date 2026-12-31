import { app, nativeTheme, screen } from 'electron'
import { createTray, destroyTray } from './tray'
import { displayIdAtCursor, hasMultipleDisplays, windows } from './windows'
import { storage } from './storage'
import { registerIpc, broadcastNotes, refreshNoteWindow } from './ipc'
import { quitApp } from './lifecycle'
import {
  loadSettings,
  patchSettings,
  resolveTheme,
  loadSession
} from './app-paths'

/** Windows taskbar grouping / Jump List identity — must not say "Electron". */
if (process.platform === 'win32') {
  app.setAppUserModelId('app.tack.notes')
}

function jumpListTask(
  args: string,
  title: string,
  description: string
): Electron.Task {
  return {
    program: process.execPath,
    arguments: args,
    iconPath: process.execPath,
    iconIndex: 0,
    title,
    description
  }
}

function setupJumpList(): void {
  if (process.platform !== 'win32') return
  try {
    const tasks: Electron.Task[] = [
      jumpListTask('--new-note', 'New note', 'Create a new sticky note')
    ]
    if (hasMultipleDisplays()) {
      tasks.push(
        jumpListTask(
          '--hide-notes-on-this-screen',
          'Hide notes on this screen',
          'Hide sticky notes on the display where this taskbar is'
        ),
        jumpListTask(
          '--show-notes-on-this-screen',
          'Show notes on this screen',
          'Show sticky notes on the display where this taskbar is'
        ),
        jumpListTask(
          '--send-notes-on-this-screen-back',
          'Send notes on this screen back',
          'Send open sticky notes on this display behind other windows'
        )
      )
    } else {
      tasks.push(
        jumpListTask(
          '--send-notes-on-this-screen-back',
          'Send notes back',
          'Send open sticky notes behind other windows'
        )
      )
    }
    tasks.push(
      jumpListTask('--hide-all-notes', 'Hide all notes', 'Hide all open note windows'),
      jumpListTask('--show-all-notes', 'Show all notes', 'Show all note windows')
    )
    app.setUserTasks(tasks)
  } catch {
    /* Jump lists unavailable */
  }
}

function watchJumpListDisplays(): void {
  if (process.platform !== 'win32') return
  const rebuild = () => setupJumpList()
  screen.on('display-added', rebuild)
  screen.on('display-removed', rebuild)
  screen.on('display-metrics-changed', rebuild)
}

function hideNotesOnCursorDisplay(): void {
  if (!ensureReadyForNotes()) return
  windows.hideNotesOnDisplay(displayIdAtCursor())
}

function showNotesOnCursorDisplay(): void {
  if (!ensureReadyForNotes()) return
  windows.showNotesOnDisplay(displayIdAtCursor())
}

function sendNotesOnCursorDisplayBack(): void {
  if (!ensureReadyForNotes()) return
  void windows.sendNotesOnDisplayToBack(displayIdAtCursor()).then((unpinned) => {
    for (const noteId of unpinned) refreshNoteWindow(noteId)
  })
}

function ensureReadyForNotes(): boolean {
  if (!loadSettings().setupComplete) {
    windows.createSetup()
    return false
  }
  return true
}

function createNewNoteFromShell(): void {
  if (!ensureReadyForNotes()) return
  try {
    const note = storage.createNote()
    broadcastNotes()
    windows.openNote(note.id)
  } catch {
    windows.showCentral()
  }
}

function handleCliArgs(argv: string[]): boolean {
  if (argv.includes('--hide-notes-on-this-screen')) {
    hideNotesOnCursorDisplay()
    return true
  }
  if (argv.includes('--show-notes-on-this-screen')) {
    showNotesOnCursorDisplay()
    return true
  }
  if (argv.includes('--send-notes-on-this-screen-back')) {
    sendNotesOnCursorDisplayBack()
    return true
  }
  if (argv.includes('--hide-all-notes')) {
    if (ensureReadyForNotes()) windows.hideAllNotes()
    return true
  }
  if (argv.includes('--show-all-notes')) {
    if (ensureReadyForNotes()) windows.showAllNotes()
    return true
  }
  if (argv.includes('--new-note')) {
    createNewNoteFromShell()
    return true
  }
  return false
}

async function bootstrap(): Promise<void> {
  registerIpc()
  setupJumpList()
  watchJumpListDisplays()

  const settings = loadSettings()
  nativeTheme.themeSource = settings.theme === 'system' ? 'system' : settings.theme

  nativeTheme.on('updated', () => {
    windows.broadcast('tack:themeChanged', resolveTheme(loadSettings().theme))
  })

  createTray({
    newNote: () => createNewNoteFromShell(),
    showAll: () => {
      if (!ensureReadyForNotes()) return
      windows.showCentral()
    },
    hideAllNotes: () => {
      if (!ensureReadyForNotes()) return
      windows.hideAllNotes()
    },
    showAllNotes: () => {
      if (!ensureReadyForNotes()) return
      windows.showAllNotes()
    },
    hideNotesOnDisplay: (displayId) => {
      if (!ensureReadyForNotes()) return
      windows.hideNotesOnDisplay(displayId)
    },
    showNotesOnDisplay: (displayId) => {
      if (!ensureReadyForNotes()) return
      windows.showNotesOnDisplay(displayId)
    },
    settings: () => {
      if (!ensureReadyForNotes()) return
      windows.openSettings()
    },
    quit: () => {
      void quitApp()
    }
  })

  app.setLoginItemSettings({
    openAtLogin: settings.launchAtLogin,
    path: process.execPath,
    args: []
  })

  if (!settings.setupComplete || !settings.storageFolder) {
    if (!settings.storageFolder) {
      patchSettings({ storageFolder: null })
    }
    windows.createSetup()
    handleCliArgs(process.argv)
    return
  }

  try {
    // Do not create a missing folder: the drive or sync client may just not be ready yet
    await storage.setFolder(settings.storageFolder, { create: false })
  } catch {
    windows.showCentral()
    return
  }

  const session = loadSession()
  const knownIds = new Set(storage.listNotes().map((n) => n.id))
  const remember = settings.rememberWindowLayout !== false
  for (const n of session.openNotes) {
    if (knownIds.has(n.noteId)) {
      windows.openNote(n.noteId, {
        bounds: remember ? n.bounds : undefined,
        alwaysOnTop: n.alwaysOnTop
      })
    }
  }

  if (process.argv.includes('--hide-notes-on-this-screen')) {
    hideNotesOnCursorDisplay()
  } else if (process.argv.includes('--show-notes-on-this-screen')) {
    showNotesOnCursorDisplay()
  } else if (process.argv.includes('--send-notes-on-this-screen-back')) {
    sendNotesOnCursorDisplayBack()
  } else if (process.argv.includes('--hide-all-notes')) {
    windows.hideAllNotes()
  } else if (process.argv.includes('--show-all-notes')) {
    windows.showAllNotes()
  } else if (process.argv.includes('--new-note')) {
    createNewNoteFromShell()
  } else {
    windows.showCentral()
  }

  broadcastNotes()
}

const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', (_event, argv) => {
    if (!handleCliArgs(argv)) {
      if (!loadSettings().setupComplete) windows.createSetup()
      else windows.showCentral()
    }
  })

  app.whenReady().then(() => {
    void bootstrap()
  })
}

app.on('window-all-closed', () => {
  // Stay alive in the tray on Windows
})

app.on('before-quit', () => {
  windows.setQuitting(true)
})

app.on('activate', () => {
  if (!loadSettings().setupComplete) windows.createSetup()
  else windows.showCentral()
})

app.on('will-quit', () => {
  destroyTray()
})

import { Menu, Tray, screen, type MenuItemConstructorOptions } from 'electron'
import { loadTrayIcon } from './app-icon'
import { loadSettings } from './app-paths'
import { hasMultipleDisplays } from './windows'

export type TrayHandlers = {
  newNote: () => void
  showAll: () => void
  hideAllNotes: () => void
  showAllNotes: () => void
  hideNotesOnThisScreen: () => void
  showNotesOnThisScreen: () => void
  settings: () => void
  quit: () => void
}

let tray: Tray | null = null
let handlers: TrayHandlers | null = null
let watchingDisplays = false

export function createTray(next: TrayHandlers): Tray | null {
  handlers = next
  watchDisplayChanges()
  return applyTrayVisibility()
}

function watchDisplayChanges(): void {
  if (watchingDisplays) return
  watchingDisplays = true
  const rebuild = () => rebuildTrayMenu()
  screen.on('display-added', rebuild)
  screen.on('display-removed', rebuild)
  screen.on('display-metrics-changed', rebuild)
}

export function applyTrayVisibility(): Tray | null {
  const hide = loadSettings().hideTrayIcon === true
  if (hide) {
    destroyTray()
    return null
  }
  if (tray) return tray
  if (!handlers) return null

  tray = new Tray(loadTrayIcon())
  tray.setToolTip('Tack Notes')
  rebuildTrayMenu(handlers)
  tray.on('right-click', () => rebuildTrayMenu())
  tray.on('double-click', () => handlers?.showAll())
  return tray
}

function buildTrayTemplate(h: TrayHandlers): MenuItemConstructorOptions[] {
  const items: Electron.MenuItemConstructorOptions[] = [
    { label: 'New note', click: () => h.newNote() },
    { label: 'All notes', click: () => h.showAll() },
    { type: 'separator' }
  ]

  if (hasMultipleDisplays()) {
    items.push(
      { label: 'Hide notes on this screen', click: () => h.hideNotesOnThisScreen() },
      { label: 'Show notes on this screen', click: () => h.showNotesOnThisScreen() },
      { type: 'separator' }
    )
  }

  items.push(
    { label: 'Hide all notes', click: () => h.hideAllNotes() },
    { label: 'Show all notes', click: () => h.showAllNotes() },
    { type: 'separator' },
    { label: 'Settings', click: () => h.settings() },
    { label: 'Quit', click: () => h.quit() }
  )
  return items
}

export function rebuildTrayMenu(next?: TrayHandlers): void {
  if (next) handlers = next
  if (!tray || !handlers) return
  const contextMenu = Menu.buildFromTemplate(buildTrayTemplate(handlers))
  tray.setContextMenu(contextMenu)
}

export function destroyTray(): void {
  tray?.destroy()
  tray = null
}

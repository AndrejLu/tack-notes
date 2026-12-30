import { app, dialog } from 'electron'
import { destroyTray } from './tray'
import { windows } from './windows'
import { storage } from './storage'

let quitting = false

export function isAppQuitting(): boolean {
  return quitting
}

export async function quitApp(): Promise<void> {
  if (quitting) return
  quitting = true
  let unsaved = 0
  try {
    unsaved = (await storage.flushAll()).length
  } catch {
    unsaved = storage.dirtyNoteIds().length
  }
  if (unsaved > 0) {
    const { response } = await dialog.showMessageBox({
      type: 'warning',
      title: 'Tack Notes',
      message: `${unsaved} note${unsaved === 1 ? ' has' : 's have'} edits that could not be saved.`,
      detail:
        'A recovery copy is kept on this PC. It is offered again the next time Tack Notes opens this folder.',
      buttons: ['Cancel', 'Quit anyway'],
      defaultId: 0,
      cancelId: 0,
      noLink: true
    })
    if (response === 0) {
      quitting = false
      return
    }
  }
  windows.setQuitting(true)
  windows.persistSession()
  destroyTray()
  await storage.close()
  app.quit()
}

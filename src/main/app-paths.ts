import fs from 'fs'
import path from 'path'
import { createHash } from 'crypto'

const SETTINGS_FILE = 'settings.json'
const SESSION_FILE = 'session.json'
const RECOVERY_DIR = 'recovery'
const CACHE_DIR = 'cache'

let appDataOverride: string | null = process.env.TACK_APPDATA ?? null

export function setAppDataRootForTests(dir: string | null): void {
  appDataOverride = dir
}

function electronAppPath(name: 'userData' | 'documents'): string {
  // Lazy require so unit tests can run without a full Electron runtime
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { app } = require('electron') as typeof import('electron')
  return app.getPath(name)
}

export function getAppDataRoot(): string {
  if (appDataOverride) return appDataOverride
  return path.join(electronAppPath('userData'))
}

export function getRecoveryDir(): string {
  return path.join(getAppDataRoot(), RECOVERY_DIR)
}

export function getCacheDir(): string {
  return path.join(getAppDataRoot(), CACHE_DIR)
}

export function getDefaultStorageFolder(): string {
  if (appDataOverride) {
    return path.join(appDataOverride, 'Documents', 'Tack Notes')
  }
  return path.join(electronAppPath('documents'), 'Tack Notes')
}

import type { AppSettings, NoteWindowState, SessionState, ThemePreference } from '@shared/note-model'
import { DEFAULT_NOTE_FONT_SIZE, isNoteFontSize, isSafeNoteId } from '@shared/note-model'

const defaultSettings = (): AppSettings => ({
  storageFolder: null,
  theme: 'system',
  noteFontSize: DEFAULT_NOTE_FONT_SIZE,
  showNoteTitleInTitlebar: true,
  scrollNoteToBottomOnOpen: true,
  launchAtLogin: false,
  rememberWindowLayout: true,
  hideTaskbarIcon: false,
  hideTrayIcon: false,
  setupComplete: false
})

function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true })
}

function readJson<T>(filePath: string, fallback: T): T {
  try {
    if (!fs.existsSync(filePath)) return fallback
    const raw = fs.readFileSync(filePath, 'utf8')
    return { ...fallback, ...JSON.parse(raw) } as T
  } catch {
    return fallback
  }
}

function writeJson(filePath: string, data: unknown): void {
  ensureDir(path.dirname(filePath))
  const tmp = `${filePath}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8')
  fs.renameSync(tmp, filePath)
}

export function loadSettings(): AppSettings {
  ensureDir(getAppDataRoot())
  const loaded = readJson(path.join(getAppDataRoot(), SETTINGS_FILE), defaultSettings())
  if (!isNoteFontSize(loaded.noteFontSize)) {
    loaded.noteFontSize = DEFAULT_NOTE_FONT_SIZE
  }
  return loaded
}

export function saveSettings(settings: AppSettings): void {
  writeJson(path.join(getAppDataRoot(), SETTINGS_FILE), settings)
}

export function patchSettings(patch: Partial<AppSettings>): AppSettings {
  const next = { ...loadSettings(), ...patch }
  saveSettings(next)
  return next
}

const BOOLEAN_SETTINGS = [
  'showNoteTitleInTitlebar',
  'scrollNoteToBottomOnOpen',
  'rememberWindowLayout',
  'hideTaskbarIcon',
  'hideTrayIcon'
] as const

/** Keep only preferences a window may change; folder, setup and login have their own calls. */
export function sanitizeSettingsPatch(patch: unknown): Partial<AppSettings> {
  const out: Partial<AppSettings> = {}
  if (!patch || typeof patch !== 'object') return out
  const input = patch as Record<string, unknown>
  for (const key of BOOLEAN_SETTINGS) {
    const value = input[key]
    if (typeof value === 'boolean') out[key] = value
  }
  if (isNoteFontSize(input.noteFontSize)) out.noteFontSize = input.noteFontSize
  return out
}

function validBounds(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false
  const b = value as Record<string, unknown>
  return ['x', 'y', 'width', 'height'].every((k) => Number.isFinite(b[k]))
}

function validLayouts(value: unknown): NoteWindowState[] {
  if (!Array.isArray(value)) return []
  return value.filter((n) => n && isSafeNoteId(n.noteId) && validBounds(n.bounds))
}

export function loadSession(): SessionState {
  const loaded = readJson<SessionState>(path.join(getAppDataRoot(), SESSION_FILE), {
    central: null,
    openNotes: [],
    noteLayouts: []
  })
  return {
    central: loaded.central && validBounds(loaded.central.bounds) ? loaded.central : null,
    openNotes: validLayouts(loaded.openNotes),
    noteLayouts: validLayouts(loaded.noteLayouts)
  }
}

export function saveSession(session: SessionState): void {
  writeJson(path.join(getAppDataRoot(), SESSION_FILE), session)
}

export function resolveTheme(pref: ThemePreference): 'light' | 'dark' {
  if (pref === 'light' || pref === 'dark') return pref
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { nativeTheme } = require('electron') as typeof import('electron')
    return nativeTheme.shouldUseDarkColors ? 'dark' : 'light'
  } catch {
    return 'light'
  }
}

type RecoveryKind = 'base' | 'local' | 'disk' | 'pending'

const PENDING_META = 'pending-meta.json'
/** Snapshots kept per kind, so frequent pending snapshots never evict conflict copies. */
const RECOVERY_KEEP: Record<RecoveryKind, number> = { base: 4, local: 12, disk: 12, pending: 3 }

function recoveryNoteDir(noteId: string): string {
  const name = isSafeNoteId(noteId)
    ? noteId
    : `id-${createHash('sha256').update(noteId, 'utf8').digest('hex')}`
  return path.join(getRecoveryDir(), name)
}

function newestFirst(dir: string, kind: RecoveryKind): string[] {
  return fs
    .readdirSync(dir)
    .filter((f) => f.startsWith(`${kind}-`) && f.endsWith('.md'))
    .map((f) => ({ f, t: fs.statSync(path.join(dir, f)).mtimeMs }))
    .sort((a, b) => b.t - a.t || b.f.localeCompare(a.f))
    .map((e) => e.f)
}

export function writeRecoverySnapshot(noteId: string, kind: RecoveryKind, content: string): string {
  const dir = recoveryNoteDir(noteId)
  ensureDir(dir)
  const file = path.join(dir, `${kind}-${Date.now()}.md`)
  const tmp = `${file}.tmp`
  fs.writeFileSync(tmp, content, 'utf8')
  fs.renameSync(tmp, file)
  for (const extra of newestFirst(dir, kind).slice(RECOVERY_KEEP[kind])) {
    try {
      fs.unlinkSync(path.join(dir, extra))
    } catch {
      /* ignore */
    }
  }
  return file
}

/** What a pending edit was based on; needed to merge it safely after a restart. */
export interface PendingMeta {
  folder: string
  baseRaw: string
}

export function writePendingMeta(noteId: string, meta: PendingMeta): void {
  writeJson(path.join(recoveryNoteDir(noteId), PENDING_META), meta)
}

export function readPendingMeta(noteId: string): PendingMeta | null {
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(recoveryNoteDir(noteId), PENDING_META), 'utf8'))
    return typeof meta?.folder === 'string' && typeof meta?.baseRaw === 'string' ? meta : null
  } catch {
    return null
  }
}

export function listPendingRecovery(): Array<{ noteId: string; file: string; mtimeMs: number }> {
  const root = getRecoveryDir()
  if (!fs.existsSync(root)) return []
  const out: Array<{ noteId: string; file: string; mtimeMs: number }> = []
  for (const noteId of fs.readdirSync(root)) {
    try {
      const dir = path.join(root, noteId)
      const [latest] = newestFirst(dir, 'pending')
      if (!latest) continue
      const file = path.join(dir, latest)
      out.push({ noteId, file, mtimeMs: fs.statSync(file).mtimeMs })
    } catch {
      /* unreadable entry — leave it in place */
    }
  }
  return out
}

export function clearPendingRecovery(noteId: string): void {
  const dir = recoveryNoteDir(noteId)
  if (!fs.existsSync(dir)) return
  for (const f of fs.readdirSync(dir)) {
    if (f.startsWith('pending-')) {
      try {
        fs.unlinkSync(path.join(dir, f))
      } catch {
        /* ignore */
      }
    }
  }
}

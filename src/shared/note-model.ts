/** Shared types for Tack Notes — platform-independent. */

export const SCHEMA_VERSION = 1

export const NOTE_COLORS = [
  'yellow',
  'green',
  'pink',
  'purple',
  'blue',
  'teal',
  'orange',
  'red',
  'gray'
] as const

export type NoteColor = (typeof NOTE_COLORS)[number]

export function isNoteColor(value: unknown): value is NoteColor {
  return typeof value === 'string' && (NOTE_COLORS as readonly string[]).includes(value)
}

const WINDOWS_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i

/**
 * Note IDs become file names in the collection, trash and recovery folders, and they are read
 * from files other programs can edit. Accept only values that are a single, portable file name.
 */
export function isSafeNoteId(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 128) return false
  if (/[\\/<>:"|?*\u0000-\u001f\u007f]/.test(value)) return false
  if (/^[.\s]/.test(value) || /[.\s]$/.test(value)) return false
  return !WINDOWS_RESERVED_NAME_RE.test(value)
}

export interface NoteFrontMatter {
  schema_version: number
  id: string
  color: NoteColor
  created_at: string
  updated_at: string
  /** Unknown fields preserved from disk. */
  [key: string]: unknown
}

export interface NoteDocument {
  frontMatter: NoteFrontMatter
  /** Markdown body without front matter. */
  bodyMarkdown: string
  /** True when body cannot safely round-trip through the rich editor. */
  unsupportedMarkup: boolean
  /** Human-readable reason when unsupportedMarkup is true. */
  unsupportedReason?: string
}

export interface NoteSummary {
  id: string
  color: NoteColor
  title: string
  preview: string
  createdAt: string
  updatedAt: string
  fileName: string
  trashed: boolean
  unsupportedMarkup: boolean
}

export interface NoteSnapshot {
  id: string
  fileName: string
  raw: string
  contentHash: string
  frontMatter: NoteFrontMatter
  bodyMarkdown: string
  mtimeMs: number
  unsupportedMarkup: boolean
  unsupportedReason?: string
}

export type ConflictKind =
  | 'body'
  | 'color'
  | 'metadata'
  | 'duplicate_id'
  | 'deleted_externally'
  | 'merge_failed'

export interface NoteConflict {
  noteId: string
  kind: ConflictKind
  message: string
  baseHash: string
  localHash: string
  diskHash: string
  localBody?: string
  diskBody?: string
  localColor?: NoteColor
  diskColor?: NoteColor
  duplicatePath?: string
}

export type ThemePreference = 'system' | 'light' | 'dark'

/** Allowed note body font sizes in pixels. */
export const NOTE_FONT_SIZES = [12, 13, 14, 15, 16, 18, 20, 22, 24] as const
export type NoteFontSize = (typeof NOTE_FONT_SIZES)[number]
export const DEFAULT_NOTE_FONT_SIZE: NoteFontSize = 15

export function isNoteFontSize(value: unknown): value is NoteFontSize {
  return typeof value === 'number' && (NOTE_FONT_SIZES as readonly number[]).includes(value)
}

export interface AppSettings {
  storageFolder: string | null
  theme: ThemePreference
  /** Global note body font size in pixels. */
  noteFontSize: NoteFontSize
  /** Show the note title (first line) in the note window title bar. */
  showNoteTitleInTitlebar: boolean
  /** When opening a note, scroll so the end of the text is visible. */
  scrollNoteToBottomOnOpen: boolean
  launchAtLogin: boolean
  /** Remember note (and central) window positions and sizes. */
  rememberWindowLayout: boolean
  /** Hide app windows from the Windows taskbar (tray-only). */
  hideTaskbarIcon: boolean
  /** Hide the system tray icon. */
  hideTrayIcon: boolean
  /** First-run setup completed. */
  setupComplete: boolean
}

export interface WindowBounds {
  x: number
  y: number
  width: number
  height: number
}

export interface NoteWindowState {
  noteId: string
  bounds: WindowBounds
  alwaysOnTop: boolean
  isMinimized?: boolean
}

export interface CentralWindowState {
  bounds: WindowBounds
  wasVisible: boolean
}

export interface SessionState {
  central: CentralWindowState | null
  /** Notes that should be reopened on launch. */
  openNotes: NoteWindowState[]
  /** Last known bounds / always-on-top for notes (kept after close). */
  noteLayouts: NoteWindowState[]
}

export const DEFAULT_NOTE_COLOR: NoteColor = 'yellow'

export function createEmptyFrontMatter(id: string, color: NoteColor = DEFAULT_NOTE_COLOR): NoteFrontMatter {
  const now = new Date().toISOString()
  return {
    schema_version: SCHEMA_VERSION,
    id,
    color,
    created_at: now,
    updated_at: now
  }
}

export function deriveTitle(bodyMarkdown: string): string {
  const lines = bodyMarkdown.replace(/\r\n/g, '\n').split('\n')
  for (const line of lines) {
    const cleaned = line
      .replace(/^#{1,6}\s+/, '')
      .replace(/^[-*+]\s+(\[[ xX]\]\s+)?/, '')
      .replace(/^\d+\.\s+/, '')
      .replace(/[*_~`]+/g, '')
      .replace(/<\/?u>/gi, '')
      .trim()
    if (cleaned.length > 0) {
      return cleaned.length > 80 ? `${cleaned.slice(0, 77)}…` : cleaned
    }
  }
  return 'Untitled note'
}

export function derivePreview(bodyMarkdown: string, maxLen = 120): string {
  const plain = bodyMarkdown
    .replace(/\r\n/g, '\n')
    .replace(/^---[\s\S]*?---\n?/, '')
    .replace(/[*_~`>#\[\]()!-]/g, ' ')
    .replace(/<\/?u>/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!plain) return ''
  return plain.length > maxLen ? `${plain.slice(0, maxLen - 1)}…` : plain
}

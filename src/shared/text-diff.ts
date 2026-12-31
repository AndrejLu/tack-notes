/** Line diff for conflict review. Notes are small, so a classic LCS table is enough. */

export type DiffKind = 'equal' | 'remove' | 'add'

export interface DiffLine {
  kind: DiffKind
  text: string
}

export function splitNoteLines(text: string): string[] {
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  if (normalized.length === 0) return []
  const lines = normalized.split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  return lines
}

export function diffLines(localText: string, diskText: string): DiffLine[] {
  const local = splitNoteLines(localText)
  const disk = splitNoteLines(diskText)
  const rows = local.length
  const cols = disk.length
  const table: number[][] = Array.from({ length: rows + 1 }, () => Array<number>(cols + 1).fill(0))

  for (let i = rows - 1; i >= 0; i--) {
    for (let j = cols - 1; j >= 0; j--) {
      table[i][j] =
        local[i] === disk[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1])
    }
  }

  const out: DiffLine[] = []
  let i = 0
  let j = 0
  while (i < rows && j < cols) {
    if (local[i] === disk[j]) {
      out.push({ kind: 'equal', text: local[i] })
      i++
      j++
    } else if (table[i + 1][j] >= table[i][j + 1]) {
      out.push({ kind: 'remove', text: local[i] })
      i++
    } else {
      out.push({ kind: 'add', text: disk[j] })
      j++
    }
  }
  while (i < rows) {
    out.push({ kind: 'remove', text: local[i] })
    i++
  }
  while (j < cols) {
    out.push({ kind: 'add', text: disk[j] })
    j++
  }
  return out
}

export function diffHasChanges(lines: DiffLine[]): boolean {
  return lines.some((line) => line.kind !== 'equal')
}

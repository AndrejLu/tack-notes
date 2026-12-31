import { execFile } from 'child_process'
import { mkdtempSync, writeFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import path from 'path'
import { promisify } from 'util'
import type { BrowserWindow } from 'electron'

const execFileAsync = promisify(execFile)

/** HWND values from Electron's native window handle buffer. */
export function nativeWindowHandle(win: BrowserWindow): bigint {
  return hwndFromBuffer(win.getNativeWindowHandle())
}

export function hwndFromBuffer(buf: Buffer): bigint {
  if (buf.length >= 8) return buf.readBigUInt64LE(0)
  return BigInt(buf.readUInt32LE(0))
}

const SEND_BACK_SCRIPT = `
param([Parameter(Mandatory = $true)][string]$Hwnds)
Add-Type @"
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class TackNotesZOrder {
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);

  public static List<long> VisibleTopLevel() {
    var list = new List<long>();
    EnumWindows((h, l) => {
      if (IsWindowVisible(h)) list.Add(h.ToInt64());
      return true;
    }, IntPtr.Zero);
    return list;
  }

  public static string ClassName(IntPtr hWnd) {
    var sb = new StringBuilder(256);
    GetClassName(hWnd, sb, sb.Capacity);
    return sb.ToString();
  }
}
"@
$notes = @($Hwnds.Split(',')) | Where-Object { $_ } | ForEach-Object { [int64]$_ }
$noteSet = New-Object 'System.Collections.Generic.HashSet[int64]'
foreach ($n in $notes) { [void]$noteSet.Add($n) }
$target = [int64]0
$visible = [TackNotesZOrder]::VisibleTopLevel()
for ($i = $visible.Count - 1; $i -ge 0; $i--) {
  $hwnd = [int64]$visible[$i]
  if ($noteSet.Contains($hwnd)) { continue }
  $class = [TackNotesZOrder]::ClassName([IntPtr]$hwnd)
  if ($class -eq 'Progman' -or $class -eq 'WorkerW') { continue }
  $target = $hwnd
  break
}
if ($target -eq 0) { exit 0 }
$flags = 0x0001 -bor 0x0002 -bor 0x0010
foreach ($note in $notes) {
  [void][TackNotesZOrder]::SetWindowPos([IntPtr]$note, [IntPtr]$target, 0, 0, 0, 0, $flags)
}
`

/**
 * Place the given HWNDs behind other top-level windows.
 * HWND_BOTTOM raises windows on this Windows build, so each note is inserted
 * behind the lowest visible non-desktop window instead.
 *
 * The helper must run asynchronously: SetWindowPos talks back to this process,
 * and a blocking wait would freeze the window thread.
 */
export async function sendNativeWindowsToBack(hwnds: bigint[]): Promise<void> {
  if (process.platform !== 'win32' || hwnds.length === 0) return

  const dir = mkdtempSync(path.join(tmpdir(), 'tack-notes-z-'))
  const scriptPath = path.join(dir, 'send-back.ps1')
  try {
    writeFileSync(scriptPath, SEND_BACK_SCRIPT, 'utf8')
    await execFileAsync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        scriptPath,
        '-Hwnds',
        hwnds.map((hwnd) => hwnd.toString()).join(',')
      ],
      {
        windowsHide: true,
        timeout: 20000
      }
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

import path from 'path'
import { fileURLToPath } from 'url'

/**
 * True for the app's own pages: files directly inside the packaged renderer folder, or the
 * dev server's origin during development.
 */
export function isAppPageUrl(url: string, rendererDir: string, devServerUrl?: string): boolean {
  try {
    const parsed = new URL(url)
    if (devServerUrl) return parsed.origin === new URL(devServerUrl).origin
    if (parsed.protocol !== 'file:') return false
    // Compare decoded paths: Chromium and Node escape file URLs differently
    const file = path.resolve(fileURLToPath(`file://${parsed.host}${parsed.pathname}`))
    const relative = path.relative(path.resolve(rendererDir), file)
    return relative !== '' && path.basename(relative) === relative && relative.endsWith('.html')
  } catch {
    return false
  }
}

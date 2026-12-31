/** Display geometry helpers that do not depend on Electron. */

import type { WindowBounds } from './note-model'

export interface DisplayRect {
  id: number
  bounds: WindowBounds
  label?: string
  primary?: boolean
}

export interface DisplayInfo {
  id: number
  label: string
  primary: boolean
}

function intersectionArea(a: WindowBounds, b: WindowBounds): number {
  const x1 = Math.max(a.x, b.x)
  const y1 = Math.max(a.y, b.y)
  const x2 = Math.min(a.x + a.width, b.x + b.width)
  const y2 = Math.min(a.y + a.height, b.y + b.height)
  const w = x2 - x1
  const h = y2 - y1
  return w > 0 && h > 0 ? w * h : 0
}

function center(bounds: WindowBounds): { x: number; y: number } {
  return { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 }
}

function distanceSq(a: { x: number; y: number }, b: { x: number; y: number }): number {
  const dx = a.x - b.x
  const dy = a.y - b.y
  return dx * dx + dy * dy
}

/** Display that contains most of the window; nearest display if the window is off-screen. */
export function displayIdForBounds(bounds: WindowBounds, displays: DisplayRect[]): number | null {
  if (displays.length === 0) return null
  let best = displays[0]
  let bestArea = -1
  for (const display of displays) {
    const area = intersectionArea(bounds, display.bounds)
    if (area > bestArea) {
      best = display
      bestArea = area
    }
  }
  if (bestArea > 0) return best.id

  const point = center(bounds)
  let nearest = displays[0]
  let nearestDist = distanceSq(point, center(nearest.bounds))
  for (const display of displays.slice(1)) {
    const dist = distanceSq(point, center(display.bounds))
    if (dist < nearestDist) {
      nearest = display
      nearestDist = dist
    }
  }
  return nearest.id
}

export function boundsOnDisplay(
  bounds: WindowBounds,
  displayId: number,
  displays: DisplayRect[]
): boolean {
  return displayIdForBounds(bounds, displays) === displayId
}

export function sortDisplays<T extends { bounds: { x: number; y: number } }>(displays: T[]): T[] {
  return [...displays].sort((a, b) => a.bounds.x - b.bounds.x || a.bounds.y - b.bounds.y)
}

function positionName(display: DisplayRect, primary: DisplayRect): string {
  if (display.primary || display.id === primary.id) return 'Primary'
  const from = center(primary.bounds)
  const to = center(display.bounds)
  const dx = to.x - from.x
  const dy = to.y - from.y
  if (Math.abs(dx) >= Math.abs(dy)) return dx < 0 ? 'Left' : 'Right'
  return dy < 0 ? 'Above' : 'Below'
}

function verticalHint(display: DisplayRect, group: DisplayRect[]): string | null {
  if (group.length < 2) return null
  const sorted = [...group].sort((a, b) => a.bounds.y - b.bounds.y)
  if (sorted[0].id === display.id) return 'top'
  if (sorted[sorted.length - 1].id === display.id) return 'bottom'
  return 'middle'
}

/** Stable, human labels such as "Left · DELL P2416D" or "Right · top". */
export function describeDisplays(displays: DisplayRect[]): DisplayInfo[] {
  if (displays.length === 0) return []
  const primary = displays.find((d) => d.primary) ?? displays[0]
  const sorted = sortDisplays(displays)
  const bases = sorted.map((display) => {
    const position = positionName(display, primary)
    const monitor = display.label?.trim()
    return {
      display,
      position,
      base: monitor ? `${position} · ${monitor}` : position
    }
  })

  const counts = new Map<string, DisplayRect[]>()
  for (const item of bases) {
    const list = counts.get(item.base) ?? []
    list.push(item.display)
    counts.set(item.base, list)
  }

  return bases.map((item, index) => {
    const group = counts.get(item.base) ?? [item.display]
    const hint = verticalHint(item.display, group)
    const label = hint ? `${item.base} · ${hint}` : item.base
    return {
      id: item.display.id,
      primary: Boolean(item.display.primary) || item.display.id === primary.id,
      label: displays.length > 1 ? label : item.display.label?.trim() || `Screen ${index + 1}`
    }
  })
}

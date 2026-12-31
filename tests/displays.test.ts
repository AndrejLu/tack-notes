import { describe, expect, it } from 'vitest'
import {
  boundsOnDisplay,
  describeDisplays,
  displayIdForBounds,
  type DisplayRect
} from '../src/shared/displays'

const displays: DisplayRect[] = [
  {
    id: 2,
    label: 'DELL P2416D',
    bounds: { x: -2560, y: 305, width: 2560, height: 1440 }
  },
  {
    id: 1,
    label: 'U27P2G6B',
    primary: true,
    bounds: { x: 0, y: 0, width: 3840, height: 2160 }
  },
  {
    id: 3,
    label: 'DELL P2416D',
    bounds: { x: 3840, y: -1139, width: 2560, height: 1440 }
  },
  {
    id: 4,
    label: 'DELL P2416D',
    bounds: { x: 3840, y: 301, width: 2560, height: 1440 }
  }
]

describe('displayIdForBounds', () => {
  it('assigns a note on the left monitor, including negative coordinates', () => {
    expect(displayIdForBounds({ x: -1984, y: 409, width: 442, height: 638 }, displays)).toBe(2)
  })

  it('assigns a note on the primary monitor', () => {
    expect(displayIdForBounds({ x: 151, y: 31, width: 634, height: 769 }, displays)).toBe(1)
  })

  it('assigns a note that sits mostly on the lower-right monitor', () => {
    expect(displayIdForBounds({ x: 4298, y: 319, width: 784, height: 1378 }, displays)).toBe(4)
  })

  it('picks the display with the larger overlap when a note straddles two screens', () => {
    expect(displayIdForBounds({ x: -220, y: 400, width: 300, height: 320 }, displays)).toBe(2)
    expect(displayIdForBounds({ x: -40, y: 400, width: 300, height: 320 }, displays)).toBe(1)
  })

  it('falls back to the nearest display when the window is off-screen', () => {
    expect(displayIdForBounds({ x: -9000, y: 400, width: 300, height: 320 }, displays)).toBe(2)
  })
})

describe('boundsOnDisplay', () => {
  it('matches only the requested display', () => {
    const left = { x: -1524, y: 317, width: 439, height: 598 }
    expect(boundsOnDisplay(left, 2, displays)).toBe(true)
    expect(boundsOnDisplay(left, 1, displays)).toBe(false)
  })
})

describe('describeDisplays', () => {
  it('labels screens by position and disambiguates identical monitor names', () => {
    expect(describeDisplays(displays).map((d) => d.label)).toEqual([
      'Left · DELL P2416D',
      'Primary · U27P2G6B',
      'Right · DELL P2416D · top',
      'Right · DELL P2416D · bottom'
    ])
  })
})

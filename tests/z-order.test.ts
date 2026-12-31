import { describe, expect, it } from 'vitest'
import { hwndFromBuffer } from '../src/main/z-order'

describe('hwndFromBuffer', () => {
  it('reads a 32-bit native window handle', () => {
    const buf = Buffer.alloc(4)
    buf.writeUInt32LE(0x00ab12cd, 0)
    expect(hwndFromBuffer(buf)).toBe(0x00ab12cdn)
  })

  it('reads a 64-bit native window handle', () => {
    const buf = Buffer.alloc(8)
    buf.writeBigUInt64LE(0x00000000abcdefn, 0)
    expect(hwndFromBuffer(buf)).toBe(0x00000000abcdefn)
  })
})

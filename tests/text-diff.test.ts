import { describe, expect, it } from 'vitest'
import { diffHasChanges, diffLines } from '../src/shared/text-diff'

describe('diffLines', () => {
  it('marks unchanged, removed, and added lines', () => {
    expect(diffLines('one\ntwo\nthree\n', 'one\nTWO\nthree\nfour\n')).toEqual([
      { kind: 'equal', text: 'one' },
      { kind: 'remove', text: 'two' },
      { kind: 'add', text: 'TWO' },
      { kind: 'equal', text: 'three' },
      { kind: 'add', text: 'four' }
    ])
  })

  it('treats identical bodies as unchanged', () => {
    const lines = diffLines('same\n', 'same\n')
    expect(diffHasChanges(lines)).toBe(false)
    expect(lines).toEqual([{ kind: 'equal', text: 'same' }])
  })

  it('handles an empty disk side', () => {
    expect(diffLines('kept locally\n', '')).toEqual([{ kind: 'remove', text: 'kept locally' }])
  })
})

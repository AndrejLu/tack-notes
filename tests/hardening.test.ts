import path from 'path'
import { pathToFileURL } from 'url'
import { getSchema } from '@tiptap/react'
import { describe, expect, it } from 'vitest'
import { sanitizeSettingsPatch } from '../src/main/app-paths'
import { isAppPageUrl } from '../src/main/security'
import { createNoteExtensions } from '../src/renderer/note/rich-text'
import {
  htmlToMarkdown,
  inspectBody,
  isSameRichText,
  markdownToHtml,
  parseNoteMarkdown
} from '../src/shared/markdown'
import { isSafeNoteId } from '../src/shared/note-model'

const roundTrip = (md: string) => htmlToMarkdown(markdownToHtml(md))

describe('rich editor safety check', () => {
  it.each([
    ['plain text', 'hello\n\nworld\n'],
    ['headings and quotes shown as text', '# Title\n> quote\n'],
    ['flat lists', '- a\n- b\n\n1. one\n2. two\n'],
    ['other bullet markers', '* a\n* b\n'],
    ['checklists, including empty items', '- [ ] a\n- [X] b\n- [ ]\n'],
    ['emphasis', '**b** *i* _i_ __b__ <u>u</u> ~~s~~\n'],
    ['identifiers with underscores', 'snake_case_name and __init__.py\n'],
    ['a leading blank line', '\ntext\n']
  ])('accepts %s', (_name, md) => {
    expect(inspectBody(md)).toEqual({ unsupported: false })
  })

  it.each([
    ['nested lists', '- a\n  - b\n'],
    ['nested checklists', '- [ ] a\n  - [ ] b\n'],
    ['custom list numbering', '3. three\n4. four\n'],
    ['code fences', '```\ncode\n```\n'],
    ['links', '[a](https://example.com)\n']
  ])('sends %s to source mode', (_name, md) => {
    expect(inspectBody(md).unsupported).toBe(true)
  })

  it('keeps identifiers, entities and empty checklist items unchanged', () => {
    for (const md of ['a snake_case_name b\n', 'write &lt; or &amp;lt; here\n', '- [ ]\n- [x] done\n']) {
      expect(roundTrip(md)).toBe(md)
    }
  })

  it('treats leading blank lines as content the rich editor must keep', () => {
    expect(roundTrip('\ntext\n')).toBe('\ntext\n')
    expect(isSameRichText('\ntext\n', 'text\n')).toBe(false)
    expect(isSameRichText('\n\ntext\n', '\ntext\n')).toBe(false)
  })

  it('separates several paragraphs inside one list item', () => {
    expect(htmlToMarkdown('<ul><li><p>one</p><p>two</p></li></ul>')).toBe('- one\ntwo\n')
  })

  it('uses an editor schema without nested list content', () => {
    const { nodes } = getSchema(createNoteExtensions())
    for (const item of [nodes.listItem, nodes.taskItem]) {
      expect(item.contentMatch.matchType(nodes.paragraph)?.validEnd).toBe(true)
      expect(item.contentMatch.matchType(nodes.bulletList)).toBeNull()
      expect(item.contentMatch.matchType(nodes.paragraph)?.matchType(nodes.bulletList)).toBeNull()
    }
  })
})

describe('front matter handling', () => {
  it('reads metadata after a BOM', () => {
    const doc = parseNoteMarkdown('\uFEFF---\nid: "abc"\ncolor: "blue"\n---\nText\n')
    expect(doc.frontMatter.id).toBe('abc')
    expect(doc.bodyMarkdown).toBe('Text\n')
  })

  it('keeps text between horizontal rules', () => {
    const raw = '---\njust text\n---\nmore\n'
    expect(parseNoteMarkdown(raw, 'x').bodyMarkdown).toBe(raw)
  })

  it('uses the fallback for IDs that are not portable file names', () => {
    expect(parseNoteMarkdown('---\nid: "a/b"\n---\nText\n', 'fallback').frontMatter.id).toBe('fallback')
  })
})

describe('input validation', () => {
  it('accepts existing ID styles and rejects unsafe file names', () => {
    for (const id of ['550e8400-e29b-41d4-a716-446655440000', 'id1', 'My note 2', 'v1.2']) {
      expect(isSafeNoteId(id)).toBe(true)
    }
    for (const id of ['', '.', '..', '.hidden', 'a/b', 'a\\b', 'c:x', 'x.', 'x ', 'NUL', 'con.txt', 'a\n', 5]) {
      expect(isSafeNoteId(id)).toBe(false)
    }
  })

  it('keeps only known preferences in a settings patch', () => {
    expect(
      sanitizeSettingsPatch({
        noteFontSize: 16,
        hideTrayIcon: true,
        hideTaskbarIcon: 'yes',
        storageFolder: 'elsewhere',
        setupComplete: false,
        other: 1
      })
    ).toEqual({ noteFontSize: 16, hideTrayIcon: true })
    expect(sanitizeSettingsPatch(null)).toEqual({})
  })

  it('recognizes only the app\'s own pages', () => {
    const dir = path.resolve('some dir #1', 'renderer')
    const page = (...p: string[]) => pathToFileURL(path.join(dir, ...p)).href
    expect(isAppPageUrl(`${page('note.html')}?id=1`, dir)).toBe(true)
    expect(isAppPageUrl(page('..', 'other.html'), dir)).toBe(false)
    expect(isAppPageUrl(page('sub', 'note.html'), dir)).toBe(false)
    expect(isAppPageUrl('https://example.com/note.html', dir)).toBe(false)
    expect(isAppPageUrl('not a url', dir)).toBe(false)
    expect(isAppPageUrl('http://localhost:5173/note.html', dir, 'http://localhost:5173')).toBe(true)
    expect(isAppPageUrl('http://localhost:9999/note.html', dir, 'http://localhost:5173')).toBe(false)
  })
})

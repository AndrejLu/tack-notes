import type { Editor, Extensions } from '@tiptap/react'
import StarterKit from '@tiptap/starter-kit'
import Underline from '@tiptap/extension-underline'
import TaskList from '@tiptap/extension-task-list'
import TaskItem from '@tiptap/extension-task-item'
import Placeholder from '@tiptap/extension-placeholder'
import { htmlToMarkdown, isSameRichText, markdownToHtml } from '@shared/markdown'

/**
 * The saved Markdown has flat lists with one text block per item. Restrict the editor to the
 * same shape, so it cannot show a structure (such as a nested list) that saving would drop.
 */
const FlatListKit = StarterKit.extend({
  addExtensions() {
    return (this.parent?.() ?? []).map((extension) =>
      extension.name === 'listItem' && extension.type === 'node'
        ? extension.extend({
            content: 'paragraph',
            addKeyboardShortcuts() {
              return {
                Enter: () => this.editor.commands.splitListItem(this.name),
                'Shift-Tab': () => this.editor.commands.liftListItem(this.name)
              }
            }
          })
        : extension
    )
  }
})

export function createNoteExtensions(): Extensions {
  return [
    FlatListKit.configure({
      heading: false,
      codeBlock: false,
      blockquote: false,
      horizontalRule: false
    }),
    Underline,
    TaskList,
    TaskItem.extend({ content: 'paragraph' }).configure({ nested: false }),
    Placeholder.configure({ placeholder: 'Take a note…' })
  ]
}

/**
 * Show Markdown in the rich editor. Returns false when the editor could not hold it exactly;
 * the caller must then use source mode and not save the editor's content.
 */
export function loadMarkdown(editor: Editor, md: string): boolean {
  editor.commands.setContent(markdownToHtml(md), false, { preserveWhitespace: true })
  return isSameRichText(md, htmlToMarkdown(editor.getHTML()))
}

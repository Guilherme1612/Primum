import { useEffect, useRef, type RefObject } from 'react';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { EditorState } from '@codemirror/state';
import { drawSelection, EditorView, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers } from '@codemirror/view';

const editorTheme = EditorView.theme(
  {
    '&': { height: '100%', backgroundColor: 'var(--bg)', color: 'var(--text)', fontSize: '12.5px' },
    '&.cm-focused': { outline: 'none' },
    '.cm-scroller': { fontFamily: 'var(--mono)', lineHeight: '1.55' },
    '.cm-gutters': { backgroundColor: 'var(--bg)', color: 'var(--faint)', border: 'none' },
    '.cm-activeLine': { backgroundColor: '#ffffff08' },
    '.cm-activeLineGutter': { backgroundColor: '#ffffff08', color: 'var(--muted)' },
    '.cm-cursor': { borderLeftColor: 'var(--text)' },
    '&.cm-focused .cm-selectionBackground, .cm-selectionBackground': { backgroundColor: '#3a4a6b' },
  },
  { dark: true },
);

export function Editor(props: { text: string; path: string; readOnly: boolean; view: RefObject<EditorView | null>; onDirty(dirty: boolean): void }) {
  const host = useRef<HTMLDivElement>(null);
  const { text, path, readOnly, view, onDirty } = props;
  useEffect(() => {
    const parent = host.current;
    if (!parent) return;
    // CodeMirror joins lines with \n; a file with only \r\n line ends keeps them.
    const crlf = text.includes('\r\n') && !text.replaceAll('\r\n', '').includes('\n');
    const editor = new EditorView({
      parent,
      state: EditorState.create({
        doc: text,
        extensions: [
          lineNumbers(),
          highlightActiveLineGutter(),
          highlightActiveLine(),
          drawSelection(),
          history(),
          keymap.of([...defaultKeymap, ...historyKeymap]),
          EditorState.readOnly.of(readOnly),
          EditorView.editable.of(!readOnly),
          ...(crlf ? [EditorState.lineSeparator.of('\r\n')] : []),
          EditorView.contentAttributes.of({ 'aria-label': `Text of ${path}` }),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) onDirty(true);
          }),
          editorTheme,
        ],
      }),
    });
    view.current = editor;
    return () => {
      editor.destroy();
      if (view.current === editor) view.current = null;
    };
  }, [text, path, readOnly, view, onDirty]);
  return <div className="files-editor" ref={host} />;
}

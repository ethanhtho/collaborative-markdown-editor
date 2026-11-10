import { useEffect, useRef } from 'react';
import { EditorView, basicSetup } from 'codemirror';
import { EditorState } from '@codemirror/state';
import { markdown } from '@codemirror/lang-markdown';
import { yCollab } from 'y-codemirror.next';
import * as Y from 'yjs';
import type { CollabDoc } from '../hooks/useCollabDoc';

/** CodeMirror bound to Y.Text "content" (DESIGN §5.2). */
export function EditorPane({ collab }: { collab: CollabDoc }) {
  const host = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!host.current) return;
    const undoManager = new Y.UndoManager(collab.ytext);
    const view = new EditorView({
      parent: host.current,
      state: EditorState.create({
        doc: collab.ytext.toString(),
        extensions: [
          basicSetup,
          markdown(),
          EditorView.lineWrapping,
          yCollab(collab.ytext, collab.provider.awareness, { undoManager }),
        ],
      }),
    });
    return () => {
      view.destroy();
      undoManager.destroy();
    };
  }, [collab]);

  return <div className="editor-pane" ref={host} aria-label="Markdown editor" />;
}

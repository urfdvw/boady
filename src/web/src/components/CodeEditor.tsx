import { useEffect, useRef } from "react";
import { EditorView, basicSetup } from "codemirror";
import { Compartment, EditorState } from "@codemirror/state";
import { python } from "@codemirror/lang-python";
import { oneDark } from "@codemirror/theme-one-dark";

interface Props {
  path: string;
  value: string;
  onChange(text: string): void;
  /** Shown but not editable (while the file is being deleted). */
  readOnly?: boolean;
}

const lock = (readOnly: boolean) => [EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly)];

/** The smallest single replacement turning ``a`` into ``b`` (common prefix and suffix kept). */
export function minimalChange(a: string, b: string): { from: number; to: number; insert: string } {
  let p = 0;
  const max = Math.min(a.length, b.length);
  while (p < max && a.charCodeAt(p) === b.charCodeAt(p)) p++;
  let s = 0;
  while (s < max - p && a.charCodeAt(a.length - 1 - s) === b.charCodeAt(b.length - 1 - s)) s++;
  return { from: p, to: a.length - s, insert: b.slice(p, b.length - s) };
}

const dark = () => window.matchMedia?.("(prefers-color-scheme: dark)").matches;

/** CodeMirror 6 editor; Python highlighting for .py files. */
export function CodeEditor({ path, value, onChange, readOnly = false }: Props) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const locked = useRef(new Compartment()).current;
  const changeRef = useRef(onChange);
  changeRef.current = onChange;

  useEffect(() => {
    if (!host.current) return;
    const extensions = [
      basicSetup,
      EditorView.lineWrapping,
      locked.of(lock(readOnly)),
      EditorView.updateListener.of((u) => {
        if (u.docChanged) changeRef.current(u.state.doc.toString());
      }),
    ];
    if (path.endsWith(".py")) extensions.push(python());
    if (dark()) extensions.push(oneDark);
    const v = new EditorView({ state: EditorState.create({ doc: value, extensions }), parent: host.current });
    view.current = v;
    return () => v.destroy();
    // re-create only when the file changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path]);

  useEffect(() => {
    view.current?.dispatch({ effects: locked.reconfigure(lock(readOnly)) });
  }, [readOnly, locked]);

  useEffect(() => {
    const v = view.current;
    const old = v?.state.doc.toString();
    if (v && old !== undefined && old !== value) {
      // replace only the part that differs: the cursor and selection map through it
      v.dispatch({ changes: minimalChange(old, value) });
    }
  }, [value]);

  return <div className="editor" ref={host} />;
}

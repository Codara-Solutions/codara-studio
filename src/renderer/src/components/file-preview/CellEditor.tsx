import CodeMirror from "@uiw/react-codemirror";
import { EditorView } from "@codemirror/view";
import { EditorState, type Extension } from "@codemirror/state";
import { indentUnit } from "@codemirror/language";
import { githubDark, githubLight } from "@uiw/codemirror-theme-github";
import { useEffect, useMemo, useState } from "react";
import { resolveLanguage } from "../editor-cm/languageResolver";

const setup = {
  lineNumbers: false, foldGutter: false, highlightActiveLine: false,
  highlightActiveLineGutter: false, searchKeymap: false,
};

export default function CellEditor({ index, language, light, value, onChange }: {
  index: number; language: string; light: boolean; value: string; onChange: (value: string) => void;
}) {
  const [grammar, setGrammar] = useState<Extension>([]);
  useEffect(() => {
    let current = true;
    const ext = language.startsWith("python") ? "py" : language;
    void resolveLanguage("cell." + ext).then(lang => {
      if (current && lang) setGrammar(lang);
    }).catch(() => {});
    return () => { current = false; };
  }, [language]);
  const extensions = useMemo(() => [
    EditorView.contentAttributes.of({ "aria-label": "Edit cell " + (index + 1) }),
    EditorState.tabSize.of(4), indentUnit.of("    "), EditorView.lineWrapping, grammar,
  ], [index, grammar]);
  return <CodeMirror autoFocus basicSetup={setup} value={value} onChange={onChange}
    theme={light ? githubLight : githubDark} extensions={extensions} />;
}

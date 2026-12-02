import { languages } from "monaco-editor/esm/vs/editor/editor.api";

const filenames = ["Makefile", "GNUmakefile", "BSDmakefile"];
const extensions = [".mk", ".mak"];

export function isMakefile(path: string) {
  const name = path.split(/[\\/]/).pop()!.toLowerCase();
  return (
    filenames.some((file) => file.toLowerCase() === name) ||
    extensions.some((extension) => name.endsWith(extension))
  );
}

languages.register({ id: "makefile", filenames, extensions });
languages.setLanguageConfiguration("makefile", {
  comments: { lineComment: "#" },
});
languages.setMonarchTokensProvider("makefile", {
  tokenizer: {
    root: [
      [/#.*$/, "comment"],
      [
        /^ *-?(?:include|sinclude|ifeq|ifneq|ifdef|ifndef|else|endif|define|endef|override|export|unexport|vpath)\b/,
        "keyword",
      ],
      [/^ *[\w.-]+(?=\s*(?:::?=|[?!+:]?=))/, "variable"],
      [/^ *[^#\s:=]+(?=\s*:(?!=))/, "type.identifier"],
      [/\$\([^)]+\)|\$\{[^}]+\}|\$[@%<?^+*|]/, "variable"],
      [/::?=|[?!+:]?=|::?/, "operator"],
    ],
  },
});

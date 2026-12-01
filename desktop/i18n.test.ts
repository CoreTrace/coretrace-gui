import { afterEach, expect, it } from "vitest";
import { language, msg, setLanguage } from "./i18n";
import { translateError } from "./errors";
import en from "./locales/en.json";
import es from "./locales/es.json";
import ja from "./locales/ja.json";

afterEach(() => setLanguage("fr"));

it("preserves interpolation tokens in every supported translation", () => {
  for (const catalog of [en, es, ja]) {
    expect(Object.keys(catalog).sort()).toEqual(Object.keys(en).sort());
    for (const [source, translated] of Object.entries(catalog)) {
      expect(translated.match(/\{\d+\}/g)?.sort() ?? [], source).toEqual(
        source.match(/\{\d+\}/g)?.sort() ?? [],
      );
    }
  }
});

it("translates native errors and preserves user-provided filenames", () => {
  setLanguage("es");
  expect(language()).toBe("es");
  expect(msg("Fermer {0}", "Paramètres {1}.c")).toBe("Cerrar Paramètres {1}.c");
  expect(translateError("Cannot start ctrace: build/my-tool")).toContain(
    "build/my-tool",
  );
  setLanguage("en");
  expect(translateError("An analysis is already running")).toBe(
    "An analysis is already running",
  );
});

import { setLanguage } from "./i18n";

// Node 25 and later have a `localStorage` of their own, undefined unless
// `--localstorage-file` is set, and Vitest keeps a global Node already has
// instead of jsdom's. `window` is the same global, so the tests and the code
// they run would both get nothing. Give them jsdom's storage, as a webview has.
const { window: dom } = (
  globalThis as unknown as {
    jsdom: { window: Pick<Window, "localStorage" | "sessionStorage"> };
  }
).jsdom;
for (const key of ["localStorage", "sessionStorage"] as const) {
  Object.defineProperty(globalThis, key, {
    value: dom[key],
    configurable: true,
    writable: true,
  });
}

// The tests read the interface in French, its original language.
setLanguage("fr");

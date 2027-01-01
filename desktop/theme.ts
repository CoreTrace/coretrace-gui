export type ThemePreference = "system" | "light" | "dark";
export type ResolvedTheme = "light" | "dark";

const storageKey = "coretrace.theme";
const mediaQuery = "(prefers-color-scheme: dark)";

function readPreference(): ThemePreference {
  try {
    const saved = localStorage.getItem(storageKey);
    if (saved === "system" || saved === "light" || saved === "dark") {
      return saved;
    }
  } catch {
    // Keep the in-memory choice when storage is unavailable.
  }
  return "system";
}
export function resolveTheme(preference: ThemePreference): ResolvedTheme {
  if (preference === "light") return "light";
  if (preference === "dark") return "dark";
  return typeof window.matchMedia === "function" &&
    window.matchMedia(mediaQuery).matches
    ? "dark"
    : "light";
}

let preference = readPreference();
let resolved = resolveTheme(preference);
const listeners = new Set<() => void>();
let media: MediaQueryList | null = null;

function ensureMedia() {
  if (
    media ||
    typeof window === "undefined" ||
    typeof window.matchMedia !== "function"
  )
    return;
  media = window.matchMedia(mediaQuery);
  media.addEventListener("change", () => {
    if (preference === "system") apply();
  });
}

export function apply() {
  ensureMedia();
  resolved = resolveTheme(preference);
  if (typeof document !== "undefined") {
    document.documentElement.dataset.theme = resolved;
  }
  listeners.forEach((listener) => listener());
}

export function setPreference(next: ThemePreference) {
  if (next === preference) return;
  preference = next;
  try {
    localStorage.setItem(storageKey, next);
  } catch {
    // Keep the in-memory choice when storage is unavailable.
  }
  apply();
}

let snapshot: { preference: ThemePreference; resolved: ResolvedTheme } | null =
  null;

export function theme() {
  if (
    !snapshot ||
    snapshot.preference !== preference ||
    snapshot.resolved !== resolved
  ) {
    snapshot = { preference, resolved };
  }
  return snapshot;
}

export function subscribeTheme(listener: () => void) {
  ensureMedia();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

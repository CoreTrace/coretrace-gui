import { language, msg } from "./i18n";
export function isLocalSource(path: string): boolean {
  return /\.(c|cc|cpp|cxx|c\+\+|h|hh|hpp|hxx)$/i.test(path);
}

export function downloadSize(bytes: number): string {
  return msg("{0} Mo", Math.ceil(bytes / 1_000_000).toLocaleString(language()));
}

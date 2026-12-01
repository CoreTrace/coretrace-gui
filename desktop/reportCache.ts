import type { Finding } from "./types";

const REPORT_CACHE_BYTES = 16 * 1024 * 1024;

export class ReportCache {
  private entries = new Map<string, { bytes: number; findings: Finding[] }>();
  private bytes = 0;

  constructor(private readonly capacity = REPORT_CACHE_BYTES) {}

  get(key: string): Finding[] | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.findings;
  }

  put(key: string, findings: Finding[], raw: string) {
    // Budget UTF-16 strings conservatively and allow for per-finding objects.
    const bytes = 256 + key.length * 2 + raw.length * 2 + findings.length * 256;
    const previous = this.entries.get(key);
    if (previous) {
      this.bytes -= previous.bytes;
      this.entries.delete(key);
    }
    if (bytes > this.capacity) return;
    for (const [oldKey, entry] of this.entries) {
      if (this.bytes + bytes <= this.capacity) break;
      this.bytes -= entry.bytes;
      this.entries.delete(oldKey);
    }
    this.entries.set(key, { bytes, findings });
    this.bytes += bytes;
  }
}

import { msg } from "./i18n";
import { parseFindings } from "./model";
import type { Finding } from "./types";

export type ParseRequest = {
  id: number;
  text: string;
  tool: string | undefined;
  origin: "local" | "cloud";
  prefix: string;
};
export type ParseResponse = { id: number } & (
  { findings: Finding[] } | { error: string }
);

export class ReportParser {
  private worker: Worker | undefined;
  private sequence = 0;
  private pending = new Map<
    number,
    {
      resolve: (findings: Finding[]) => void;
      reject: (error: Error) => void;
    }
  >();

  async parse(
    text: string,
    tool: string | undefined,
    origin: "local" | "cloud",
    prefix = "",
  ): Promise<Finding[]> {
    if (typeof Worker === "undefined") {
      return Promise.resolve().then(() =>
        parseFindings(text, tool, origin).map((finding, i) => ({
          ...finding,
          id: `${prefix}/${i}`,
        })),
      );
    }
    if (!this.worker) {
      this.worker = new Worker(
        new URL("./reportParser.worker.ts", import.meta.url),
        { type: "module" },
      );
      this.worker.onmessage = ({ data }: MessageEvent<ParseResponse>) => {
        const request = this.pending.get(data.id);
        this.pending.delete(data.id);
        if ("error" in data) request?.reject(new Error(msg(data.error)));
        else request?.resolve(data.findings);
      };
      this.worker.onerror = () =>
        this.reset(
          new Error(msg("Le lecteur de rapports n’a pas pu démarrer.")),
        );
    }
    const worker = this.worker;
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        worker.postMessage({
          id,
          text,
          tool,
          origin,
          prefix,
        } satisfies ParseRequest);
      } catch (e) {
        this.pending.delete(id);
        reject(e);
      }
    });
  }

  reset(reason = new Error(msg("Lecture du rapport interrompue."))) {
    this.worker?.terminate();
    this.worker = undefined;
    for (const request of this.pending.values()) request.reject(reason);
    this.pending.clear();
  }
}

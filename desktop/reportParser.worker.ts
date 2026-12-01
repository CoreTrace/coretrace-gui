import { parseFindings } from "./parseFindings";
import type { ParseRequest, ParseResponse } from "./reportParser";

self.onmessage = ({ data }: MessageEvent<ParseRequest>) => {
  const { id, text, tool, origin, prefix } = data;
  try {
    const findings = parseFindings(text, tool, origin).map((finding, i) => ({
      ...finding,
      id: `${prefix}/${i}`,
    }));
    self.postMessage({ id, findings } satisfies ParseResponse);
  } catch (e) {
    self.postMessage({
      id,
      error: e instanceof Error ? e.message : String(e),
    } satisfies ParseResponse);
  }
};

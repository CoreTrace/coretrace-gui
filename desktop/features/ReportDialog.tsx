import { Send } from "lucide-react";
import { version } from "../../package.json";
import { useEffect, useMemo, useState } from "react";
import { desktop, errorMessage } from "../bridge";
import { Dialog } from "../components/Dialog";
import type { LocalResult } from "../types";

/** What the platform accepts: log plus files. */
const CAP = 2 * 1024 * 1024;
const LOG_LIMIT = 512 * 1024;
const encoder = new TextEncoder();

const receipts = new Map<string, string>();
function readReceipt(key: string) {
  try {
    return receipts.get(key) ?? localStorage.getItem(key);
  } catch {
    return receipts.get(key);
  }
}

/** The tools ctrace said did not complete, from its own summary lines. */
export function failedTools(output: string): string[] {
  const tools: string[] = [];
  for (const line of output.split("\n")) {
    const m = /== CoreTrace == \[WARN\] \(([^)]+)\)/.exec(line);
    if (m && !tools.includes(m[1])) tools.push(m[1]);
  }
  return tools.length ? tools : ["ctrace"];
}

/** The first line that reads like the reason; tells one failure from another. */
function signature(output: string): string {
  const line =
    output
      .split("\n")
      .map((l) => l.trim())
      .find((l) => /error|failed|not found|cannot/i.test(l)) ?? "";
  return line.slice(0, 200);
}

/** Head and tail past the limit: the start says what ran, the end how it ended. */
export function truncate(log: string): string {
  const bytes = encoder.encode(log);
  if (bytes.length <= LOG_LIMIT) return log;
  const marker = "\n[… journal tronqué …]\n";
  const half = Math.floor((LOG_LIMIT - encoder.encode(marker).length) / 2);
  let head = half,
    tail = bytes.length - half;
  while ((bytes[head] & 0xc0) === 0x80) head--;
  while ((bytes[tail] & 0xc0) === 0x80) tail++;
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  return (
    decoder.decode(bytes.subarray(0, head)) +
    marker +
    decoder.decode(bytes.subarray(tail))
  );
}

function kilobytes(n: number): string {
  return n < 1024 ? `${n} o` : `${Math.round(n / 1024)} Ko`;
}

/**
 * Asks what the team needs to reproduce a failed tool, says plainly what will
 * be sent and that it stays private, and sends it. One report per run: the
 * caller disables the way in once `onSent` has fired.
 */
export function ReportDialog({
  workspaceId,
  local,
  onClose,
  onSent,
}: {
  workspaceId: string;
  local: LocalResult;
  onClose: () => void;
  onSent: (id: string) => void;
}) {
  const output = `${local.stdout}\n${local.stderr}`;
  const log = useMemo(() => truncate(output), [output]);
  const tools = useMemo(() => failedTools(output), [output]);
  const [files, setFiles] = useState<{ name: string; content: string }[]>([]);
  const [ticked, setTicked] = useState<Record<string, boolean>>({});
  const [os, setOs] = useState("");
  const [libraries, setLibraries] = useState("");
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [fileWarnings, setFileWarnings] = useState<string[]>([]);
  const receiptKey = "coretrace:support-receipt:" + local.runId;
  const [receipt, setReceipt] = useState(() => readReceipt(receiptKey));
  useEffect(() => {
    let live = true;
    async function load() {
      const [system, candidates] = await Promise.all([
        desktop.supportOs(),
        desktop.supportCandidates(workspaceId),
      ]);
      const loaded = await Promise.allSettled(
        candidates.map(async ({ name }) => ({
          name,
          content: await desktop.supportReadFile(workspaceId, name),
        })),
      );
      if (!live) return;
      const available = loaded.flatMap((r) =>
        r.status === "fulfilled" ? [r.value] : [],
      );
      setFiles(available);
      setTicked(Object.fromEntries(available.map((f) => [f.name, true])));
      setFileWarnings(
        loaded.flatMap((r, i) =>
          r.status === "rejected"
            ? [candidates[i].name + " · " + errorMessage(r.reason)]
            : [],
        ),
      );
      setOs(system);
    }
    void load()
      .catch((e) => {
        if (live) setError(errorMessage(e));
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [workspaceId]);
  const payload = useMemo(
    () => ({
      tools,
      signature: signature(output),
      ctrace_version:
        /ctrace\D{0,12}(\d+\.\d+\.\d+)/.exec(local.stdout)?.[1] ?? "",
      desktop_version: version,
      os,
      libraries,
      log,
      files: files.filter((file) => ticked[file.name]),
    }),
    [tools, output, local.stdout, os, libraries, log, files, ticked],
  );
  const total = useMemo(
    () => encoder.encode(JSON.stringify(payload)).length,
    [payload],
  );
  const [previewOpen, setPreviewOpen] = useState(false);
  const preview = useMemo(
    () => (previewOpen ? JSON.stringify(payload, null, 2) : ""),
    [previewOpen, payload],
  );
  const logSize = useMemo(() => encoder.encode(log).length, [log]);
  const lines = useMemo(() => log.split("\n").length, [log]);
  async function addFile() {
    setLoading(true);
    try {
      const name = await desktop.supportChooseFile(workspaceId);
      if (!name) return;
      const content = await desktop.supportReadFile(workspaceId, name);
      setFiles((list) => [
        ...list.filter((f) => f.name !== name),
        { name, content },
      ]);
      setTicked((list) => ({ ...list, [name]: true }));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setLoading(false);
    }
  }
  async function send() {
    setSending(true);
    setError("");
    try {
      let id = readReceipt(receiptKey);
      if (!id) {
        id = await desktop.supportSend(payload);
        receipts.set(receiptKey, id);
        try {
          localStorage.setItem(receiptKey, id);
        } catch {
          /* The in-memory receipt still protects this session. */
        }
        setReceipt(id);
      }
      await desktop.supportMarkReported(workspaceId, local.runId);
      onSent(id);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setSending(false);
    }
  }
  return (
    <Dialog
      title="Signaler l’échec d’un outil"
      close={() => {
        if (!sending) onClose();
      }}
    >
      <p>
        Sera envoyé : le journal {log !== output ? "tronqué" : "complet"} de
        ctrace ({lines} lignes, {kilobytes(logSize)}), la version de ctrace,
        votre système et la version de CoreTrace Desktop. Outils concernés :{" "}
        <strong>{tools.join(", ")}</strong>.
      </p>
      <label>
        Quelles librairies utilisez-vous dans votre projet ?
        <textarea
          disabled={sending || !!receipt}
          rows={3}
          value={libraries}
          onChange={(e) => setLibraries(e.target.value)}
          placeholder="SDL2, libcurl, un allocateur maison…"
        />
      </label>
      <fieldset className="report-files">
        <legend>
          Fournissez votre Makefile / CMakeLists.txt / configuration de build
        </legend>
        {loading && <p role="status">Lecture des pièces jointes…</p>}
        {!loading && files.length === 0 && <p>Aucun fichier joint.</p>}
        {fileWarnings.map((warning) => (
          <p key={warning} className="notice">
            {warning}
          </p>
        ))}
        {files.map((file) => (
          <label key={file.name} className="checkbox">
            <input
              type="checkbox"
              checked={!!ticked[file.name]}
              disabled={sending || !!receipt}
              onChange={(e) =>
                setTicked({ ...ticked, [file.name]: e.target.checked })
              }
            />
            {file.name} · {kilobytes(encoder.encode(file.content).length)}
          </label>
        ))}
        <button
          type="button"
          disabled={sending || loading || !!receipt}
          onClick={() => void addFile()}
        >
          Ajouter un fichier…
        </button>
        <details onToggle={(event) => setPreviewOpen(event.currentTarget.open)}>
          <summary>Voir le contenu exact à envoyer</summary>
          {previewOpen && <pre>{preview}</pre>}
        </details>
        <p className={`small ${total > CAP ? "error" : "muted"}`}>
          Total : {kilobytes(total)} sur {kilobytes(CAP)}
          {total > CAP ? " — retirez une pièce jointe." : "."}
        </p>
      </fieldset>
      <p>
        <strong>
          Ces données restent privées. Nous les examinons uniquement pour
          améliorer et mettre à jour nos outils.
        </strong>
      </p>
      {receipt && (
        <p role="status">
          Rapport reçu · {receipt}. La confirmation locale peut être réessayée.
        </p>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <footer>
        <button disabled={sending} onClick={onClose}>
          Fermer
        </button>
        <button
          className="primary"
          disabled={sending || (!receipt && (loading || !os || total > CAP))}
          onClick={() => void send()}
        >
          <Send size={15} />{" "}
          {receipt ? "Enregistrer le reçu" : sending ? "Envoi…" : "Envoyer"}
        </button>
      </footer>
    </Dialog>
  );
}

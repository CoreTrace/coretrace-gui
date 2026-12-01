import { msg } from "../i18n";
import { planFor } from "../cloudTools";
import { useEffect, useState } from "react";
import {
  buildConfigPayload,
  schemaFields,
  type ConfigPayload,
  type ConfigState,
} from "../toolOptions";
import { hasOptionErrors, ToolOptionsEditor } from "./ToolOptionsEditor";
import {
  desktop,
  errorMessage,
  type AnalyserStatus,
  type LocalToolCapabilities,
  type LocalToolOverrides,
} from "../bridge";
import { ToolCoverage } from "../components/ToolCoverage";
import { Dialog } from "../components/Dialog";
import { downloadSize } from "../launch";
import type { Plan, Tool, ToolStatus, Workspace } from "../types";
import { CloudToolPicker, useToolSelection } from "./CloudToolPicker";

const LOCAL_STACK = "stack-analyzer";
const localStackFields = () =>
  schemaFields(
    {
      properties: {
        stackLimit: {
          type: "integer",
          minimum: 1,
          maximum: Number.MAX_SAFE_INTEGER,
        },
        smtTimeoutMs: { type: "integer", minimum: 1, maximum: 4_294_967_295 },
      },
    },
    {
      stackLimit: {
        label: msg("Limite de pile"),
        unit: msg("octets"),
        group: "Stack Analyzer",
        order: 0,
      },
      smtTimeoutMs: {
        label: msg("Délai SMT"),
        unit: "ms",
        group: "Stack Analyzer",
        advanced: true,
        order: 1,
      },
    },
  );

export type LaunchOptions = {
  cloud?: ConfigPayload;
  local?: LocalToolOverrides;
};

export type LaunchTarget = { workspace: Workspace; file?: string };

export function AnalysisLaunch({
  launch,
  analyserInfo,
  analyserError,
  installing,
  preparing,
  dirty,
  fileDirty,
  org,
  cloudTools = [],
  cloudPlans = [],
  cloudScope,
  cloudEntitlements,
  launchError,
  runAnalysis,
  refreshAnalyser,
  chooseLocalAnalyser,
  cancelInstall,
  close,
  chooseFolder,
  signIn,
}: {
  launch: LaunchTarget;
  analyserInfo: AnalyserStatus | null;
  analyserError: string;
  installing: boolean;
  preparing: boolean;
  dirty: boolean;
  fileDirty: boolean;
  org?: string;
  /** The organisation's catalogue, from `GET /v1/tools`. */
  cloudTools?: Tool[];
  /** Every plan, cheapest first, from `GET /v1/plans`. */
  cloudPlans?: Plan[];
  cloudScope?: string;
  cloudEntitlements?: string[];
  launchError: string;
  runAnalysis: (
    mode: "local" | "cloud",
    file?: string,
    tools?: string[],
    options?: LaunchOptions,
  ) => Promise<void>;
  refreshAnalyser: () => Promise<void>;
  chooseLocalAnalyser: () => Promise<void>;
  cancelInstall: () => void;
  close: () => void;
  chooseFolder: () => void;
  signIn?: () => void;
}) {
  const localAvailable = !!(
    analyserInfo?.path ||
    analyserInfo?.available ||
    installing
  );
  const analyserPath = analyserInfo?.path;
  const [capability, setCapability] = useState<{
    path: string;
    settings?: LocalToolCapabilities;
    error?: string;
  }>();
  useEffect(() => {
    if (!analyserPath) return;
    let active = true;
    void Promise.resolve()
      .then(() => desktop.localToolCapabilities())
      .then(
        (settings) => {
          if (active) setCapability({ path: analyserPath, settings });
        },
        (e) => {
          if (active)
            setCapability({ path: analyserPath, error: errorMessage(e) });
        },
      );
    return () => {
      active = false;
    };
  }, [analyserPath, analyserInfo?.installedVersion]);
  const detected = capability?.path === analyserPath ? capability : undefined;
  const supported = detected?.settings;
  const localFields = supported
    ? localStackFields().filter(
        (field) => supported[field.name as "stackLimit" | "smtTimeoutMs"],
      )
    : [];
  const localTools =
    localFields.length && supported?.version
      ? [{ id: LOCAL_STACK, version: supported.version, fields: localFields }]
      : [];
  const [localDraft, setLocalDraft] = useState<{
    path?: string | null;
    settings: ConfigState;
  }>();
  const localSettings =
    localDraft?.path === analyserPath ? (localDraft?.settings ?? {}) : {};
  const runLocal = (file?: string) => {
    const values = localFields.map(
      (field) =>
        [field.name, localSettings[LOCAL_STACK]?.[field.name]] as const,
    );
    const overrides = Object.fromEntries(
      values.filter(([, value]) => typeof value === "number"),
    );
    if (Object.keys(overrides).length)
      void runAnalysis("local", file, undefined, { local: overrides });
    else if (file) void runAnalysis("local", file);
    else void runAnalysis("local");
  };
  const localDisabled =
    preparing ||
    !!analyserInfo?.prerequisite ||
    hasOptionErrors(localTools, localSettings);
  const selection = useToolSelection(launch.workspace, cloudTools, cloudScope);
  const configScope = JSON.stringify([
    cloudScope,
    launch.workspace.path,
    cloudEntitlements,
  ]);
  const [cloudDraft, setCloudDraft] = useState<{
    scope: string;
    settings: ConfigState;
  }>();
  const cloudSettings =
    cloudDraft?.scope === configScope ? cloudDraft.settings : {};
  const configurable = cloudTools
    .filter((tool) => tool.entitled && selection.selected.includes(tool.id))
    .map((tool) => ({
      id: tool.id,
      version: tool.version,
      fields: schemaFields(tool.config_schema, tool.config_ui).map((field) => {
        if (
          !field.requiresEntitlement ||
          cloudEntitlements?.includes(field.requiresEntitlement) ||
          cloudTools.some(
            ({ entitled, required_entitlement }) =>
              entitled && required_entitlement === field.requiresEntitlement,
          )
        )
          return field;
        const plan = planFor(field.requiresEntitlement, cloudPlans);
        return {
          ...field,
          locked: plan
            ? msg("Inclus dans l’offre {0}", plan)
            : cloudEntitlements
              ? msg("Indisponible dans votre offre")
              : msg("Droits de l’organisation non vérifiés"),
        };
      }),
    }))
    .filter((tool) => tool.fields.length > 0);
  const cloudConfig = buildConfigPayload(configurable, cloudSettings);
  // Left as it was, the platform decides, as it always has, even when nothing
  // was preselected. Emptied by the reader, it is a run of no tools: no run.
  const nothingChosen = selection.edited && selection.selected.length === 0;
  return (
    <Dialog title={msg("Analyser {0} ?", launch.workspace.name)} close={close}>
      <dl className="launch-target">
        <div>
          <dt>{msg("Projet")}</dt>
          <dd className="path-value">{launch.workspace.path}</dd>
        </div>
        <div>
          <dt>{msg("Périmètre")}</dt>
          <dd>
            {msg("Dossier entier")}
            {launch.file && (
              <>
                {msg(", ou ")}
                <code>{launch.file}</code>
                {msg(" pour une analyse locale")}
              </>
            )}
          </dd>
        </div>
      </dl>
      <section className="launch-options">
        <div>
          <h3>{msg("Sur cette machine")}</h3>
          <p>
            {msg(
              "Les fichiers restent sur cette machine. Aucun CTU n’est utilisé.",
            )}
          </p>
          {analyserInfo?.path ? (
            <p className="muted">
              {msg("Analyseur ")}
              {analyserInfo.installedVersion ?? msg("choisi manuellement")}
            </p>
          ) : installing ? (
            <p role="status">{msg("Préparation de l’analyseur CoreTrace…")}</p>
          ) : analyserInfo?.available ? (
            <p>
              {msg(
                "Pour analyser sur cette machine, CoreTrace doit télécharger son analyseur officiel. ",
              )}
              {analyserInfo.available.version} ·{" "}
              {downloadSize(analyserInfo.available.bytes)}
            </p>
          ) : analyserInfo ? (
            <p>
              {msg(
                "Aucun téléchargement officiel compatible. Choisissez un exécutable ctrace installé.",
              )}
            </p>
          ) : (
            <p role="status">
              {analyserError || msg("Vérification de l’analyseur…")}
            </p>
          )}
          {installing &&
            analyserInfo?.available &&
            analyserInfo.received != null && (
              <div role="status">
                <p>
                  {analyserInfo.received === analyserInfo.available.bytes
                    ? msg("Vérification et installation…")
                    : msg("Téléchargement de l’analyseur…")}
                </p>
                <progress
                  aria-label={msg("Téléchargement de l’analyseur")}
                  value={analyserInfo.received ?? 0}
                  max={analyserInfo.available.bytes}
                />
              </div>
            )}
          {installing && (
            <button onClick={cancelInstall}>
              {msg("Annuler le téléchargement")}
            </button>
          )}
          {analyserInfo?.prerequisite && (
            <div>
              <p role="alert">{errorMessage(analyserInfo.prerequisite)}</p>
              <button
                disabled={preparing}
                onClick={() => void refreshAnalyser()}
              >
                {msg("Vérifier les prérequis")}
              </button>
            </div>
          )}
          {analyserInfo?.managedError && (
            <p role="alert">{errorMessage(analyserInfo.managedError)}</p>
          )}
          <ToolCoverage analyser={analyserInfo?.path ?? ""} />
          <ToolOptionsEditor
            tools={localTools}
            state={localSettings}
            change={(settings) =>
              setLocalDraft({ path: analyserPath, settings })
            }
            disabled={preparing}
          />
          {detected?.error && (
            <p className="muted small">
              {msg("Options locales indisponibles · ")}
              {detected.error}
            </p>
          )}
          {supported && !localTools.length && (
            <p className="muted small">
              {msg(
                "Aucun paramètre de pile compatible avec cet analyseur et cette configuration.",
              )}
            </p>
          )}
          {dirty && (
            <p>
              {msg(
                "Les modifications du fichier ou du dossier analysé seront enregistrées avant le lancement.",
              )}
            </p>
          )}
          {localAvailable && (
            <div className="inline">
              <button
                className="primary"
                disabled={localDisabled}
                onClick={() => runLocal()}
              >
                {analyserInfo?.path
                  ? dirty
                    ? msg("Enregistrer et analyser le dossier")
                    : msg("Analyser le dossier")
                  : installing
                    ? msg("Analyser après la préparation")
                    : msg("Télécharger et analyser le dossier")}
              </button>
              {launch.file && (
                <button
                  disabled={localDisabled}
                  onClick={() => runLocal(launch.file)}
                >
                  {analyserInfo?.path
                    ? fileDirty
                      ? msg("Enregistrer et analyser")
                      : msg("Analyser")
                    : msg("Télécharger et analyser")}{" "}
                  {launch.file}
                </button>
              )}
            </div>
          )}
          {!analyserInfo?.path && !installing && (
            <button
              disabled={preparing}
              onClick={() => void chooseLocalAnalyser()}
            >
              {msg("Choisir ctrace")}
            </button>
          )}
          {analyserError && (
            <button disabled={preparing} onClick={() => void refreshAnalyser()}>
              {msg("Vérifier à nouveau")}
            </button>
          )}
        </div>
        <div>
          <h3>{msg("Dans le cloud")}</h3>
          <p>
            {msg(
              "Les fichiers du dossier, hors fichiers masqués et certains identifiants, sont envoyés à CoreTrace Cloud avant le calcul du devis. Vous confirmez les CTU avant le lancement.",
            )}
          </p>
          {org ? (
            <>
              <CloudToolPicker
                tools={cloudTools}
                plans={cloudPlans}
                selection={selection}
                disabled={preparing}
              />
              <ToolOptionsEditor
                key={configScope}
                tools={configurable}
                state={cloudSettings}
                change={(settings) =>
                  setCloudDraft({ scope: configScope, settings })
                }
                portable
                disabled={preparing}
              />
              <button
                disabled={
                  preparing ||
                  nothingChosen ||
                  hasOptionErrors(configurable, cloudSettings)
                }
                onClick={() =>
                  cloudConfig
                    ? void runAnalysis("cloud", undefined, selection.selected, {
                        cloud: cloudConfig,
                      })
                    : void runAnalysis("cloud", undefined, selection.request)
                }
              >
                {msg("Envoyer le dossier et calculer le devis · ")}
                {org}
              </button>
            </>
          ) : (
            <p className="muted">
              {msg("Une connexion et une organisation sont nécessaires.")}{" "}
              {signIn && (
                <button onClick={signIn}>
                  {msg("Se connecter à CoreTrace")}
                </button>
              )}
            </p>
          )}
        </div>
      </section>
      {launchError && (
        <p className="error" role="alert">
          {launchError}
        </p>
      )}
      <footer>
        <button disabled={preparing} onClick={close}>
          {msg("Annuler")}
        </button>
        <button disabled={preparing} onClick={chooseFolder}>
          {msg("Ouvrir un autre dossier")}
        </button>
      </footer>
    </Dialog>
  );
}

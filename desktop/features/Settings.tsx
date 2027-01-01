import { displayPath } from "../pathLabels";
import { msg, LANGUAGES, setLanguage, type Language } from "../i18n";
import { type ThemePreference } from "../theme";
import { useLanguage } from "../useLanguage";
import { useTheme } from "../useTheme";
import {
  ArrowUpRight,
  Github,
  Info,
  LogOut,
  Settings2,
  Users,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  desktop,
  errorMessage,
  native,
  type AnalysisOptions,
  type AnalyserStatus,
} from "../bridge";
import { ToolCoverage, invalidateCoverage } from "../components/ToolCoverage";
import { downloadSize } from "../launch";
import type { CloudModel } from "../useCloud";
import { roleLabel } from "../model";
import type { Me, Member } from "../types";
import { version } from "../../package.json";

function CloudUploadSettings() {
  const [saved, setSaved] = useState<string | null>(null);
  const [rules, setRules] = useState("");
  const [saving, setSaving] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    let active = true;
    void desktop.cloudUploadIgnoreRules().then(
      (value) => {
        if (active) {
          setSaved(value);
          setRules(value);
        }
      },
      (reason) => {
        if (active) setError(reason);
      },
    );
    return () => {
      active = false;
    };
  }, []);

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      await desktop.saveCloudUploadIgnoreRules(rules);
      setSaved(rules);
      setConfirmed(true);
    } catch (reason) {
      setError(reason);
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="panel cloud-upload-settings">
      <h2>{msg("Envoi de dossiers vers le cloud")}</h2>
      <p>
        {msg(
          "Les règles s’appliquent aux futurs envois de dossiers depuis CoreTrace Desktop, pour tous les projets.",
        )}
      </p>
      <label htmlFor="cloud-upload-ignore-rules">
        {msg("Fichiers et dossiers à ignorer")}
      </label>
      <p id="cloud-upload-ignore-hint" className="muted small">
        {msg(
          "Saisissez un chemin relatif à la racine du dossier sélectionné par ligne. Ajoutez / pour exclure tout un dossier. Les motifs comme **/*.png et les séparateurs Windows sont acceptés.",
        )}
      </p>
      <textarea
        id="cloud-upload-ignore-rules"
        aria-describedby="cloud-upload-ignore-hint"
        disabled={saved === null || saving}
        onChange={(event) => {
          setRules(event.target.value);
          setConfirmed(false);
          setError(null);
        }}
        placeholder={"assets/logo.png\nsrc/generated/\n**/*.tmp"}
        rows={5}
        spellCheck={false}
        value={rules}
      />
      {error !== null && (
        <p className="error" role="alert">
          {errorMessage(error)}
        </p>
      )}
      <div className="inline">
        <button
          disabled={saved === null || saved === rules || saving}
          onClick={() => void save()}
        >
          {msg("Enregistrer les règles")}
        </button>
        {confirmed && (
          <span className="muted small" role="status">
            {msg("Règles enregistrées.")}
          </span>
        )}
      </div>
    </section>
  );
}

export function Settings({
  cloud,
  analyser,
  setAnalyser,
  analyserInfo,
  installing,
  installAnalyser,
  prepareAnalyser,
  login,
  notify,
}: {
  cloud: CloudModel;
  analyser: string;
  setAnalyser: (value: string) => void;
  analyserInfo?: AnalyserStatus | null;
  installing?: boolean;
  installAnalyser?: (version: string) => Promise<string>;
  prepareAnalyser?: () => Promise<string | null>;
  login: () => void;
  notify: (message: string) => void;
}) {
  const selectedLanguage = useLanguage();
  const { preference, setPreference } = useTheme();
  const [installError, setInstallError] = useState("");
  const [members, setMembers] = useState<Member[]>([]);
  const [connectingGitHub, setConnectingGitHub] = useState(false);
  const [cloneLocation, setCloneLocation] = useState("");
  const githubConnected =
    cloud.me?.identities?.includes("https://github.com") ?? false;

  const [linkError, setLinkError] = useState("");
  const acceptLink = useRef(cloud.acceptGitHubLink);
  acceptLink.current = cloud.acceptGitHubLink;
  const hasAccount = !!cloud.me;
  useEffect(() => {
    if (!hasAccount) setConnectingGitHub(false);
  }, [hasAccount]);
  useEffect(() => {
    if (!connectingGitHub || !hasAccount || githubConnected) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const deadline = setTimeout(
      () =>
        fail(
          msg(
            "La connexion GitHub n’a pas été confirmée. Vérifiez votre navigateur puis réessayez.",
          ),
        ),
      120_000,
    );
    const fail = (error: unknown) => {
      if (!active) return;
      active = false;
      clearTimeout(timer);
      clearTimeout(deadline);
      setLinkError(errorMessage(error));
      setConnectingGitHub(false);
    };
    const poll = async () => {
      try {
        const identity = await desktop.readCloud<Me>("me");
        if (!active) return;
        if (identity.identities?.includes("https://github.com")) {
          setConnectingGitHub(false);
          acceptLink.current(identity);
        } else timer = setTimeout(poll, 2000);
      } catch (e) {
        fail(e);
      }
    };
    void desktop
      .connectGitHub()
      .then(() => {
        if (active) timer = setTimeout(poll, 2000);
      })
      .catch(fail);
    return () => {
      active = false;
      clearTimeout(timer);
      clearTimeout(deadline);
    };
  }, [connectingGitHub, hasAccount, githubConnected]);
  const [memberError, setMemberError] = useState("");
  const changedOptions = (next: AnalysisOptions) => {
    invalidateCoverage();
    setOptions(next);
  };
  const [options, setOptions] = useState<AnalysisOptions>({
    config: null,
    compileCommands: null,
  });
  useEffect(() => {
    if (native)
      void desktop
        .cloneLocation()
        .then(setCloneLocation)
        .catch(() => setCloneLocation(""));
  }, []);
  useEffect(() => {
    if (native)
      void desktop
        .analysisOptions()
        .then(setOptions)
        .catch((e) => notify(errorMessage(e)));
  }, [notify]);
  useEffect(() => {
    let active = true;
    setMembers([]);
    setMemberError("");
    if (cloud.org)
      void desktop
        .readCloud<Member[]>("members", cloud.org)
        .then((rows) => {
          if (active) setMembers(rows);
        })
        .catch((e) => {
          if (active) setMemberError(errorMessage(e));
        });
    return () => {
      active = false;
    };
  }, [cloud.org]);
  return (
    <div className="page settings">
      <div className="eyebrow">{msg("VOTRE CONFIGURATION")}</div>
      <h1>{msg("Paramètres")}</h1>
      <section className="panel setting-row">
        <label htmlFor="interface-language">
          {msg("Langue de l’interface")}
        </label>
        <select
          id="interface-language"
          value={selectedLanguage}
          onChange={(event) => setLanguage(event.target.value as Language)}
        >
          {Object.entries(LANGUAGES).map(([code, name]) => (
            <option key={code} value={code} lang={code}>
              {name}
            </option>
          ))}
        </select>
      </section>
      <section className="panel setting-row">
        <label htmlFor="interface-theme">{msg("Thème de l’interface")}</label>
        <select
          id="interface-theme"
          value={preference}
          onChange={(event) =>
            setPreference(event.target.value as ThemePreference)
          }
        >
          <option value="system">{msg("Système")}</option>
          <option value="light">{msg("Clair")}</option>
          <option value="dark">{msg("Sombre")}</option>
        </select>
      </section>
      <section className="panel">
        <h2>{msg("Compte CoreTrace")}</h2>
        <div className="setting-row">
          <div>
            {/* The platform names only API keys, so a signed-in human has no
                principal name; the e-mail is the identity to show. */}
            <strong>
              {cloud.me
                ? cloud.me.principal.name ||
                  cloud.me.email ||
                  msg("Compte connecté")
                : msg("Non connecté")}
            </strong>
            <p className="muted">
              {cloud.me
                ? cloud.me.orgs.length > 0
                  ? cloud.me.orgs.map((o) => o.slug).join(", ")
                  : msg("Aucune organisation")
                : msg("Connectez-vous pour retrouver vos organisations.")}
            </p>
          </div>
          {cloud.me ? (
            <button
              onClick={() =>
                void cloud.signOut().catch((e) => notify(errorMessage(e)))
              }
            >
              <LogOut size={15} />
              {msg("Se déconnecter")}
            </button>
          ) : (
            <button onClick={login}>{msg("Se connecter")}</button>
          )}
        </div>
        {cloud.me && (
          <div className="setting-row">
            <div>
              <strong>{msg("Compte GitHub")}</strong>
              <p className="muted">
                {githubConnected
                  ? msg(
                      "CoreTrace retrouve les dépôts où l’application est déjà installée.",
                    )
                  : msg(
                      "Connectez GitHub pour retrouver vos dépôts sans réinstaller l’application.",
                    )}
              </p>
            </div>
            {githubConnected ? (
              <span className="pill connected">
                <Github size={15} />
                {msg("GitHub connecté")}
              </span>
            ) : (
              <button
                className="pill"
                disabled={connectingGitHub}
                onClick={() => {
                  setLinkError("");
                  setConnectingGitHub(true);
                }}
              >
                <Github size={15} />
                {connectingGitHub
                  ? msg("Terminez dans le navigateur…")
                  : msg("Connecter GitHub")}
              </button>
            )}
          </div>
        )}
        {connectingGitHub && !githubConnected && (
          <button onClick={() => setConnectingGitHub(false)}>
            {msg("Annuler la connexion GitHub")}
          </button>
        )}
        {linkError && (
          <p className="error" role="alert">
            {linkError}
          </p>
        )}
        <p className="muted small">
          {msg("Plateforme : ")}
          {cloud.baseUrl || msg("Chargement…")}
        </p>
        {cloneLocation && (
          <p className="muted small">
            {msg("Dépôts clonés dans : ")}
            <code>{displayPath(cloneLocation)}</code>
          </p>
        )}
        <button
          onClick={() =>
            void desktop
              .openAccount("settings")
              .catch((e) => notify(errorMessage(e)))
          }
        >
          {msg("Gérer mon compte sur le web ")}
          <ArrowUpRight size={14} />
        </button>
      </section>
      {native && <CloudUploadSettings />}
      <section className="panel">
        <div className="inline">
          <Settings2 size={19} />
          <h2>{msg("Analyseur local")}</h2>
        </div>
        <p>
          {analyserInfo?.installedVersion
            ? msg(
                "Analyseur officiel géré par CoreTrace · {0}",
                analyserInfo.installedVersion,
              )
            : analyser
              ? msg("Analyseur choisi manuellement.")
              : msg(
                  "Pour analyser sur cette machine, CoreTrace doit télécharger son analyseur officiel ou utiliser un exécutable déjà installé.",
                )}
        </p>
        <div className="setting-row">
          <code className="path-value">
            {displayPath(analyser) || msg("Aucun exécutable sélectionné")}
          </code>
          <button
            disabled={installing}
            onClick={() =>
              void desktop
                .chooseAnalyser()
                .then((path) => {
                  if (path) {
                    setAnalyser(path);
                    void desktop.analysisOptions().then(setOptions);
                  }
                })
                .catch((e) => notify(errorMessage(e)))
            }
          >
            {msg("Choisir ctrace")}
          </button>
        </div>
        <p className="muted small">
          {msg("Le choix est conservé d’une session à l’autre.")}
        </p>
        {analyserInfo?.available &&
          (!analyserInfo.path ||
            (analyserInfo.installedVersion &&
              analyserInfo.installedVersion !==
                analyserInfo.available.version)) && (
            <div className="setting-row">
              <span>
                {msg("Version officielle ")}
                {analyserInfo.available.version} ·{" "}
                {downloadSize(analyserInfo.available.bytes)}
                {msg(" · Aucun redémarrage")}
              </span>
              <button
                disabled={installing}
                onClick={() => {
                  setInstallError("");
                  void installAnalyser?.(analyserInfo.available!.version)
                    .then(() => desktop.analysisOptions())
                    .then(setOptions)
                    .catch((e) => setInstallError(errorMessage(e)));
                }}
              >
                {analyserInfo.path
                  ? msg("Mettre à jour")
                  : msg("Télécharger l’analyseur")}
              </button>
            </div>
          )}
        {analyserInfo &&
          analyserInfo.received !== null &&
          analyserInfo.available && (
            <div className="setting-row">
              <progress
                aria-label={msg("Téléchargement de l’analyseur")}
                value={analyserInfo.received}
                max={analyserInfo.available.bytes}
              />
              <button
                onClick={() =>
                  void desktop
                    .cancelAnalyserInstall()
                    .catch((e) => setInstallError(errorMessage(e)))
                }
              >
                {msg("Annuler le téléchargement")}
              </button>
            </div>
          )}
        {analyserInfo?.prerequisite && (
          <p role="alert">{errorMessage(analyserInfo.prerequisite)}</p>
        )}
        {analyserInfo?.managedError && (
          <div className="setting-row">
            <p role="alert">{errorMessage(analyserInfo.managedError)}</p>
            <button
              disabled={installing}
              onClick={() => void prepareAnalyser?.().catch(() => {})}
            >
              {msg("Réessayer la préparation")}
            </button>
          </div>
        )}
        {installError && (
          <p className="error" role="alert">
            {installError}
          </p>
        )}
        <ToolCoverage analyser={analyser} />
        {(
          [
            [
              "config",
              msg("Configuration des outils"),
              msg("Choisir la configuration"),
              msg("Sans fichier, tous les outils statiques sont lancés."),
            ],
            [
              "compileCommands",
              msg("Compilation du projet"),
              msg("Choisir compile_commands.json"),
              msg(
                "Sans sélection, CoreTrace cherche une base contenant le fichier, puis en génère une minimale.",
              ),
            ],
          ] as const
        ).map(([kind, label, button, hint]) => (
          <div className="setting-row" key={kind}>
            <div>
              <strong>{label}</strong>
              <p className="path-value">
                {displayPath(options[kind] ?? "") ||
                  msg("Aucun fichier sélectionné")}
              </p>
              <p className="muted small">{hint}</p>
            </div>
            <div className="inline">
              <button
                onClick={() =>
                  void desktop
                    .chooseAnalysisFile(kind)
                    .then(changedOptions)
                    .catch((e) => notify(errorMessage(e)))
                }
              >
                {button}
              </button>
              {options[kind] && (
                <button
                  aria-label={msg("Retirer : {0}", label)}
                  onClick={() =>
                    void desktop
                      .chooseAnalysisFile(kind, true)
                      .then(changedOptions)
                      .catch((e) => notify(errorMessage(e)))
                  }
                >
                  {msg("Retirer")}
                </button>
              )}
            </div>
          </div>
        ))}
      </section>
      {cloud.me && (
        <section className="panel">
          <div className="inline">
            <Users size={19} />
            <h2>
              {msg("Membres de ")}
              {cloud.org}
            </h2>
          </div>
          {memberError && <p className="error">{memberError}</p>}
          {members.map((member) => (
            <div className="setting-row" key={member.user_id}>
              <code title={msg("Identifiant du membre sur la plateforme")}>
                {member.user_id}
              </code>
              <span className="badge">{roleLabel(member.role)}</span>
            </div>
          ))}
        </section>
      )}
      <section className="panel">
        <div className="inline">
          <Info size={19} />
          <h2>{msg("À propos")}</h2>
        </div>
        <div className="setting-row">
          <div>
            <strong>CoreTrace {version}</strong>
            <p className="muted">
              {msg(
                "Distribué sous licence Apache 2.0. Inclut des composants open source soumis à leurs propres licences.",
              )}
            </p>
          </div>
          <button
            onClick={() =>
              void desktop.openNotices().catch((e) => notify(errorMessage(e)))
            }
          >
            {msg("Licences open source ")}
            <ArrowUpRight size={14} />
          </button>
        </div>
      </section>
    </div>
  );
}

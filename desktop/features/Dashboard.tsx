import { displayPath } from "../pathLabels";
import { language, msg } from "../i18n";
import {
  ArrowRight,
  Building2,
  FolderOpen,
  GitBranch,
  ShieldCheck,
  Play,
  Sparkles,
} from "lucide-react";
import type { CloudModel, ResourceState } from "../useCloud";
import type { Job, LocalRun, Page, Workspace } from "../types";
import { JobOutcomeBadge, LocalOutcomeBadge } from "./RunOutcome";
import { accessLabel, billed, date, number, roleLabel, usage } from "../model";

export function CloudResourceNotice({
  state,
  label,
  retry,
}: {
  state?: ResourceState;
  label: string;
  retry: () => void;
}) {
  if (state?.error) {
    return (
      <div className="notice inline">
        <span role="alert">
          {label}
          {msg(" indisponible.")}{" "}
          {state.ready && msg("Les données précédentes restent affichées. ")}
          {state.error}
        </span>
        <button onClick={retry}>{msg("Réessayer")}</button>
      </div>
    );
  }
  if (!state || state.loading) {
    return (
      <p role="status" className="muted small">
        {state?.ready ? msg("Actualisation") : msg("Chargement")} · {label}
      </p>
    );
  }
  return null;
}

export function JobHistory({
  cloud,
  jobs,
  select,
  clearFilter,
}: {
  cloud: CloudModel;
  jobs: Job[];
  select: (job: Job) => void;
  clearFilter?: () => void;
}) {
  const state = cloud.states?.jobs;
  return (
    <>
      <CloudResourceNotice
        state={state}
        label="Historique cloud"
        retry={() => void cloud.refresh(["jobs"])}
      />
      {jobs.length > 0 ? (
        <JobRows jobs={jobs} select={select} />
      ) : (
        state?.ready &&
        !state.loading &&
        !state.error &&
        (clearFilter && cloud.jobs.length > 0 ? (
          <div className="empty">
            <p>{msg("Aucune analyse ne correspond aux filtres.")}</p>
            <button onClick={clearFilter}>{msg("Effacer les filtres")}</button>
          </div>
        ) : (
          <JobRows jobs={jobs} select={select} />
        ))
      )}
    </>
  );
}
export function JobRows({
  jobs,
  select,
}: {
  jobs: Job[];
  select: (job: Job) => void;
}) {
  if (!jobs.length)
    return (
      <div className="empty">
        <ShieldCheck size={26} />
        <p>{msg("Aucune analyse à afficher.")}</p>
        <span className="muted small">
          {msg("Vos prochains résultats apparaîtront ici.")}
        </span>
      </div>
    );
  return (
    <div className="job-rows">
      {jobs.map((job) => (
        <button className="job-row" key={job.id} onClick={() => select(job)}>
          <div className="job-symbol">
            <GitBranch size={17} />
          </div>
          <div className="grow">
            <strong>
              {job.source?.repo_full_name ??
                job.label ??
                msg("Sources importées")}
            </strong>
            <span className="muted small">
              {job.source?.ref ??
                job.source?.commit_sha?.slice(0, 8) ??
                msg("Analyse cloud")}{" "}
              · {date(job.created_at)}
            </span>
          </div>
          <JobOutcomeBadge job={job} />
          <span className="cost">{number(billed(job))} CTU</span>
          <ArrowRight size={15} />
        </button>
      ))}
    </div>
  );
}
export function Dashboard({
  cloud,
  workspace,
  navigate,
  openFolder,
  clone,
  analyse,
  login,
  selectJob,
  localHistory = [],
  openLocalRun,
}: {
  cloud: CloudModel;
  workspace: Workspace | null;
  navigate: (page: Page) => void;
  openFolder: () => void;
  clone: () => void;
  /** Starts an analysis of the open folder, or opens one when none is. */
  analyse: () => void;
  login: () => void;
  selectJob: (job: Job) => void;
  localHistory?: LocalRun[];
  openLocalRun?: (run: LocalRun) => void;
}) {
  const summary = cloud.limits ? usage(cloud.limits) : null;
  const allowance = summary?.allowance;
  const fraction =
    allowance && summary
      ? Math.min(100, (summary.remaining / allowance) * 100)
      : 0;
  const member = cloud.me?.orgs.find((o) => o.slug === cloud.org);
  return (
    <div className="page dashboard">
      <div className="eyebrow">
        <span className="status-dot" />
        {msg("VOTRE ESPACE DE TRAVAIL")}
      </div>
      <div className="hero">
        <div>
          <h1>
            {msg(
              "Bonjour{0}.",
              cloud.me?.principal.name ? `, ${cloud.me.principal.name}` : "",
            )}
            <br />
            <span>{msg("Que souhaitez-vous analyser ?")}</span>
          </h1>
          <p>
            {msg(
              "Ouvrez votre code. Lancez une analyse. Comprenez chaque résultat.",
            )}
          </p>
        </div>
        {workspace && (
          <button className="primary" onClick={analyse}>
            <Play size={16} />
            {msg("Analyser ")}
            {workspace.name}
          </button>
        )}
      </div>
      {cloud.me && cloud.org && (
        <>
          <div className="section-heading">
            <h2>{msg("Votre organisation")}</h2>
            <button
              className="text-button"
              onClick={() => navigate("settings")}
            >
              {cloud.org || msg("Choisir une organisation")}{" "}
              <ArrowRight size={14} />
            </button>
          </div>
          <CloudResourceNotice
            state={cloud.states?.limits}
            label="Quota"
            retry={() => void cloud.refresh(["limits"])}
          />
          <div className="metrics">
            <article>
              <span className="muted">{msg("CTU disponibles")}</span>
              <strong>{summary ? number(summary.remaining) : "—"}</strong>
              <div className="meter" aria-label={msg("Quota restant")}>
                <span style={{ width: `${fraction}%` }} />
              </div>
              <span className="small muted">
                {allowance != null
                  ? msg("sur {0} CTU pour cette période", number(allowance))
                  : msg("Allocation de période non communiquée")}
              </span>
            </article>
            <article>
              <span className="muted">{msg("Consommation de la période")}</span>
              <strong>
                {summary?.used != null ? number(summary.used) : "—"}{" "}
                <small>CTU</small>
              </strong>
              <span className="small muted">
                {cloud.limits
                  ? msg(
                      "Renouvellement le {0}",
                      new Date(cloud.limits.period_ends_at).toLocaleDateString(
                        language(),
                      ),
                    )
                  : msg("Connexion à la plateforme nécessaire")}
              </span>
            </article>
            <article>
              <span className="muted">{msg("Plan actuel")}</span>
              <strong className="plan-name">{cloud.limits?.plan ?? "—"}</strong>
              <span className="small muted">
                <Building2 size={13} />{" "}
                {member
                  ? `${roleLabel(member.role)} · ${accessLabel(member.access_state)}`
                  : msg("Aucune organisation sélectionnée")}
              </span>
            </article>
          </div>
          {summary &&
            allowance != null &&
            summary.remaining < allowance / 10 && (
              <div className="notice">
                {msg(
                  "Votre quota est presque épuisé. Consultez les limites de votre organisation avant de relancer une analyse.",
                )}
              </div>
            )}
        </>
      )}
      {!workspace && (
        <>
          <div className="action-grid">
            <button className="action-card" onClick={openFolder}>
              <span className="action-icon brand-accent">
                <FolderOpen size={23} />
              </span>
              <strong>{msg("Ouvrir un dossier")}</strong>
              <span>
                {msg("Travaillez sur votre code local dans l’IDE intégré.")}
              </span>
              <ArrowRight size={18} />
            </button>
            <button className="action-card" onClick={clone}>
              <span className="action-icon brand-accent">
                <GitBranch size={23} />
              </span>
              <strong>{msg("Cloner un dépôt GitHub")}</strong>
              <span>
                {msg(
                  "Copiez un dépôt sur cette machine pour l’ouvrir et l’analyser.",
                )}
              </span>
              <ArrowRight size={18} />
            </button>
            <button className="action-card" onClick={analyse}>
              <span className="action-icon brand-accent">
                <Sparkles size={23} />
              </span>
              <strong>{msg("Lancer une analyse")}</strong>
              <span>
                {msg(
                  "Analysez un dossier sur cette machine, sans compte CoreTrace.",
                )}
              </span>
              <ArrowRight size={18} />
            </button>
          </div>
        </>
      )}
      {workspace && (
        <button className="resume-card" onClick={() => navigate("workspace")}>
          <FolderOpen size={20} />
          <div className="grow">
            <strong>
              {msg("Reprendre ")}
              {workspace.name}
            </strong>
            <span className="muted small">{displayPath(workspace.path)}</span>
          </div>
          <ArrowRight size={18} />
        </button>
      )}
      {!cloud.me && (
        <div className="connection-banner">
          <div>
            <strong>{msg("Retrouvez votre espace CoreTrace")}</strong>
            <p>
              {msg(
                "Connectez-vous pour accéder aux organisations, aux quotas et aux analyses cloud.",
              )}
            </p>
          </div>
          <button onClick={login}>
            {msg("Se connecter ")}
            <ArrowRight size={15} />
          </button>
        </div>
      )}
      {workspace && localHistory.length > 0 && openLocalRun && (
        <section>
          <h2>
            {msg("Analyses sur cette machine · ")}
            {workspace.name}
          </h2>
          <div className="job-rows">
            {localHistory.slice(0, 5).map((run) => (
              <button
                key={run.id}
                className="job-row"
                onClick={() => openLocalRun(run)}
              >
                <strong>{displayPath(run.label)}</strong>
                <span>
                  {date(new Date(run.startedAt * 1000).toISOString())}
                </span>
                <LocalOutcomeBadge run={run} />
              </button>
            ))}
          </div>
        </section>
      )}
      {cloud.me && cloud.org && (
        <>
          <div className="section-heading">
            <div>
              <h2>{msg("Analyses récentes")}</h2>
              <p className="muted small">
                {msg("Les derniers résultats de l’organisation sélectionnée.")}
              </p>
            </div>
            <button
              className="text-button"
              onClick={() => navigate("analyses")}
            >
              {msg("Tout voir ")}
              <ArrowRight size={14} />
            </button>
          </div>
          <JobHistory
            cloud={cloud}
            jobs={cloud.jobs.slice(0, 10)}
            select={selectJob}
          />
        </>
      )}
    </div>
  );
}

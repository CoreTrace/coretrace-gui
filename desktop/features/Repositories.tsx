import { msg } from "../i18n";
import { ArrowUpRight, FolderGit2, GitBranch, Search } from "lucide-react";
import { desktop, errorMessage, native } from "../bridge";
import type { CloudModel } from "../useCloud";
import type { Repository } from "../types";
import { useEffect, useState } from "react";

/** Repository cards shown at once, and added per "Afficher plus". */
const PAGE = 6;

export function Repositories({
  cloud,
  clone,
  openCopy,
  analyse,
  notify,
}: {
  cloud: CloudModel;
  clone: (name?: string) => void;
  openCopy: (name: string) => void;
  analyse: (repo: Repository) => void;
  notify: (message: string) => void;
}) {
  const [search, setSearch] = useState("");
  // An organisation can have hundreds of repositories, and a wall of cards is
  // not a list anyone reads. Show a handful and let the reader ask for more.
  const [limit, setLimit] = useState(PAGE);
  // Which repositories are already on this machine: their card can say
  // "open" instead of promising a download that will not happen.
  const [cloned, setCloned] = useState<string[] | null>(null);
  const [inventoryError, setInventoryError] = useState("");
  const [inventoryAttempt, setInventoryAttempt] = useState(0);
  useEffect(() => {
    if (!native) return;
    let current = true;
    void desktop
      .clonedRepositories()
      .then((repos) => {
        if (current) setCloned(repos);
      })
      .catch((e) => {
        if (current) setInventoryError(errorMessage(e));
      });
    return () => {
      current = false;
    };
  }, [inventoryAttempt]);
  const needle = search.trim().toLowerCase();
  const matching = needle
    ? cloud.repositories.filter((r) =>
        r.full_name.toLowerCase().includes(needle),
      )
    : cloud.repositories;
  // A search looks through every repository, not only the ones on screen.
  const shown = matching.slice(0, limit);
  const remaining = matching.length - shown.length;
  return (
    <div className="page">
      <div className="page-heading">
        <div>
          <div className="eyebrow">{msg("CODE & SOURCES")}</div>
          <h1>{msg("Dépôts")}</h1>
          <p>
            {msg(
              "Retrouvez les dépôts de votre organisation ou clonez un projet GitHub.",
            )}
          </p>
        </div>
        <button className="primary" onClick={() => clone()}>
          <GitBranch size={16} />
          {msg("Cloner un dépôt")}
        </button>
      </div>
      <div className="section-heading">
        <h2>
          {msg("Dépôts connectés")}{" "}
          {cloud.org && <span className="muted">/ {cloud.org}</span>}
        </h2>
        <button
          onClick={() =>
            void desktop
              .openAccount("repositories")
              .catch((e) => notify(errorMessage(e)))
          }
        >
          {msg("Gérer les connexions ")}
          <ArrowUpRight size={14} />
        </button>
      </div>
      {native && inventoryError ? (
        <p role="alert">
          {msg("Impossible de vérifier les copies locales.")}{" "}
          <button
            onClick={() => {
              setInventoryError("");
              setInventoryAttempt((n) => n + 1);
            }}
          >
            {msg("Réessayer")}
          </button>
        </p>
      ) : native && cloned === null && cloud.repositories.length > 0 ? (
        <p role="status">{msg("Vérification des copies locales…")}</p>
      ) : null}
      {cloud.repositories.length > 0 && (
        <label className="search">
          <Search size={15} />
          <input
            aria-label={msg("Rechercher un dépôt")}
            placeholder={msg("Rechercher un dépôt…")}
            value={search}
            onChange={(e) => {
              setSearch(e.target.value);
              setLimit(PAGE);
            }}
          />
          <span className="muted small count">
            {search.trim()
              ? msg("{0} sur {1}", matching.length, cloud.repositories.length)
              : msg("{0} dépôts", cloud.repositories.length)}
          </span>
        </label>
      )}
      {search && (
        <button
          onClick={() => {
            setSearch("");
            setLimit(PAGE);
          }}
        >
          {msg("Effacer la recherche")}
        </button>
      )}
      {cloud.repositories.length && !matching.length ? (
        <p role="status">{msg("Aucun dépôt ne correspond à la recherche.")}</p>
      ) : null}
      {cloud.states?.repositories?.loading && (
        <p role="status">{msg("Chargement des dépôts…")}</p>
      )}
      {cloud.states?.repositories?.error && (
        <p className="notice" role="status">
          {msg("Liste de dépôts incomplète. ")}
          {cloud.states.repositories.error}
        </p>
      )}
      {cloud.repositories.length ? (
        <>
          <div className="repository-grid">
            {shown.map((repo) => (
              <article className="repository-card" key={repo.id}>
                <div className="inline">
                  <FolderGit2 size={22} />
                  <span className={`badge ${repo.enabled ? "clean" : ""}`}>
                    {repo.enabled
                      ? msg("Analyse activée")
                      : msg("Analyse désactivée")}
                  </span>
                </div>
                <h3>{repo.full_name}</h3>
                <p className="muted small">
                  <GitBranch size={13} /> {repo.default_branch}
                </p>
                <footer>
                  <button
                    title={
                      cloned?.includes(repo.full_name)
                        ? msg("Déjà cloné sur cette machine")
                        : msg(
                            "Ouvre une copie existante ou clone le dépôt sur cette machine",
                          )
                    }
                    onClick={() =>
                      cloned?.includes(repo.full_name)
                        ? openCopy(repo.full_name)
                        : clone(repo.full_name)
                    }
                  >
                    {cloned?.includes(repo.full_name)
                      ? msg("Ouvrir")
                      : cloned
                        ? msg("Cloner et ouvrir")
                        : msg("Ouvrir ou cloner")}
                  </button>
                  {repo.enabled ? (
                    <button className="primary" onClick={() => analyse(repo)}>
                      {msg("Analyser")}
                    </button>
                  ) : (
                    // Enabling happens on the web; a disabled button here only
                    // said no without saying where yes was.
                    <button
                      onClick={() =>
                        void desktop
                          .openAccount("repositories")
                          .catch((e) => notify(errorMessage(e)))
                      }
                    >
                      {msg("Activer sur le web ")}
                      <ArrowUpRight size={14} />
                    </button>
                  )}
                </footer>
              </article>
            ))}
          </div>
          {remaining > 0 && (
            <button
              className="show-more"
              onClick={() => setLimit((current) => current + PAGE)}
            >
              {msg("Afficher plus (")}
              {remaining}
              {msg(" restants)")}
            </button>
          )}
        </>
      ) : cloud.states?.repositories?.loading ||
        cloud.states?.repositories?.error ? null : (
        <div className="empty">
          <FolderGit2 size={36} />
          <h2>
            {cloud.me
              ? msg("Aucun dépôt GitHub connecté")
              : msg("Connectez votre compte CoreTrace")}
          </h2>
          <p>
            {msg(
              "La plateforme liste les dépôts autorisés par l’installation GitHub de votre organisation.",
            )}
          </p>
          <p className="small muted">
            {msg(
              "Le clonage manuel reste disponible sans connexion CoreTrace.",
            )}
          </p>
        </div>
      )}
    </div>
  );
}

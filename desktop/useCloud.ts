import { msg } from "./i18n";
import { useCallback, useEffect, useRef, useState } from "react";
import { desktop, errorMessage } from "./bridge";
import type {
  Installation,
  Job,
  Limits,
  Me,
  Plan,
  Repository,
  Tool,
} from "./types";

interface Data {
  limits: Limits | null;
  jobs: Job[];
  repositories: Repository[];
  tools: Tool[];
  /** Every plan, cheapest first, to say which one unlocks a tool. */
  plans: Plan[];
}
type Resource = keyof Data;
const resources: Resource[] = [
  "limits",
  "jobs",
  "repositories",
  "tools",
  "plans",
];
const empty = (): Data => ({
  limits: null,
  jobs: [],
  repositories: [],
  tools: [],
  plans: [],
});
const names: Record<Resource, string> = {
  limits: "Quota",
  jobs: "Historique",
  repositories: "Dépôts",
  tools: "Outils",
  plans: "Offres",
};
export type ResourceState = { loading: boolean; error: string; ready: boolean };
type States = Partial<Record<Resource, ResourceState>>;

const accountKey = (baseUrl: string, identity: Me | null) =>
  identity
    ? JSON.stringify([
        baseUrl,
        identity.principal.kind,
        identity.user_id ?? identity.email ?? identity.principal.name ?? "",
      ])
    : "";

export function useCloud() {
  const [me, setMe] = useState<Me | null>(null);
  const [org, setOrgState] = useState("");
  const orgRef = useRef("");
  const accountRef = useRef("");
  const [account, setAccount] = useState("");
  const signedIn = me !== null;
  const [data, setData] = useState<Data>(empty);
  const [states, setStates] = useState<States>({});
  const [identityError, setIdentityError] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const epoch = useRef(0);
  const identityEpoch = useRef(0);
  const latest = useRef<Record<Resource, number>>({
    limits: 0,
    jobs: 0,
    repositories: 0,
    tools: 0,
    plans: 0,
  });
  const resetResources = useCallback(() => {
    epoch.current++;
    setData(empty());
    setStates({});
  }, []);
  const setIdentity = useCallback(
    (base: string, identity: Me | null) => {
      const next = accountKey(base, identity);
      if (accountRef.current !== next) {
        accountRef.current = next;
        resetResources();
        setAccount(next);
      }
      setMe(identity);
    },
    [resetResources],
  );
  const setOrg = useCallback(
    (next: string) => {
      if (orgRef.current === next) return;
      orgRef.current = next;
      resetResources();
      setOrgState(next);
    },
    [resetResources],
  );
  const reconnect = useCallback(async () => {
    const request = ++identityEpoch.current;
    try {
      const status = await desktop.status();
      const identity = status.signedIn
        ? await desktop.readCloud<Me>("me")
        : null;
      if (request !== identityEpoch.current) return null;
      setIdentityError("");
      setBaseUrl(status.baseUrl);
      setIdentity(status.baseUrl, identity);
      setOrg(
        identity?.orgs.some((o) => o.slug === orgRef.current)
          ? orgRef.current
          : (identity?.orgs[0]?.slug ?? ""),
      );
      return identity;
    } catch (e) {
      if (request === identityEpoch.current) setIdentityError(errorMessage(e));
      throw e;
    }
  }, [setOrg, setIdentity]);
  useEffect(() => {
    void reconnect().catch(() => {});
    return () => {
      identityEpoch.current++;
    };
  }, [reconnect]);
  const refresh = useCallback(
    async (requested: Resource[] = resources) => {
      if (
        !signedIn ||
        !org ||
        orgRef.current !== org ||
        accountRef.current !== account
      )
        return;
      const generation = epoch.current;
      await Promise.all(
        requested.map(async (key) => {
          const serial = ++latest.current[key];
          const active = () =>
            generation === epoch.current && latest.current[key] === serial;
          const store = (change: (previous: Data) => Data) => {
            if (active()) setData(change);
          };
          const setState = (loading: boolean, error = "", ready = false) => {
            if (active())
              setStates((previous) => ({
                ...previous,
                [key]: {
                  loading,
                  error,
                  ready: ready || !!previous[key]?.ready,
                },
              }));
          };
          setState(true);
          try {
            if (key === "repositories") {
              const installations = (
                await desktop.readCloud<Installation[]>("installations", org)
              ).filter(
                (i) =>
                  i.provider === "github" && i.provider_host === "github.com",
              );
              if (!active()) return;
              const ids = new Set(installations.map((i) => i.id));
              store((previous) => ({
                ...previous,
                repositories: previous.repositories.filter((repo) =>
                  ids.has(repo.installation),
                ),
              }));
              const failures: string[] = [];
              await Promise.all(
                installations.map(async (i) => {
                  try {
                    const rows = await desktop.readCloud<Repository[]>(
                      "repositories",
                      org,
                      i.id,
                    );
                    setState(true, "", true);
                    store((previous) => ({
                      ...previous,
                      repositories: [
                        ...previous.repositories.filter(
                          (r) => r.installation !== i.id,
                        ),
                        ...rows.map((r) => ({ ...r, installation: i.id })),
                      ].sort((a, b) => a.full_name.localeCompare(b.full_name)),
                    }));
                  } catch (e) {
                    failures.push(errorMessage(e));
                  }
                }),
              );
              setState(false, failures.join(" · "), failures.length === 0);
            } else {
              if (key === "jobs") {
                const jobs = await desktop.readCloud<Job[]>("jobs", org);
                store((previous) => ({
                  ...previous,
                  jobs: jobs
                    .slice()
                    .sort(
                      (a, b) =>
                        Date.parse(b.created_at) - Date.parse(a.created_at),
                    ),
                }));
              } else if (key === "limits") {
                const limits = await desktop.readCloud<Limits>("limits", org);
                store((previous) => ({ ...previous, limits }));
              } else if (key === "plans") {
                const plans = await desktop.readCloud<Plan[]>("plans");
                store((previous) => ({ ...previous, plans }));
              } else {
                const tools = await desktop.readCloud<Tool[]>("tools", org);
                store((previous) => ({ ...previous, tools }));
              }
              setState(false, "", true);
            }
          } catch (e) {
            setState(false, errorMessage(e));
          }
        }),
      );
    },
    [signedIn, org, account],
  );
  useEffect(() => {
    void refresh();
    return () => {
      epoch.current++;
    };
  }, [refresh]);
  const acceptGitHubLink = (identity: Me) => {
    identityEpoch.current++;
    const previous = orgRef.current;
    setIdentity(baseUrl, identity);
    if (identity.orgs.some(({ slug }) => slug === previous)) {
      void refresh();
    } else {
      setOrg(identity.orgs[0]?.slug ?? "");
    }
  };
  const retry = async () => {
    if (identityError) {
      try {
        const identity = await reconnect();
        if (
          identity?.orgs.some(({ slug }) => slug === org) &&
          orgRef.current === org
        ) {
          await refresh();
        }
      } catch {
        // The identity error remains visible and retryable.
      }
      return;
    }
    await refresh(resources.filter((key) => states[key]?.error));
  };
  const signOut = async () => {
    identityEpoch.current++;
    setIdentity(baseUrl, null);
    setOrg("");
    setIdentityError("");
    await desktop.logout();
  };
  const error = [
    identityError,
    ...resources
      .filter((key) => key !== "plans" && states[key]?.error)
      .map((key) => msg(names[key]) + " · " + states[key]?.error),
  ]
    .filter(Boolean)
    .join(" · ");
  return {
    me,
    org,
    setOrg,
    scope: JSON.stringify([account, org]),
    ...data,
    loading: resources.some((key) => states[key]?.loading),
    states,
    error,
    baseUrl,
    refresh,
    retry,
    reconnect,
    acceptGitHubLink,
    signOut,
  };
}
export type CloudModel = ReturnType<typeof useCloud>;

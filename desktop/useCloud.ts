import { useCallback, useEffect, useRef, useState } from "react";
import { desktop, errorMessage } from "./bridge";
import type { Installation, Job, Limits, Me, Repository, Tool } from "./types";

interface Data {
  limits: Limits | null;
  jobs: Job[];
  repositories: Repository[];
  tools: Tool[];
}
type Resource = keyof Data;
const resources: Resource[] = ["limits", "jobs", "repositories", "tools"];
const empty = (): Data => ({
  limits: null,
  jobs: [],
  repositories: [],
  tools: [],
});
const names: Record<Resource, string> = {
  limits: "Quota",
  jobs: "Historique",
  repositories: "Dépôts",
  tools: "Outils",
};
type ResourceState = { loading: boolean; error: string };
type States = Partial<Record<Resource, ResourceState>>;

export function useCloud() {
  const [me, setMe] = useState<Me | null>(null);
  const [org, setOrg] = useState("");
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
  });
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
      setMe(identity);
      setOrg((previous) =>
        identity?.orgs.some((o) => o.slug === previous)
          ? previous
          : (identity?.orgs[0]?.slug ?? ""),
      );
      return identity;
    } catch (e) {
      if (request === identityEpoch.current) setIdentityError(errorMessage(e));
      throw e;
    }
  }, []);
  useEffect(() => {
    void reconnect().catch(() => {});
    return () => {
      identityEpoch.current++;
    };
  }, [reconnect]);
  const refresh = useCallback(
    async (requested: Resource[] = resources) => {
      if (!me || !org) return;
      const generation = epoch.current;
      await Promise.all(
        requested.map(async (key) => {
          const serial = ++latest.current[key];
          const active = () =>
            generation === epoch.current && latest.current[key] === serial;
          const store = (change: (previous: Data) => Data) => {
            if (active()) setData(change);
          };
          const setState = (loading: boolean, error = "") => {
            if (active())
              setStates((previous) => ({
                ...previous,
                [key]: { loading, error },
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
              setState(false, failures.join(" · "));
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
              } else {
                const tools = await desktop.readCloud<Tool[]>("tools", org);
                store((previous) => ({ ...previous, tools }));
              }
              setState(false);
            }
          } catch (e) {
            setState(false, errorMessage(e));
          }
        }),
      );
    },
    [me, org],
  );
  useEffect(() => {
    setData(empty());
    setStates({});
    void refresh();
    return () => {
      epoch.current++;
    };
  }, [refresh]);
  const retry = async () => {
    if (identityError) {
      await reconnect().catch(() => {});
      return;
    }
    await refresh(resources.filter((key) => states[key]?.error));
  };
  const signOut = async () => {
    identityEpoch.current++;
    epoch.current++;
    setMe(null);
    setOrg("");
    setIdentityError("");
    setData(empty());
    setStates({});
    await desktop.logout();
  };
  const error = [
    identityError,
    ...resources
      .filter((key) => states[key]?.error)
      .map((key) => names[key] + " · " + states[key]?.error),
  ]
    .filter(Boolean)
    .join(" · ");
  return {
    me,
    org,
    setOrg,
    ...data,
    loading: resources.some((key) => states[key]?.loading),
    states,
    error,
    baseUrl,
    refresh,
    retry,
    reconnect,
    signOut,
  };
}
export type CloudModel = ReturnType<typeof useCloud>;

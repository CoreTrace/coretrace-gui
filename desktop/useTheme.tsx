import { useLayoutEffect, useSyncExternalStore } from "react";
import { apply, setPreference, subscribeTheme, theme } from "./theme";

export function useTheme() {
  const snapshot = useSyncExternalStore(subscribeTheme, theme);
  return { ...snapshot, setPreference };
}

export function ThemeProvider({ children }: { children: React.ReactNode }) {
  useLayoutEffect(() => {
    apply();
  }, []);

  return <>{children}</>;
}

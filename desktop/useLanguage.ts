import { useSyncExternalStore } from "react";
import { language, subscribeLanguage } from "./i18n";

export const useLanguage = () =>
  useSyncExternalStore(subscribeLanguage, language);

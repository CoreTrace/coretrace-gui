import { beforeEach, expect, it } from "vitest";
import { translateError } from "./errors";
import { setLanguage } from "./i18n";

beforeEach(() => setLanguage("fr"));

it("says the desktop's English answers in French", () => {
  expect(translateError("An analysis is already running")).toBe(
    "Une analyse est déjà en cours.",
  );
  expect(
    translateError("Choose the installed ctrace executable in Settings first"),
  ).toBe("Choisissez d’abord le programme ctrace dans les paramètres.");
});

it("keeps what a tool itself said as a detail", () => {
  expect(
    translateError(
      "Git clone failed. For private repositories, sign in first. fatal: repository not found",
    ),
  ).toBe(
    "Le clonage Git a échoué — For private repositories, sign in first. fatal: repository not found",
  );
  expect(translateError("Cannot start ctrace: os error 2")).toBe(
    "Impossible de lancer ctrace — os error 2",
  );
});

it("passes through what it does not know rather than hiding it", () => {
  expect(translateError("Something new happened")).toBe(
    "Something new happened",
  );
});

it("translates upload-rule validation and preserves the line number", () => {
  const reason = "Invalid cloud upload ignore rule on line 3.";
  expect(translateError(reason)).toBe(
    "Règle d’exclusion d’envoi invalide à la ligne 3.",
  );
  setLanguage("ja");
  expect(translateError(reason)).toBe(
    "3 行目のアップロード除外ルールが無効です。",
  );
});

it.each([
  [
    "en",
    "Could not check CoreTrace releases: ",
    "No official ctrace package for windows-amd64.",
    "Download cancelled.",
    "Install the C library headers",
  ],
  [
    "es",
    "No se pudieron comprobar las versiones de CoreTrace: ",
    "No hay un paquete oficial de ctrace para windows-amd64.",
    "Descarga cancelada.",
    "Instala las cabeceras",
  ],
  [
    "ja",
    "CoreTraceのリリースを確認できませんでした：",
    "windows-amd64",
    "ダウンロードをキャンセルしました。",
    "Cライブラリのヘッダー",
  ],
  [
    "fr",
    "Impossible de vérifier les versions CoreTrace : ",
    "Aucun paquet ctrace officiel pour windows-amd64.",
    "Téléchargement annulé.",
    "Installez les en-têtes",
  ],
] as const)(
  "localizes the managed analyser's native messages in %s without changing diagnostic details",
  (locale, discovery, platform, cancelled, prerequisite) => {
    setLanguage(locale);
    const detail =
      "HTTP 403 · https://api.github.com/repos/CoreTrace/coretrace/releases?per_page=10";
    expect(
      translateError(
        `Impossible de vérifier les versions CoreTrace : ${detail}`,
      ),
    ).toBe(discovery + detail);
    expect(
      translateError(
        "No official ctrace package for windows-amd64. Choose a compatible installed executable in Settings.",
      ),
    ).toContain(platform);
    expect(translateError("Téléchargement annulé.")).toBe(cancelled);
    expect(
      translateError(
        "Installez les en-têtes de la bibliothèque C (libc6-dev sur Debian/Ubuntu ou glibc-devel sur Fedora/RHEL), puis vérifiez à nouveau.",
      ),
    ).toContain(prerequisite);
  },
);

it("points oversized uploads to exclusion settings and preserves the failing filename", () => {
  const error = "Cloud folder upload exceeds the size limit.";
  expect(translateError(error)).toContain("Paramètres");
  setLanguage("en");
  const file = "tohru-launcher/mods/mysticmod/hoyomap/icons/801.png";
  expect(translateError("Cannot add " + file + ": " + error)).toContain(file);
  expect(translateError("Cannot add " + file + ": " + error)).toContain(
    "Settings",
  );
});

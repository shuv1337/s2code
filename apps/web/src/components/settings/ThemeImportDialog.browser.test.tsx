import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { __resetClientSettingsPersistenceForTests } from "../../hooks/useSettings";
import {
  CUSTOM_THEMES_STORAGE_KEY,
  THEME_FILE_VERSION,
  getCustomThemes,
  installCustomTheme,
  invalidateCustomThemes,
  themeColorToHex,
} from "../../themePalette";
import { parseVsCodeThemeFile } from "@t3tools/shared/vscodeThemeImport";
import { ThemeImportDialog } from "./ThemeImportDialog";
import { parseThemeFile } from "../../themePalette";
import { useThemeEditorStore } from "./themeEditorStore";
import { SharedTooltipProvider } from "../ui/shared-tooltip";
import { ThemeLibrary } from "./ThemeSettings";
import { act } from "../../../test/render";

const theme = (name: string, accent = "#3b82f6", css?: string) => ({
  version: THEME_FILE_VERSION,
  name,
  appearance: "dark",
  colors: { accent },
  ...(css ? { css } : {}),
});

const themeFile = (name: string, accent?: string, css?: string) =>
  new File([JSON.stringify(theme(name, accent, css))], `${name}.json`, {
    type: "application/json",
  });

const searchOpenVsxThemes = vi.hoisted(() => vi.fn());

vi.mock("../chat/GlobalVoiceInputIndicator", () => ({ GlobalVoiceInputIndicator: () => null }));
vi.mock("../../hooks/useEnvironmentTheme", () => ({ useEnvironmentThemeDefinitions: () => [] }));
vi.mock("@t3tools/shared/openVsxThemes", () => ({
  searchOpenVsxThemes,
  importOpenVsxThemeExtension: vi.fn(),
}));

function isolateThemes() {
  const previous = localStorage.getItem(CUSTOM_THEMES_STORAGE_KEY);
  localStorage.removeItem(CUSTOM_THEMES_STORAGE_KEY);
  invalidateCustomThemes();
  return {
    [Symbol.dispose]() {
      if (previous === null) localStorage.removeItem(CUSTOM_THEMES_STORAGE_KEY);
      else localStorage.setItem(CUSTOM_THEMES_STORAGE_KEY, previous);
      invalidateCustomThemes();
    },
  };
}

it("keeps a numbered copy when the theme name expands in its ID", async () => {
  using _themes = isolateThemes();
  const name = "İstanbul İncisi İzmir İskenderun İnegöl İpsala";
  const original = installCustomTheme(parseThemeFile(theme(name)));
  const updated = theme(name, "#f97316");
  await using _screen = await render(
    <ThemeImportDialog
      open
      onOpenChange={() => {}}
      onImported={() => true}
      onImportedMany={() => {}}
    />,
  );

  await userEvent.fill(page.getByRole("textbox", { name: "Theme JSON" }), JSON.stringify(updated));
  await page.getByRole("button", { name: "Add theme", exact: true }).click();
  await expect.element(page.getByText("Already installed")).toBeVisible();
  await page.getByRole("button", { name: "Keep both" }).click();

  const themes = getCustomThemes();
  expect(themes).toHaveLength(2);
  expect(themes.find(({ id }) => id === original.id)).toEqual(original);
  expect(themes.find(({ id }) => id !== original.id)).toMatchObject({
    label: "İstanbul İncisi İzmir İskenderun İnegöl İ (1)",
    colors: parseThemeFile(updated).colors,
  });
});

it.each([
  [
    "a different theme label",
    theme("Dusk"),
    theme("Dusk", "#f97316"),
    `${"a".repeat(47)}🌙.json`,
    "a".repeat(47),
  ],
  [
    "the same label after truncating",
    { ...theme("a".repeat(47)), id: "custom-id" },
    { ...theme("a".repeat(47), "#f97316"), id: "custom-id" },
    `${"a".repeat(47)}🌙.json`,
    `${"a".repeat(44)} (1)`,
  ],
  [
    "the same label after truncating at a space",
    { ...theme("a".repeat(46)), id: "custom-id" },
    { ...theme("a".repeat(46), "#f97316"), id: "custom-id" },
    `${"a".repeat(46)} 🌙.json`,
    `${"a".repeat(44)} (1)`,
  ],
  [
    "a flag emoji crossing the limit",
    theme("Dusk"),
    theme("Dusk", "#f97316"),
    `${"b".repeat(46)}🇺🇸.json`,
    "b".repeat(46),
  ],
  [
    "an oversized first grapheme cluster",
    theme("Dusk"),
    theme("Dusk", "#f97316"),
    `e${"\u0301".repeat(50)}.json`,
    "Dusk (1)",
  ],
  ["a reserved theme ID", theme("Dusk"), theme("Dusk", "#336699"), "dark.json", "Dusk (1)"],
])(
  "names a kept copy after its file (%s)",
  async (_caseName, installed, imported, fileName, expectedLabel) => {
    using _themes = isolateThemes();
    const original = installCustomTheme(parseThemeFile(installed));
    const json = JSON.stringify(imported);
    await using _screen = await render(
      <ThemeImportDialog
        open
        onOpenChange={() => {}}
        onImported={() => true}
        onImportedMany={() => {}}
      />,
    );
    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    await userEvent.upload(input, new File([json], fileName, { type: "application/json" }));
    await expect.element(page.getByRole("textbox", { name: "Theme JSON" })).toHaveValue(json);
    await page.getByRole("button", { name: "Add theme", exact: true }).click();
    await expect.element(page.getByText("Already installed")).toBeVisible();
    await page.getByRole("button", { name: "Keep both" }).click();

    expect(getCustomThemes().find(({ id }) => id !== original.id)?.label).toBe(expectedLabel);
  },
);

it("sizes an oversized theme file just under 1 MB as 1.00 MB", async () => {
  using _themes = isolateThemes();
  await using _screen = await render(
    <ThemeImportDialog
      open
      onOpenChange={() => {}}
      onImported={() => true}
      onImportedMany={() => {}}
    />,
  );
  const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
  await userEvent.upload(
    input,
    new File(["x".repeat(1_048_100)], "huge.json", { type: "application/json" }),
  );

  await expect
    .element(page.getByText(/^That file is/))
    .toHaveTextContent(
      "That file is 1.00 MB. Theme files are only a few KB, so this one was not read (limit 256 KB).",
    );
});

it("names an oversized file in a batch import in the UI language", async () => {
  using _themes = isolateThemes();
  await using _screen = await render(
    <ThemeImportDialog
      open
      onOpenChange={() => {}}
      onImported={() => true}
      onImportedMany={() => {}}
    />,
    { locale: "de" },
  );
  const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
  await userEvent.upload(input, [
    themeFile("Dawn"),
    new File(["x".repeat(1_048_100)], "huge.json", { type: "application/json" }),
  ]);

  await expect
    .element(page.getByRole("alert"))
    .toHaveTextContent(
      "huge.json: Diese Datei ist 1.00 MB groß. Design-Dateien haben nur wenige KB, daher wurde sie nicht gelesen (Limit 256 KB).",
    );
});

it("names a duplicated theme in the UI language", async () => {
  using _locale = {
    [Symbol.dispose]() {
      useThemeEditorStore.getState().closeThemeEditor();
    },
  };
  await using _screen = await render(
    <SharedTooltipProvider>
      <ThemeLibrary
        appearanceMode="dark"
        customThemes={[]}
        initialAppearance="dark"
        isImportOpen={false}
        onImportOpenChange={() => {}}
        refreshTheme={() => {}}
        setAppearanceMode={() => true}
        setTheme={() => true}
        setThemeHalf={() => true}
        theme="dark"
        themeHalves={null}
      />
    </SharedTooltipProvider>,
    { locale: "de" },
  );

  await page.getByRole("button", { name: "S2Code duplizieren" }).click();

  expect(useThemeEditorStore.getState().session?.seedName).toBe("S2Code Kopie");
});

it.each(["failed read", "batch install"])(
  "keeps the oversized replacement warning after a superseded %s",
  async (earlierImport) => {
    using _themes = isolateThemes();
    await using _screen = await render(
      <ThemeImportDialog
        open
        onOpenChange={() => {}}
        onImported={() => true}
        onImportedMany={() => {}}
      />,
    );
    const earlierRead = Promise.withResolvers<string>();
    const readStarted = Promise.withResolvers<void>();
    const earlierFile = Object.assign(themeFile("Dusk"), {
      text() {
        readStarted.resolve();
        return earlierRead.promise;
      },
    });
    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    const files = new DataTransfer();
    if (earlierImport === "batch install") files.items.add(themeFile("Dawn"));
    files.items.add(earlierFile);
    await act(async () => {
      input.files = files.files;
      input.dispatchEvent(new Event("change", { bubbles: true }));
      await readStarted.promise;
    });
    await expect.element(page.getByRole("button", { name: "Reading…" })).toBeDisabled();
    await userEvent.upload(
      input,
      new File([" ".repeat(256 * 1024 + 1)], earlierFile.name, { type: "application/json" }),
    );
    const warning = page.getByText(/^That file is/);
    await expect.element(warning).toBeVisible();

    await act(async () => {
      if (earlierImport === "batch install") {
        earlierRead.resolve(JSON.stringify(theme("Dusk")));
      } else {
        earlierRead.reject(new Error("Could not read Dusk"));
      }
      await earlierRead.promise.catch(() => {});
    });

    expect(getCustomThemes().map((theme) => theme.label)).toEqual([]);
    expect(page.getByRole("alert").element().textContent).toMatch(/^That file is/);
    await expect.element(page.getByRole("button", { name: "Choose files" })).toBeEnabled();
  },
);

function themeJsonc(name: string, background: string) {
  return `{
    // Tuned for 16" MacBook display
    "$schema": "https://example.com/color-theme.json",
    /* "night" variant */
    "name": "${name}",
    "colors": {
      "editor.background": "${background}",
    },
    "tokenColors": [],
  }`;
}

describe("ThemeImportDialog JSONC imports", () => {
  it.each(["paste", "file"])("imports a VS Code JSONC theme from %s", async (source) => {
    using _themes = isolateThemes();
    await using _screen = await render(
      <ThemeImportDialog
        open
        onOpenChange={() => {}}
        onImported={() => true}
        onImportedMany={() => {}}
      />,
    );
    const json = themeJsonc("JSONC Night", "#002b36");
    if (source === "paste") {
      await page.getByRole("textbox", { name: "Theme JSON" }).fill(json);
    } else {
      const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
      await userEvent.upload(input, new File([json], "night.json", { type: "application/json" }));
      await expect.element(page.getByRole("textbox", { name: "Theme JSON" })).toHaveValue(json);
    }
    expect(
      Array.from(document.querySelectorAll("pre code span"), (token) => token.textContent),
    ).toEqual([
      '"$schema"',
      '"https://example.com/color-theme.json"',
      '"name"',
      '"JSONC Night"',
      '"colors"',
      '"editor.background"',
      '"#002b36"',
      '"tokenColors"',
    ]);
    await page.getByRole("button", { name: "Add theme", exact: true }).click();

    expect(getCustomThemes().map((theme) => theme.label)).toEqual(["JSONC Night"]);
    expect(themeColorToHex(getCustomThemes()[0]!.colors.canvas)).toBe("#002b36");
  });
});

function vsCodeThemeFile(
  fileName: string,
  name: string,
  type: "light" | "dark",
  background: string,
) {
  return new File(
    [JSON.stringify({ name, type, colors: { "editor.background": background }, tokenColors: [] })],
    fileName,
    { type: "application/json" },
  );
}

const githubBatch = [
  vsCodeThemeFile("github-dark.json", "GitHub Dark", "dark", "#0d1117"),
  vsCodeThemeFile("github-light.json", "GitHub Light", "light", "#ffffff"),
  vsCodeThemeFile("github.json", "GitHub", "dark", "#111827"),
];

describe("ThemeImportDialog batch imports", () => {
  it.each([false, true])(
    "numbers a paired theme that collides within the batch (installed: %s)",
    async (alreadyInstalled) => {
      using _themes = isolateThemes();
      if (alreadyInstalled) {
        installCustomTheme(
          parseVsCodeThemeFile({ name: "GitHub", colors: { "editor.background": "#222222" } }),
        );
      }
      const onOpenChange = vi.fn();
      await using _screen = await render(
        <ThemeImportDialog
          open
          onOpenChange={onOpenChange}
          onImported={() => true}
          onImportedMany={() => {}}
        />,
      );
      await userEvent.upload(
        document.querySelector<HTMLInputElement>('input[type="file"]')!,
        githubBatch,
      );

      if (alreadyInstalled) {
        await expect.element(page.getByText("Already installed")).toBeVisible();
      } else {
        await vi.waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
      }
      expect(getCustomThemes().map((theme) => [theme.id, theme.label])).toEqual([
        ["github", "GitHub"],
        ["github-2", "GitHub 2"],
      ]);
      if (!alreadyInstalled) expect(getCustomThemes()[0]!.variants?.dark).toBeDefined();
    },
  );
});

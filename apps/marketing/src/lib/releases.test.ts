import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { fetchLatestRelease } from "./releases";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("fetchLatestRelease", () => {
  it.each([
    ["stable", "https://api.github.com/repos/shuv1337/s2code/releases/latest"],
    ["nightly", "https://api.github.com/repos/shuv1337/s2code/releases?per_page=10"],
  ] as const)(
    "rejects a GitHub API error response for %s instead of returning it as a release",
    async (channel, url) => {
      vi.stubGlobal("sessionStorage", { getItem: () => null });
      const fetch = vi.fn(async () =>
        Response.json({ message: "API rate limit exceeded" }, { status: 403 }),
      );
      vi.stubGlobal("fetch", fetch);

      await expect(fetchLatestRelease(channel)).rejects.toThrow("403");
      expect(fetch).toHaveBeenCalledWith(url);
    },
  );

  it("fetches release data when session storage access fails", async () => {
    const release = {
      tag_name: "v1.0.0",
      html_url: "https://github.com/shuv1337/s2code/releases/tag/v1.0.0",
      published_at: "2026-01-01T00:00:00Z",
      assets: [],
    };
    vi.stubGlobal("sessionStorage", {
      getItem: () => {
        throw new Error("Storage access denied");
      },
      setItem: () => {
        throw new Error("Storage access denied");
      },
    });
    vi.stubGlobal("fetch", async () => Response.json(release));

    await expect(fetchLatestRelease("stable")).resolves.toEqual(release);
  });
});

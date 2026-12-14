import { DEFAULT_MANAGED_TUNNEL_LIMIT } from "@t3tools/contracts/relay";
import { describe, expect, it } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { TunnelUsageMeter } from "./TunnelUsage";

describe("TunnelUsageMeter", () => {
  it("shows the five-tunnel default", async () => {
    await using screen = await render(
      <TunnelUsageMeter used={2} limit={DEFAULT_MANAGED_TUNNEL_LIMIT} />,
    );

    await expect.element(screen.getByText("2 of 5 tunnels in use")).toBeVisible();
    await expect.element(screen.getByRole("meter")).toHaveAttribute("aria-valuemax", "5");
  });

  it("shows unlimited usage without a cap meter", async () => {
    const unlimited = { unlimited: true } as const;
    await using screen = await render(
      <TunnelUsageMeter used={3} limit={DEFAULT_MANAGED_TUNNEL_LIMIT} {...unlimited} />,
    );

    await expect.element(screen.getByText("3 tunnels in use · Unlimited")).toBeVisible();
    expect(screen.container.querySelector('[role="meter"]')).toBeNull();
  });
});

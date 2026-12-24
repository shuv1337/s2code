import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { expect, it } from "vite-plus/test";
import { resolveModelShortName } from "./providerClients.ts";

it("shortens Grok SDK model labels on Cursor instances", () => {
  expect(
    resolveModelShortName({ name: "Grok 4.5 High Fast" }, ProviderDriverKind.make("cursor")),
  ).toBe("4.5 High Fast");
});

import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

import { createGitHubConnectionClient } from "../lib/github-connection-client";

describe("GitHub secret settings fields", () => {
  // red-first-expect: The manifest must declare only github_oauth.personalAccessToken as secret
  it("declares the exact secret settings fields", () => {
    const manifest = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
    expect(
      manifest.cinatra.secretSettingsFields,
      "The manifest must declare only github_oauth.personalAccessToken as secret",
    ).toStrictEqual({ github_oauth: ["personalAccessToken"] });
  });

  it("saves personalAccessToken at the top level of github_oauth", () => {
    const rows = new Map<string, unknown>();
    const impl = {
      read: <T,>(connectorId: string, fallback: T): T =>
        rows.has(connectorId) ? (rows.get(connectorId) as T) : fallback,
      update: (connectorId: string, change: (stored: Record<string, unknown>) => Record<string, unknown>) => {
        rows.set(connectorId, change({}));
      },
    };
    const ctx = {
      capabilities: {
        resolveProviders: vi.fn((capability: string) =>
          capability === "@cinatra-ai/host:connector-config"
            ? [{ packageName: "@cinatra-ai/host", impl }]
            : [],
        ),
      },
    } as never;

    createGitHubConnectionClient(ctx).savePersonalAccessToken("dummy-secret");

    expect(rows.get("github_oauth")).toMatchObject({ personalAccessToken: "dummy-secret" });
  });
});

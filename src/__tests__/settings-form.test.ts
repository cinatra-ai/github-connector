// @vitest-environment jsdom
// The setup page is drawn and its Connect button pressed: the form does not carry the saved client
// secret, and an empty field keeps it. The page, its button, the action and the client are the real ones.

import { inspect } from "node:util";
import type * as React from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ExtensionHostContext } from "@cinatra-ai/sdk-extensions";

const children = vi.hoisted(() => ({ children: shown }: { children: React.ReactNode }) => shown);
vi.mock("@cinatra-ai/sdk-extensions", () => ({ requireExtensionAction: async () => {} }));
vi.mock("next/navigation", () => ({ redirect: () => {} }));
vi.mock("@cinatra-ai/sdk-ui/connector-setup-page", () => ({ ConnectorSetupPage: children }));
vi.mock("@cinatra-ai/sdk-ui/connector-setup-columns", () => ({ ConnectorSetupColumns: ({ fields }: { fields: React.ReactNode }) => fields }));
vi.mock("@cinatra-ai/sdk-ui/tabs", () => ({ Tabs: children, TabsListRow: () => null, TabsTrigger: () => null, TabsContent: children }));
vi.mock("@cinatra-ai/sdk-ui/search-param-toast", () => ({ SearchParamToast: () => null }));
vi.mock("@cinatra-ai/sdk-ui/nango", () => ({ NangoUserConnectButton: () => null }));

import { _resetGitHubDepsForTests, registerGitHubConnector, type GitHubConnectorDeps } from "../deps";
import { createGitHubConnectionClient } from "../lib/github-connection-client";
import { GitHubSettingsPage } from "../settings-page";

const SAVED = { clientId: "kept-id", clientSecret: "kept-secret" };
let saved: Partial<typeof SAVED> | null;
const ensureNangoIntegration = vi.fn(async (_input: { credentials: object }) => {});

beforeEach(() => {
  saved = { ...SAVED };
  const impls: Record<string, unknown> = {
    "@cinatra-ai/host:connector-config": { read: () => ({}), write: () => {}, update: () => {} },
    "nango-system": {
      isNangoConfigured: () => true,
      getNangoOAuthCallbackUrl: () => "https://nango.example/callback",
      listSavedNangoConnections: () => [],
      getPrimarySavedNangoConnection: () => null,
      getNangoOAuth2IntegrationCredentials: async () => saved,
      ensureNangoIntegration,
      providerConfigKeys: { github: "cinatra-github" },
    },
  };
  registerGitHubConnector(createGitHubConnectionClient({
    capabilities: { resolveProviders: (id: string) => (impls[id] ? [{ packageName: "@cinatra-ai/host", impl: impls[id] }] : []) },
  } as never) as unknown as GitHubConnectorDeps);
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  _resetGitHubDepsForTests();
});

/** The page as it is drawn, with all that it hands to its parts. */
async function open() {
  const page = await GitHubSettingsPage({ ctx: { nango: {} } as unknown as ExtensionHostContext });
  const { container } = render(page);
  return {
    all: container.innerHTML + inspect(page, { depth: Infinity }),
    id: container.querySelector<HTMLInputElement>('[name="clientId"]')!,
    secret: container.querySelector<HTMLInputElement>('[name="clientSecret"]')!,
  };
}

it("the form shows the saved client ID and does not carry the saved client secret", async () => {
  const { all, id, secret } = await open();
  expect([id.value, secret.value]).toEqual(["kept-id", ""]);
  expect(all).not.toContain("kept-secret");
  expect(secret.closest("label")?.textContent).toBe("Client secretThe OAuth app's Client secret. Leave blank to keep the current saved value.");
});

it.each([
  ["an untouched form keeps both", {}, SAVED],
  ["a new secret is saved with the shown ID", { secret: "new-secret" }, { ...SAVED, clientSecret: "new-secret" }],
  ["a new ID keeps the saved secret", { id: "new-id" }, { ...SAVED, clientId: "new-id" }],
])("%s", async (_name, entered: { id?: string; secret?: string }, kept) => {
  const form = await open();
  if (entered.id) fireEvent.change(form.id, { target: { value: entered.id } });
  if (entered.secret) fireEvent.change(form.secret, { target: { value: entered.secret } });
  fireEvent.click(screen.getByRole("button", { name: /^(Connect|Reconnect)$/ }));
  await waitFor(() => expect(ensureNangoIntegration).toHaveBeenCalled());
  expect(ensureNangoIntegration.mock.calls.map(([{ credentials }]) => credentials)).toEqual([
    { type: "OAUTH2", client_id: kept.clientId, client_secret: kept.clientSecret, scopes: expect.any(String) },
  ]);
});

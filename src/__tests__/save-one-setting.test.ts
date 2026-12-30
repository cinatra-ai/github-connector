// A save of one GitHub setting keeps the settings beside it as they are stored
// at that moment, also when they change while the save waits for GitHub or Nango.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createGitHubConnectionClient } from "../lib/github-connection-client";

type Row = Record<string, unknown>;

const OLDER = { redirectUri: "https://older.example/callback", personalAccessToken: "made-up-older" };
const NEWER = {
  redirectUri: "https://newer.example/callback",
  personalAccessToken: "made-up-newer",
  selectedRepositoryFullName: "octo/newer",
  selectedRepositoryUrl: "https://github.com/octo/newer",
};

let stored: Row;
/** What this process read earlier; reads answer it, a change works on what is stored. */
let read: Row;
let meanwhile: (() => void) | undefined;

const config = {
  read: () => structuredClone(read),
  write: (_key: string, value: Row) => {
    stored = JSON.parse(JSON.stringify(value)) as Row;
  },
  update: (_key: string, change: (now: Row) => Row) => {
    // The host may run a change again when the row changed meanwhile.
    change(structuredClone(read));
    stored = JSON.parse(JSON.stringify(change(structuredClone(stored)))) as Row;
  },
};

const outside = vi.fn(async () => meanwhile?.());
const getNangoConnection = vi.fn(async () => ({ credentials: { type: "OAUTH2", access_token: "made-up" } }));
const getNangoOAuth2IntegrationCredentials = vi.fn(async () => null);
const removeNangoConnectionRecord = vi.fn(async () => undefined);
const askGitHub = vi.fn(async () => {
  meanwhile?.();
  return { ok: true, json: async () => [REPOSITORY] };
});

function client(settings: unknown = config) {
  const connection = { connectorKey: "github", connectionId: "conn-1", providerConfigKey: "cinatra-github" };
  const impls: Record<string, unknown> = {
    "@cinatra-ai/host:connector-config": settings,
    "nango-system": {
      isNangoConfigured: () => true,
      getNangoOAuthCallbackUrl: () => "https://nango.example/callback",
      listSavedNangoConnections: () => [connection],
      getPrimarySavedNangoConnection: () => connection,
      ensureNangoIntegration: outside,
      getNangoConnection,
      getNangoOAuth2IntegrationCredentials,
      deleteNangoConnection: outside,
      removeNangoConnectionRecord,
      providerConfigKeys: { github: "cinatra-github" },
    },
  };
  return createGitHubConnectionClient({
    capabilities: {
      resolveProviders: (id: string) => (impls[id] ? [{ packageName: "@cinatra-ai/host", impl: impls[id] }] : []),
    },
  } as never);
}

const OAUTH = { clientId: "made-up-id", clientSecret: "made-up" };
const REPOSITORY = {
  id: 1,
  name: "chosen",
  full_name: "octo/chosen",
  html_url: "https://github.com/octo/chosen",
  private: false,
  owner: { login: "octo" },
};

beforeEach(() => {
  read = { ...OLDER };
  stored = { ...OLDER };
  meanwhile = () => {
    stored = { ...NEWER };
  };
  vi.clearAllMocks();
  vi.stubGlobal("fetch", askGitHub);
});
afterEach(() => vi.unstubAllGlobals());

describe("saving one GitHub setting", () => {
  it("saving the sign-in app keeps the repository and the token that are stored during the save", async () => {
    await client().saveOAuthSettings(OAUTH);
    expect(stored).toEqual({ ...NEWER, redirectUri: "https://nango.example/callback" });
  });

  it("choosing a repository keeps the token and the address that are stored during the save", async () => {
    await client().saveRepositorySelection({ repositoryFullName: "octo/chosen" });
    expect(stored).toEqual({
      ...NEWER,
      selectedRepositoryFullName: "octo/chosen",
      selectedRepositoryUrl: "https://github.com/octo/chosen",
    });
  });

  it("saving the token keeps the repository as it is stored", () => {
    stored = { ...NEWER };
    client().savePersonalAccessToken("made-up-third");
    expect(stored).toEqual({ ...NEWER, personalAccessToken: "made-up-third" });
  });

  it("disconnecting removes the token and the repository and keeps the address as it is stored", async () => {
    await client().disconnect();
    expect(stored).toEqual({ redirectUri: NEWER.redirectUri, personalAccessToken: null });
  });

  it("a host that cannot change one setting gets an error before anything is changed", async () => {
    const older = client({ read: config.read, write: config.write });
    const before = stored;
    await expect(older.saveOAuthSettings(OAUTH)).rejects.toThrow("not saved");
    await expect(older.saveRepositorySelection({ repositoryFullName: "octo/chosen" })).rejects.toThrow("not saved");
    expect(() => older.savePersonalAccessToken("made-up-third")).toThrow("not saved");
    await expect(older.disconnect()).rejects.toThrow("not saved");
    expect(outside).not.toHaveBeenCalled();
    expect(getNangoConnection).not.toHaveBeenCalled();
    expect(getNangoOAuth2IntegrationCredentials).not.toHaveBeenCalled();
    expect(removeNangoConnectionRecord).not.toHaveBeenCalled();
    expect(askGitHub).not.toHaveBeenCalled();
    expect(stored).toBe(before);
  });
});

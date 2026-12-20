// The connector-owned repository client: `openRepositoryClient` on the
// registered `@cinatra-ai/host:github-connection` provider, and the REST calls
// core's skill store and repository install make on it.
//
// Pinned here:
//   - the registered provider offers `openRepositoryClient`.
//   - the token is minted through the connector's own connection (saved
//     connection first, stored personal-access-token fallback second), sent
//     only as the Authorization header, and never part of the returned object.
//   - each REST member sends the request GitHub's route expects and answers
//     `{ status, data }`.
//   - a failed request rejects with an Error whose `status` is the HTTP status
//     as a number (core falls through a resolution ladder only on 404).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { register } from "../register";
import { _resetGitHubDepsForTests } from "../deps";
import { createGitHubConnectionClient } from "../lib/github-connection-client";
import { createRepositoryClient, RepositoryPathError, RepositoryRequestError } from "../lib/repository-client";

type ProviderRecord = { packageName: string; impl: unknown };

const SAVED_CONNECTION = {
  connectorKey: "github",
  connectionId: "conn-1",
  providerConfigKey: "cinatra-github",
  connectedAt: "2026-01-01T00:00:00.000Z",
  displayName: "Octo Cat",
};

function makeHost(options: { stored?: Record<string, unknown>; nangoToken?: string | null } = {}) {
  const rows = new Map<string, unknown>(Object.entries({ github_oauth: options.stored ?? {} }));
  const nangoToken = options.nangoToken === undefined ? "nango-token" : options.nangoToken;
  const impls: Record<string, unknown> = {
    "@cinatra-ai/host:connector-config": {
      read: <T,>(id: string, fallback: T): T => (rows.has(id) ? (rows.get(id) as T) : fallback),
      write: (id: string, value: unknown) => rows.set(id, value),
    },
    "nango-system": {
      isNangoConfigured: () => true,
      getNangoOAuthCallbackUrl: () => "https://nango.example/oauth/callback",
      listSavedNangoConnections: vi.fn(() => [SAVED_CONNECTION]),
      getPrimarySavedNangoConnection: vi.fn(() => SAVED_CONNECTION),
      getNangoConnection: vi.fn(async () => ({
        credentials: nangoToken ? { type: "OAUTH2", access_token: nangoToken } : {},
      })),
      getNangoOAuth2IntegrationCredentials: async () => ({ clientId: "c", clientSecret: "s" }),
      providerConfigKeys: { github: "cinatra-github" },
    },
  };
  const registered = new Map<string, ProviderRecord[]>();
  const ctx = {
    capabilities: {
      registerProvider: (capability: string, provider: ProviderRecord) => {
        registered.set(capability, [...(registered.get(capability) ?? []), provider]);
      },
      resolveProviders: (capability: string) =>
        impls[capability] !== undefined ? [{ packageName: "@cinatra-ai/host", impl: impls[capability] }] : [],
    },
  } as never;
  return { ctx, registered, impls };
}

type Call = { url: string; method: string; headers: Record<string, string>; body: unknown };

type Answer = { status: number; body?: unknown; raw?: string; readError?: unknown };

function mockFetch(respond: (call: Call) => Answer) {
  const calls: Call[] = [];
  globalThis.fetch = vi.fn(async (url: string, init: RequestInit = {}) => {
    const call: Call = {
      url,
      method: init.method ?? "GET",
      headers: (init.headers ?? {}) as Record<string, string>,
      body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    const { status, body, raw, readError } = respond(call);
    const text = async () => {
      if (readError !== undefined) throw readError;
      return raw ?? JSON.stringify(body);
    };
    return {
      ok: status >= 200 && status < 300,
      status,
      text,
      json: async () => JSON.parse(await text()),
    } as Response;
  }) as never;
  return calls;
}

const realFetch = globalThis.fetch;

beforeEach(() => {
  _resetGitHubDepsForTests();
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("openRepositoryClient on the registered provider", () => {
  it("the registered provider offers openRepositoryClient", () => {
    const { ctx, registered } = makeHost();
    register(ctx);
    const impl = registered.get("@cinatra-ai/host:github-connection")?.[0].impl as Record<string, unknown>;
    expect(typeof impl.openRepositoryClient).toBe("function");
  });

  it("mints through the saved connection, returns the stored repository, and never returns the token", async () => {
    const { ctx, registered } = makeHost({ stored: { selectedRepositoryFullName: "octo/skills" } });
    register(ctx);
    const impl = registered.get("@cinatra-ai/host:github-connection")?.[0].impl as {
      openRepositoryClient(input?: { connectionId?: string }): Promise<Record<string, unknown>>;
    };
    const opened = await impl.openRepositoryClient({ connectionId: "conn-1" });

    expect(opened.connection).toEqual(SAVED_CONNECTION);
    expect(opened.repository).toEqual({ owner: "octo", repo: "skills" });
    expect(JSON.stringify(opened)).not.toContain("nango-token");

    const calls = mockFetch(() => ({ status: 200, body: { default_branch: "main" } }));
    const client = opened.client as ReturnType<typeof createRepositoryClient>;
    await client.rest.repos.get({ owner: "octo", repo: "skills" });
    expect(calls[0].headers.Authorization).toBe("Bearer nango-token");
  });

  it("falls back to the stored personal-access-token, and answers a null repository when none is stored", async () => {
    const { ctx } = makeHost({ stored: { personalAccessToken: "pat-token" }, nangoToken: null });
    const opened = await createGitHubConnectionClient(ctx).openRepositoryClient();
    expect(opened.repository).toBeNull();

    const calls = mockFetch(() => ({ status: 200, body: { default_branch: "main" } }));
    await opened.client.rest.repos.get({ owner: "octo", repo: "skills" });
    expect(calls[0].headers.Authorization).toBe("Bearer pat-token");
  });

  it("rejects when there is neither a connection token nor a stored token", async () => {
    const { ctx, impls } = makeHost({ nangoToken: null });
    (impls["nango-system"] as { getPrimarySavedNangoConnection: () => null }).getPrimarySavedNangoConnection =
      () => null;
    await expect(createGitHubConnectionClient(ctx).openRepositoryClient()).rejects.toThrow(
      "GitHub is not connected.",
    );
  });

  it("a NAMED connection with an unusable bearer fails hard and never uses the stored token", async () => {
    const { ctx } = makeHost({ stored: { personalAccessToken: "pat-token" }, nangoToken: null });
    const calls = mockFetch(() => ({ status: 200, body: {} }));
    const failure = await createGitHubConnectionClient(ctx)
      .openRepositoryClient({ connectionId: "conn-1" })
      .catch((err: unknown) => err);

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe(
      "Unable to load the access token for the authorized GitHub connection — reconnect GitHub.",
    );
    expect(JSON.stringify(failure)).not.toContain("pat-token");
    expect(calls).toHaveLength(0);
  });

  it("an EMPTY or blank connectionId is refused as a named connection, never the unnamed road", async () => {
    const { ctx } = makeHost({ stored: { personalAccessToken: "pat-token" } });
    for (const connectionId of ["", "   "]) {
      await expect(
        createGitHubConnectionClient(ctx).openRepositoryClient({ connectionId }),
        JSON.stringify(connectionId),
      ).rejects.toThrow("getAccessTokenForAuthorizedConnection requires the already-authorized connectionId");
    }
  });

  it("a NAMED connection without a saved record fails hard and never uses the stored token", async () => {
    const { ctx } = makeHost({ stored: { personalAccessToken: "pat-token" } });
    await expect(
      createGitHubConnectionClient(ctx).openRepositoryClient({ connectionId: "conn-unknown" }),
    ).rejects.toThrow("The authorized GitHub connection has no saved connection record");
  });
});

describe("the repository client's REST members", () => {
  const BASE = "https://api.github.com/repos/octo/skills";
  const R = { owner: "octo", repo: "skills" };

  it("sends each read to GitHub's route and answers { status, data }", async () => {
    const calls = mockFetch(() => ({ status: 200, body: { ok: true } }));
    const client = createRepositoryClient("t");

    await expect(client.rest.repos.get(R)).resolves.toEqual({ status: 200, data: { ok: true } });
    await client.rest.repos.getBranch({ ...R, branch: "release/1.x" });
    await client.rest.git.getRef({ ...R, ref: "tags/stable" });
    await client.rest.git.getTag({ ...R, tag_sha: "abc" });
    await client.rest.git.getCommit({ ...R, commit_sha: "def" });
    await client.rest.git.getTree({ ...R, tree_sha: "123", recursive: "true" });
    await client.rest.git.getBlob({ ...R, file_sha: "456" });

    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      `GET ${BASE}`,
      `GET ${BASE}/branches/release%2F1.x`,
      `GET ${BASE}/git/ref/tags/stable`,
      `GET ${BASE}/git/tags/abc`,
      `GET ${BASE}/git/commits/def`,
      `GET ${BASE}/git/trees/123?recursive=true`,
      `GET ${BASE}/git/blobs/456`,
    ]);
    for (const call of calls) {
      expect(call.headers.Accept).toBe("application/vnd.github+json");
      expect(call.headers["X-GitHub-Api-Version"]).toBe("2022-11-28");
      expect(call.body).toBeUndefined();
    }
  });

  it("sends the skill-store push writes with their bodies", async () => {
    const calls = mockFetch(() => ({ status: 201, body: { sha: "new" } }));
    const client = createRepositoryClient("t");

    await client.rest.git.createBlob({ ...R, content: "aGk=", encoding: "base64" });
    await client.rest.git.createTree({
      ...R,
      tree: [{ path: "a.md", mode: "100644", type: "blob", sha: "b1" }],
      base_tree: "t0",
    });
    await client.rest.git.createCommit({ ...R, message: "m", tree: "t1", parents: ["p0"] });
    await client.rest.git.updateRef({ ...R, ref: "heads/main", sha: "c1", force: false });

    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      `POST ${BASE}/git/blobs`,
      `POST ${BASE}/git/trees`,
      `POST ${BASE}/git/commits`,
      `PATCH ${BASE}/git/refs/heads/main`,
    ]);
    expect(calls.map((c) => c.body)).toEqual([
      { content: "aGk=", encoding: "base64" },
      { tree: [{ path: "a.md", mode: "100644", type: "blob", sha: "b1" }], base_tree: "t0" },
      { message: "m", tree: "t1", parents: ["p0"] },
      { sha: "c1", force: false },
    ]);
    expect(calls[0].headers["Content-Type"]).toBe("application/json");
  });

  it("rejects a failed request with the HTTP status as a number and GitHub's message", async () => {
    mockFetch(() => ({ status: 404, body: { message: "Not Found" } }));
    const client = createRepositoryClient("t");
    const failure = await client.rest.git.getRef({ ...R, ref: "tags/none" }).catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(RepositoryRequestError);
    expect((failure as RepositoryRequestError).status).toBe(404);
    expect((failure as Error).message).toBe("Not Found");

    mockFetch(() => ({ status: 401, body: null }));
    const denied = await client.rest.repos.get(R).catch((err: unknown) => err);
    expect((denied as RepositoryRequestError).status).toBe(401);
  });

  it("rejects a 2xx whose body read times out, instead of answering empty data", async () => {
    const timeout = new DOMException("The operation timed out.", "TimeoutError");
    mockFetch(() => ({ status: 200, readError: timeout }));
    const client = createRepositoryClient("t");
    await expect(client.rest.git.getBlob({ ...R, file_sha: "456" })).rejects.toBe(timeout);
  });

  it("rejects a 2xx with a truncated, malformed or empty body", async () => {
    const client = createRepositoryClient("t");
    for (const raw of ['{"sha":"ab', "<html>not json</html>", ""]) {
      mockFetch(() => ({ status: 200, raw }));
      await expect(client.rest.git.getTree({ ...R, tree_sha: "123" }), raw).rejects.toThrow(
        "but the body is not complete JSON",
      );
    }
  });

  it("refuses traversal refs for getRef and updateRef before any request is sent", async () => {
    const calls = mockFetch(() => ({ status: 200, body: {} }));
    const client = createRepositoryClient("t");
    const refs = [
      "tags/../../../../../../user",
      "heads/../../../../other/repo/git/refs/heads/main",
      "../main",
      "heads/./main",
      "tags/",
      "/tags/x",
      "tags//x",
      "..",
      ".",
      "",
    ];
    for (const ref of refs) {
      await expect(client.rest.git.getRef({ ...R, ref }), ref).rejects.toBeInstanceOf(RepositoryPathError);
      await expect(client.rest.git.updateRef({ ...R, ref, sha: "c1", force: true }), ref).rejects.toBeInstanceOf(
        RepositoryPathError,
      );
    }
    expect(calls).toHaveLength(0);
  });

  it("refuses an empty, '.' or '..' owner, repository, branch or sha before any request is sent", async () => {
    const calls = mockFetch(() => ({ status: 200, body: {} }));
    const client = createRepositoryClient("t");
    for (const bad of ["", ".", ".."]) {
      await expect(client.rest.repos.get({ owner: bad, repo: "skills" })).rejects.toBeInstanceOf(RepositoryPathError);
      await expect(client.rest.repos.get({ owner: "octo", repo: bad })).rejects.toBeInstanceOf(RepositoryPathError);
      await expect(client.rest.repos.getBranch({ ...R, branch: bad })).rejects.toBeInstanceOf(RepositoryPathError);
      await expect(client.rest.git.getTag({ ...R, tag_sha: bad })).rejects.toBeInstanceOf(RepositoryPathError);
      await expect(client.rest.git.getCommit({ ...R, commit_sha: bad })).rejects.toBeInstanceOf(RepositoryPathError);
      await expect(client.rest.git.getTree({ ...R, tree_sha: bad })).rejects.toBeInstanceOf(RepositoryPathError);
      await expect(client.rest.git.getBlob({ ...R, file_sha: bad })).rejects.toBeInstanceOf(RepositoryPathError);
      await expect(
        client.rest.git.createBlob({ owner: bad, repo: "skills", content: "x" }),
      ).rejects.toBeInstanceOf(RepositoryPathError);
    }
    expect(calls).toHaveLength(0);
  });

  it("encodes a '/', '\\' or '%' inside one owner, repository, branch or sha part, so it stays one segment", async () => {
    const calls = mockFetch(() => ({ status: 200, body: {} }));
    const client = createRepositoryClient("t");
    await client.rest.repos.get({ owner: "../octo", repo: "skills/../../user" });
    await client.rest.repos.getBranch({ ...R, branch: "../../../user" });
    await client.rest.git.getCommit({ ...R, commit_sha: "..\\..\\user" });
    await client.rest.git.getBlob({ ...R, file_sha: "%2e%2e" });
    await client.rest.git.getRef({ ...R, ref: "tags/%2e%2e/x" });

    expect(calls.map((c) => c.url)).toEqual([
      "https://api.github.com/repos/..%2Focto/skills%2F..%2F..%2Fuser",
      "https://api.github.com/repos/octo/skills/branches/..%2F..%2F..%2Fuser",
      "https://api.github.com/repos/octo/skills/git/commits/..%5C..%5Cuser",
      "https://api.github.com/repos/octo/skills/git/blobs/%252e%252e",
      "https://api.github.com/repos/octo/skills/git/ref/tags/%252e%252e/x",
    ]);
    for (const call of calls) {
      expect(new URL(call.url).pathname.startsWith("/repos/")).toBe(true);
    }
  });

  it("answers data null only for a 204, which carries no body", async () => {
    mockFetch(() => ({ status: 204, raw: "" }));
    const client = createRepositoryClient("t");
    await expect(client.rest.git.updateRef({ ...R, ref: "heads/main", sha: "c1" })).resolves.toEqual({
      status: 204,
      data: null,
    });
  });
});

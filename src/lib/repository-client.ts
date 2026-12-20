// The connector-owned GitHub REPOSITORY client.
//
// Core's skill store and its repository install read and write a repository
// through a REST client. Core builds that client itself today, from the access
// token this connector mints. `openRepositoryClient` builds it here instead,
// over this connector's own connection and credentials, so core can stop
// carrying a GitHub client library of its own.
//
// The client offers exactly the calls core makes today, with the same request
// and the same answer shape (`{ status, data }`, where `data` is GitHub's JSON):
//   - rest.repos.get, rest.repos.getBranch
//   - rest.git.getRef, getTag, getCommit, getTree, getBlob (reads)
//   - rest.git.createBlob, createTree, createCommit, updateRef (the skill
//     store's push)
// A failed request rejects with an Error that carries the HTTP `status` as a
// number, because core tells a missing ref (404) from every other failure by
// that field.
//
// A 2xx answer whose body cannot be read in full (a timeout during the read,
// a truncated or malformed body) rejects; it never resolves as empty data.
// Only a 204, which carries no body, answers `data: null`.
//
// The access token is minted ONCE when the client is opened (see
// `openRepositoryClient`). The token stays inside this module: the returned
// object never carries it.

import { fetchWithTimeout } from "./fetch-with-timeout";

const GITHUB_API_ORIGIN = "https://api.github.com";
const USER_AGENT = "cinatra-skills";

export type RepositoryResponse<T> = { status: number; data: T };

type OwnerRepo = { owner: string; repo: string };

export type RepositoryClient = {
  rest: {
    repos: {
      get(input: OwnerRepo): Promise<
        RepositoryResponse<{
          default_branch?: string | null;
          description?: string | null;
          html_url?: string | null;
          [key: string]: unknown;
        }>
      >;
      getBranch(input: OwnerRepo & { branch: string }): Promise<
        RepositoryResponse<{
          name?: string;
          commit: { sha?: string | null; commit?: { tree?: { sha?: string | null } } };
          [key: string]: unknown;
        }>
      >;
    };
    git: {
      getRef(input: OwnerRepo & { ref: string }): Promise<
        RepositoryResponse<{ ref?: string; object: { sha: string; type: string } }>
      >;
      getTag(input: OwnerRepo & { tag_sha: string }): Promise<
        RepositoryResponse<{ sha?: string; object: { sha: string; type: string } }>
      >;
      getCommit(input: OwnerRepo & { commit_sha: string }): Promise<
        RepositoryResponse<{ sha?: string | null; tree: { sha: string } }>
      >;
      getTree(input: OwnerRepo & { tree_sha: string; recursive?: string }): Promise<
        RepositoryResponse<{
          sha?: string;
          truncated?: boolean;
          tree: Array<{ path?: string; mode?: string; type?: string; sha?: string; size?: number }>;
        }>
      >;
      getBlob(input: OwnerRepo & { file_sha: string }): Promise<
        RepositoryResponse<{ sha?: string; size?: number; content: string; encoding: string }>
      >;
      createBlob(input: OwnerRepo & { content: string; encoding?: "base64" | "utf-8" }): Promise<
        RepositoryResponse<{ sha: string }>
      >;
      createTree(
        input: OwnerRepo & {
          tree: Array<{
            path: string;
            mode: "100644" | "100755" | "040000" | "160000" | "120000";
            type: "blob" | "tree" | "commit";
            sha?: string | null;
            content?: string;
          }>;
          base_tree?: string;
        },
      ): Promise<RepositoryResponse<{ sha: string }>>;
      createCommit(input: OwnerRepo & { message: string; tree: string; parents: string[] }): Promise<
        RepositoryResponse<{ sha: string }>
      >;
      updateRef(input: OwnerRepo & { ref: string; sha: string; force?: boolean }): Promise<
        RepositoryResponse<{ ref?: string; object: { sha: string; type: string } }>
      >;
    };
  };
};

/** A failed GitHub request. `status` is the HTTP status as a number. */
export class RepositoryRequestError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "RepositoryRequestError";
    this.status = status;
  }
}

/** One path segment, encoded. */
function segment(value: string): string {
  return encodeURIComponent(value);
}

/** A ref such as `tags/stable` or `heads/feature/x`: each part encoded, the
 * slashes kept, as GitHub's ref routes expect. */
function refPath(ref: string): string {
  return ref.split("/").map(segment).join("/");
}

function repoPath(input: OwnerRepo): string {
  return `/repos/${segment(input.owner)}/${segment(input.repo)}`;
}

/** Build a repository client that sends every request with `accessToken`. */
export function createRepositoryClient(accessToken: string): RepositoryClient {
  async function request<T>(
    method: "GET" | "POST" | "PATCH",
    pathnameWithQuery: string,
    body?: Record<string, unknown>,
  ): Promise<RepositoryResponse<T>> {
    const response = await fetchWithTimeout(`${GITHUB_API_ORIGIN}${pathnameWithQuery}`, {
      method,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${accessToken}`,
        "User-Agent": USER_AGENT,
        "X-GitHub-Api-Version": "2022-11-28",
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      cache: "no-store",
    });

    if (!response.ok) {
      // The error body only supplies the message; an unreadable one falls
      // back to the status line, and the request rejects either way.
      const payload: unknown = await response.json().catch(() => null);
      const message =
        payload && typeof payload === "object" && "message" in payload && typeof payload.message === "string"
          ? payload.message
          : `GitHub API request failed with status ${response.status}.`;
      throw new RepositoryRequestError(message, response.status);
    }

    // A read failure (timeout, abort, network) propagates as it is.
    const text = await response.text();
    if (response.status === 204) {
      return { status: response.status, data: null as T };
    }
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch (err) {
      throw new Error(
        `GitHub API answered ${method} ${pathnameWithQuery} with status ${response.status} ` +
          `but the body is not complete JSON.`,
        { cause: err },
      );
    }

    return { status: response.status, data: payload as T };
  }

  return {
    rest: {
      repos: {
        get: (input) => request("GET", repoPath(input)),
        getBranch: (input) => request("GET", `${repoPath(input)}/branches/${segment(input.branch)}`),
      },
      git: {
        getRef: (input) => request("GET", `${repoPath(input)}/git/ref/${refPath(input.ref)}`),
        getTag: (input) => request("GET", `${repoPath(input)}/git/tags/${segment(input.tag_sha)}`),
        getCommit: (input) => request("GET", `${repoPath(input)}/git/commits/${segment(input.commit_sha)}`),
        getTree: (input) =>
          request(
            "GET",
            `${repoPath(input)}/git/trees/${segment(input.tree_sha)}` +
              (input.recursive !== undefined ? `?recursive=${encodeURIComponent(input.recursive)}` : ""),
          ),
        getBlob: (input) => request("GET", `${repoPath(input)}/git/blobs/${segment(input.file_sha)}`),
        createBlob: ({ owner, repo, ...body }) => request("POST", `${repoPath({ owner, repo })}/git/blobs`, body),
        createTree: ({ owner, repo, ...body }) => request("POST", `${repoPath({ owner, repo })}/git/trees`, body),
        createCommit: ({ owner, repo, ...body }) =>
          request("POST", `${repoPath({ owner, repo })}/git/commits`, body),
        updateRef: ({ owner, repo, ref, ...body }) =>
          request("PATCH", `${repoPath({ owner, repo })}/git/refs/${refPath(ref)}`, body),
      },
    },
  };
}

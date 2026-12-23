/**
 * Security proof, by behaviour: the credential WRITE actions run behind the
 * host's manage guard.
 *
 * These are server actions: the setup page calls the exports of `../actions`
 * directly, so the exports are what the test calls. The guard is the REAL
 * `requireExtensionAction` of the extension SDK with a recording guard bound to
 * its host slot, so a local function of the same name does not satisfy the
 * proof. Every connector port and the redirect record their calls. For each
 * action:
 *   - the guard denies: the action rejects with the guard's error and the guard
 *     call is the only recorded call (so the guard also comes first and is
 *     awaited);
 *   - no guard is bound: the action rejects and nothing is called;
 *   - the guard allows: it was asked for "manage" on this package, once and
 *     first, and the write IS reached (so the two denials prove something).
 *
 * Where it runs: this repository's own CI skips its tests (it declares host
 * packages as optional peers), and the host's extension suites run them at the
 * commit the host pins.
 */
import {
  _resetExtensionActionGuardForTests,
  setExtensionActionGuard,
} from "@cinatra-ai/sdk-extensions";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const PACKAGE_NAME = "@cinatra-ai/github-connector";
const DENIED = "denied by the host guard";

/** Every call on a port, in order. */
const { calls, REDIRECT } = vi.hoisted(() => ({
  calls: [] as Array<{ port: string; args: unknown[] }>,
  REDIRECT: "test redirect",
}));

// Next's redirect ends an action by throwing.
vi.mock("next/navigation", () => ({
  redirect: (...args: unknown[]) => {
    calls.push({ port: "redirect", args });
    throw new Error(REDIRECT);
  },
}));

import {
  disconnectGitHubConnectionAction,
  saveGitHubOAuthSettingsForConnect,
  saveGitHubRepositorySelectionAction,
} from "../actions";
import {
  type GitHubConnectorDeps,
  _resetGitHubDepsForTests,
  registerGitHubConnector,
} from "../deps";

function bindGuard(answer: "allows" | "denies") {
  setExtensionActionGuard(async (...args) => {
    calls.push({ port: "guard", args });
    // Settles on a later tick, so an action that does not await it goes on.
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (answer === "denies") throw new Error(DENIED);
  });
}

beforeEach(() => {
  calls.length = 0;
  _resetExtensionActionGuardForTests();
  const record = (port: string) => async (...args: unknown[]) => {
    calls.push({ port, args });
  };
  registerGitHubConnector({
    getStatus: record("getStatus"),
    getOAuthSettings: record("getOAuthSettings"),
    listRepositories: record("listRepositories"),
    saveOAuthSettings: record("saveOAuthSettings"),
    saveRepositorySelection: record("saveRepositorySelection"),
    disconnect: record("disconnect"),
  } as unknown as GitHubConnectorDeps);
});

afterEach(() => {
  _resetExtensionActionGuardForTests();
  _resetGitHubDepsForTests();
});

const repositoryForm = new FormData();
repositoryForm.set("repositoryFullName", "octo/repo");

const WRITE_ACTIONS = [
  {
    name: "saveGitHubOAuthSettingsForConnect",
    run: () => saveGitHubOAuthSettingsForConnect({ clientId: "id", clientSecret: "secret" }),
    write: { port: "saveOAuthSettings", args: [{ clientId: "id", clientSecret: "secret" }] },
  },
  {
    name: "saveGitHubRepositorySelectionAction",
    run: () => saveGitHubRepositorySelectionAction(repositoryForm),
    write: { port: "saveRepositorySelection", args: [{ repositoryFullName: "octo/repo" }] },
  },
  {
    name: "disconnectGitHubConnectionAction",
    run: () => disconnectGitHubConnectionAction(),
    write: { port: "disconnect", args: [] },
  },
];

describe.each(WRITE_ACTIONS)("$name runs behind the host's manage guard", ({ run, write }) => {
  it("rejects with the guard's error and touches nothing when the guard denies", async () => {
    bindGuard("denies");
    await expect(run()).rejects.toThrow(DENIED);
    expect(calls).toEqual([{ port: "guard", args: [PACKAGE_NAME, "manage"] }]);
  });

  it("fails closed and touches nothing when the host bound no guard", async () => {
    await expect(run()).rejects.toThrow(/guard/);
    expect(calls).toEqual([]);
  });

  it("reaches the write once the guard allows manage on this package", async () => {
    bindGuard("allows");
    await run().catch((error: Error) => {
      if (error.message !== REDIRECT) throw error;
    });
    expect(calls[0]).toEqual({ port: "guard", args: [PACKAGE_NAME, "manage"] });
    expect(calls.filter((call) => call.port === "guard")).toHaveLength(1);
    expect(calls).toContainEqual(write);
  });
});

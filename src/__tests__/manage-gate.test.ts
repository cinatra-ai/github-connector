/**
 * Security proof: saveGitHubOAuthSettingsForConnect and
 * saveGitHubRepositorySelectionAction call
 * requireExtensionAction("@cinatra-ai/github-connector", "manage") as their
 * FIRST executable statement. They write the GitHub OAuth app credentials and
 * the selected repository, so an unprivileged caller must not reach them.
 *
 * The gate's package argument may be the string literal or an identifier. An
 * identifier is resolved through the TypeScript type checker (real symbol and
 * scope resolution) and must resolve to exactly this package's id: a const of
 * the same name in a comment, in an unrelated function or in a sibling block is
 * not the symbol the gate references, and a parameter, an import or a
 * non-literal binding resolves to nothing, so the proof fails closed.
 *
 * Where it runs: this repository's own CI skips its tests (it declares host
 * packages as optional peers), and the host's extension suites run them at the
 * commit the host pins.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const SOURCE_PATH = join(dirname(fileURLToPath(import.meta.url)), "..", "actions.ts");
const FILE_NAME = "actions.ts";
const SOURCE_TEXT = readFileSync(SOURCE_PATH, "utf-8");

// A single-file Program with a minimal in-memory host. noLib/noResolve keep it
// fast and hermetic — identifier→declaration (binder/scope) resolution needs no
// lib.d.ts or module resolution.
const SF = ts.createSourceFile(
  FILE_NAME,
  SOURCE_TEXT,
  ts.ScriptTarget.Latest,
  /* setParentNodes */ true,
  ts.ScriptKind.TS,
);
const HOST: ts.CompilerHost = {
  getSourceFile: (name) => (name === FILE_NAME ? SF : undefined),
  getDefaultLibFileName: () => "lib.d.ts",
  writeFile: () => {},
  getCurrentDirectory: () => "",
  getCanonicalFileName: (f) => f,
  useCaseSensitiveFileNames: () => true,
  getNewLine: () => "\n",
  fileExists: (name) => name === FILE_NAME,
  readFile: (name) => (name === FILE_NAME ? SOURCE_TEXT : undefined),
};
const PROGRAM = ts.createProgram({
  rootNames: [FILE_NAME],
  options: { noResolve: true, noLib: true, types: [] },
  host: HOST,
});
const CHECKER = PROGRAM.getTypeChecker();
const EXPECTED_PACKAGE = "@cinatra-ai/github-connector";

function findTopLevelFunction(name: string): ts.FunctionDeclaration {
  const hit = SF.statements.find(
    (s): s is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(s) && s.name?.text === name,
  );
  if (!hit) throw new Error(`fn ${name} not found as a top-level function declaration`);
  return hit;
}

/** Resolve an identifier at the gate call site to its bound string value (fail-closed). */
function resolveIdentifierValue(id: ts.Identifier): string | undefined {
  const symbol = CHECKER.getSymbolAtLocation(id);
  const decl = symbol?.valueDeclaration ?? symbol?.declarations?.[0];
  if (
    decl &&
    ts.isVariableDeclaration(decl) &&
    decl.initializer &&
    ts.isStringLiteralLike(decl.initializer)
  ) {
    return decl.initializer.text;
  }
  return undefined; // param / import / function / non-literal / unresolved ⇒ fail-closed
}

/**
 * The resolved package string IFF the function's FIRST statement is exactly
 * `await requireExtensionAction(<pkg>, "manage")` with <pkg> a string literal or
 * an identifier resolving (via the checker) to a string; otherwise undefined.
 */
function gatePackage(fn: ts.FunctionDeclaration): string | undefined {
  const stmt = fn.body?.statements[0];
  if (!stmt || !ts.isExpressionStatement(stmt)) return undefined;
  const expr = stmt.expression;
  if (!ts.isAwaitExpression(expr)) return undefined;
  const call = expr.expression;
  if (!ts.isCallExpression(call)) return undefined;
  if (!ts.isIdentifier(call.expression) || call.expression.text !== "requireExtensionAction") {
    return undefined;
  }
  const [pkgArg, actionArg] = call.arguments;
  if (!actionArg || !ts.isStringLiteralLike(actionArg) || actionArg.text !== "manage") {
    return undefined;
  }
  if (!pkgArg) return undefined;
  if (ts.isStringLiteralLike(pkgArg)) return pkgArg.text;
  if (ts.isIdentifier(pkgArg)) return resolveIdentifierValue(pkgArg);
  return undefined; // any other expression shape (member/call/etc.) ⇒ fail-closed
}

describe("github connection actions — extension manage gate", () => {
  for (const fnName of [
    "saveGitHubOAuthSettingsForConnect",
    "saveGitHubRepositorySelectionAction",
  ]) {
    it(`${fnName}: the FIRST executable statement is the requireExtensionAction manage gate for ${EXPECTED_PACKAGE}`, () => {
      const fn = findTopLevelFunction(fnName);
      expect(
        gatePackage(fn),
        `${fnName}: the first statement must be await requireExtensionAction(<pkg>, "manage") ` +
          `with <pkg> resolving (via the type checker) to ${EXPECTED_PACKAGE}`,
      ).toBe(EXPECTED_PACKAGE);
    });
  }
});

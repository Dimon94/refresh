#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- A one-shot CI check; synchronous Node APIs keep it small.
// Fails when a committed GT catalog drifts from the source: `gt generate --check` would write a
// different en.json, a locale catalog's keys differ from en.json, or `botsMessages` has unused keys.
// Needs no GT credentials or network.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { InboxRejectionCode } from "@t3tools/contracts";
import ts from "typescript-legacy";

const APPS = ["apps/web", "apps/mobile", "apps/desktop"];
const SOURCE_ROOTS = ["apps", "packages"];
const SKIP_DIRS = new Set(["node_modules", "dist", "dist-electron", ".git", ".vite-plus"]);
const BOTS_MESSAGES_REL = "apps/web/src/bots/messages.ts";
const root = NodePath.resolve(import.meta.dirname, "..");

function walkTsFiles(dir: string, out: Array<string> = []): Array<string> {
  for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = NodePath.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkTsFiles(full, out);
    } else if (/\.(?:ts|tsx|mts|cts)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) {
      out.push(full);
    }
  }
  return out;
}

function resolveImportToFile(fromFile: string, specifier: string): string | null {
  if (!specifier.startsWith(".")) return null;
  const base = NodePath.resolve(NodePath.dirname(fromFile), specifier);
  for (const candidate of [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    NodePath.join(base, "index.ts"),
    NodePath.join(base, "index.tsx"),
  ]) {
    if (NodeFS.existsSync(candidate) && NodeFS.statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return null;
}

function collectDeclaredBotsMessageKeys(sf: ts.SourceFile): Array<string> {
  const keys: Array<string> = [];
  const visit = (node: ts.Node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === "botsMessages" &&
      node.initializer
    ) {
      let init: ts.Expression = node.initializer;
      while (
        ts.isAsExpression(init) ||
        ts.isSatisfiesExpression(init) ||
        ts.isParenthesizedExpression(init)
      ) {
        init = init.expression;
      }
      if (ts.isObjectLiteralExpression(init)) {
        for (const prop of init.properties) {
          if (
            ts.isPropertyAssignment(prop) &&
            (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))
          ) {
            keys.push(prop.name.text);
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return keys;
}

function collectUsedKeysFromFile(
  sf: ts.SourceFile,
  directNames: ReadonlySet<string>,
  namespaceNames: ReadonlySet<string>,
  usedKeys: Set<string>,
  allowsRejectionCodeLookup: boolean,
) {
  const isBotsMessagesExpr = (expr: ts.Expression): boolean => {
    if (ts.isIdentifier(expr) && directNames.has(expr.text)) return true;
    if (
      ts.isPropertyAccessExpression(expr) &&
      ts.isIdentifier(expr.expression) &&
      namespaceNames.has(expr.expression.text) &&
      expr.name.text === "botsMessages"
    ) {
      return true;
    }
    return false;
  };

  const visit = (node: ts.Node) => {
    if (ts.isPropertyAccessExpression(node) && isBotsMessagesExpr(node.expression)) {
      usedKeys.add(node.name.text);
    } else if (ts.isElementAccessExpression(node) && isBotsMessagesExpr(node.expression)) {
      if (
        ts.isStringLiteral(node.argumentExpression) ||
        ts.isNoSubstitutionTemplateLiteral(node.argumentExpression)
      ) {
        usedKeys.add(node.argumentExpression.text);
      } else if (allowsRejectionCodeLookup) {
        for (const code of InboxRejectionCode.literals) {
          usedKeys.add(code);
        }
      }
    } else if (
      ts.isVariableDeclaration(node) &&
      ts.isObjectBindingPattern(node.name) &&
      node.initializer &&
      isBotsMessagesExpr(node.initializer)
    ) {
      for (const element of node.name.elements) {
        if (element.propertyName) {
          if (ts.isIdentifier(element.propertyName) || ts.isStringLiteral(element.propertyName)) {
            usedKeys.add(element.propertyName.text);
          }
        } else if (ts.isIdentifier(element.name)) {
          usedKeys.add(element.name.text);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

function findUnusedBotsMessages(): ReadonlyArray<string> {
  const messagesFile = NodePath.join(root, BOTS_MESSAGES_REL);
  const messagesText = NodeFS.readFileSync(messagesFile, "utf8");
  const messagesSf = ts.createSourceFile(messagesFile, messagesText, ts.ScriptTarget.Latest, true);
  const declaredKeys = collectDeclaredBotsMessageKeys(messagesSf);
  const usedKeys = new Set<string>();

  // Count intra-file references such as runStatusMessages pointing to botsMessages.*.
  collectUsedKeysFromFile(messagesSf, new Set(["botsMessages"]), new Set(), usedKeys, false);

  const sourceFiles = SOURCE_ROOTS.flatMap((dir) => walkTsFiles(NodePath.join(root, dir)));
  for (const file of sourceFiles) {
    if (file === messagesFile) continue;
    const text = NodeFS.readFileSync(file, "utf8");
    if (!text.includes("messages")) continue;
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const directNames = new Set<string>();
    const namespaceNames = new Set<string>();
    let importsInboxRejectionCode = false;

    for (const stmt of sf.statements) {
      if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
      const bindings = stmt.importClause?.namedBindings;
      if (!bindings) continue;
      const spec = stmt.moduleSpecifier.text;
      if (
        spec === "@t3tools/contracts" &&
        ts.isNamedImports(bindings) &&
        bindings.elements.some((el) => (el.propertyName ?? el.name).text === "InboxRejectionCode")
      ) {
        importsInboxRejectionCode = true;
      }
      if (resolveImportToFile(file, spec) !== messagesFile) continue;
      if (ts.isNamedImports(bindings)) {
        for (const el of bindings.elements) {
          const importedName = (el.propertyName ?? el.name).text;
          if (importedName === "botsMessages") {
            directNames.add(el.name.text);
          }
        }
      } else if (ts.isNamespaceImport(bindings)) {
        namespaceNames.add(bindings.name.text);
      }
    }

    if (directNames.size > 0 || namespaceNames.size > 0) {
      collectUsedKeysFromFile(sf, directNames, namespaceNames, usedKeys, importsInboxRejectionCode);
    }
  }

  return declaredKeys.filter((key) => !usedKeys.has(key));
}

let catalogFailed = false;
for (const app of APPS) {
  // The gt CLI runs through Node because the `.bin/gt` shim is a shell script Windows cannot spawn.
  const gt = NodeChildProcess.spawnSync(
    process.execPath,
    ["node_modules/gt/bin/main.js", "generate", "--check"],
    { cwd: NodePath.join(root, app), encoding: "utf8" },
  );
  if (gt.status !== 0) {
    catalogFailed = true;
    console.error(`${app}: catalogs are out of date\n${gt.stdout}${gt.stderr}`);
  }
}

const unusedBotsKeys = findUnusedBotsMessages();
if (unusedBotsKeys.length > 0) {
  console.error(
    `${BOTS_MESSAGES_REL}: unused botsMessages keys (${unusedBotsKeys.length}):\n${unusedBotsKeys.map((key) => `  - ${key}`).join("\n")}`,
  );
}

if (catalogFailed || unusedBotsKeys.length > 0) {
  if (catalogFailed) {
    console.error(
      "\nRun `vp run i18n:generate` in the app, then translate any new keys in every locale catalog.",
    );
  }
  if (unusedBotsKeys.length > 0) {
    console.error(
      `\nRemove the unused keys from ${BOTS_MESSAGES_REL}, then run \`vp run i18n:generate\` in apps/web.`,
    );
  }
  process.exitCode = 1;
} else {
  console.log(`i18n catalogs match the source in ${APPS.join(", ")}.`);
}

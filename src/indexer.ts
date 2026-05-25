import * as fs from "fs";
import * as path from "path";
import * as ts from "typescript";

import { ControllerInfo, HandlerInfo, HTTP_VERBS, HttpVerb, ModuleInfo } from "./types";

const VERB_SET = new Set<string>(HTTP_VERBS);

/** Read a string literal, or an array of string literals, from an expression. */
function readStringArg(expr: ts.Expression | undefined): string[] {
  if (!expr) {
    return [""];
  }
  if (ts.isStringLiteralLike(expr)) {
    return [expr.text];
  }
  if (ts.isArrayLiteralExpression(expr)) {
    const out: string[] = [];
    for (const el of expr.elements) {
      if (ts.isStringLiteralLike(el)) {
        out.push(el.text);
      }
    }
    return out.length ? out : [""];
  }
  // @Controller({ path: "x" }) form
  if (ts.isObjectLiteralExpression(expr)) {
    for (const prop of expr.properties) {
      if (
        ts.isPropertyAssignment(prop) &&
        prop.name &&
        ts.isIdentifier(prop.name) &&
        prop.name.text === "path"
      ) {
        return readStringArg(prop.initializer);
      }
    }
  }
  return [""];
}

function getDecorators(node: ts.Node): readonly ts.Decorator[] {
  // ts.canHaveDecorators / getDecorators is the supported path on TS 5.x
  if (ts.canHaveDecorators(node)) {
    return ts.getDecorators(node) ?? [];
  }
  return [];
}

/** Returns the call expression of a decorator, e.g. `Get("/x")` -> CallExpression. */
function decoratorCall(dec: ts.Decorator): ts.CallExpression | undefined {
  return ts.isCallExpression(dec.expression) ? dec.expression : undefined;
}

/** Decorator name as written, e.g. `Get`, handles `common.Get` too. */
function decoratorName(dec: ts.Decorator): string | undefined {
  const expr = ts.isCallExpression(dec.expression) ? dec.expression.expression : dec.expression;
  if (ts.isIdentifier(expr)) {
    return expr.text;
  }
  if (ts.isPropertyAccessExpression(expr)) {
    return expr.name.text;
  }
  return undefined;
}

function lineOf(sf: ts.SourceFile, node: ts.Node): number {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

/** Parse a single *.controller.ts file into zero or more ControllerInfo. */
export function parseControllerFile(filePath: string): ControllerInfo[] {
  const source = safeRead(filePath);
  if (source === undefined) {
    return [];
  }
  const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true);
  const controllers: ControllerInfo[] = [];

  const visit = (node: ts.Node) => {
    if (ts.isClassDeclaration(node) && node.name) {
      const decs = getDecorators(node);
      const controllerDec = decs.find((d) => decoratorName(d) === "Controller");
      if (controllerDec) {
        const call = decoratorCall(controllerDec);
        const controllerPaths = readStringArg(call?.arguments[0]);
        const handlers: HandlerInfo[] = [];

        for (const member of node.members) {
          if (!ts.isMethodDeclaration(member) || !member.name) {
            continue;
          }
          for (const dec of getDecorators(member)) {
            const name = decoratorName(dec);
            if (!name) {
              continue;
            }
            const verb = name.toUpperCase();
            if (!VERB_SET.has(verb)) {
              continue;
            }
            const call2 = decoratorCall(dec);
            const methodPaths = readStringArg(call2?.arguments[0]);
            handlers.push({
              verb: verb as HttpVerb,
              methodPaths,
              methodName: ts.isIdentifier(member.name) ? member.name.text : member.name.getText(sf),
              line: lineOf(sf, dec),
            });
          }
        }

        controllers.push({
          className: node.name.text,
          controllerPaths,
          handlers,
          filePath,
          classLine: lineOf(sf, node),
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return controllers;
}

/**
 * Build a map of locally-imported identifier -> resolved absolute file path,
 * for relative imports only. Used to disambiguate same-named classes that live
 * in different files (e.g. several `BusinessDirectoryModule`s).
 */
function buildImportMap(sf: ts.SourceFile, filePath: string): Map<string, string> {
  const dir = path.dirname(filePath);
  const map = new Map<string, string>();
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) {
      continue;
    }
    const spec = stmt.moduleSpecifier.text;
    if (!spec.startsWith(".")) {
      continue; // external/aliased import — cannot resolve to a file cheaply
    }
    const resolved = resolveImport(dir, spec);
    if (!resolved) {
      continue;
    }
    const bindings = stmt.importClause?.namedBindings;
    if (bindings && ts.isNamedImports(bindings)) {
      for (const el of bindings.elements) {
        map.set(el.name.text, resolved);
      }
    }
  }
  return map;
}

function resolveImport(dir: string, spec: string): string | undefined {
  const base = path.resolve(dir, spec);
  const candidates = [base + ".ts", base + ".tsx", path.join(base, "index.ts")];
  for (const c of candidates) {
    if (fs.existsSync(c)) {
      return c;
    }
  }
  return undefined;
}

/**
 * Parse a *.module.ts file. Returns:
 *  - modules: the @Module classes, the controller class names they declare, and
 *    the resolved file paths of those controllers
 *  - routerPrefixes: resolved module FILE PATH -> set of route prefixes
 *    (keyed by file, not class name, to avoid same-name collisions)
 */
export function parseModuleFile(filePath: string): {
  modules: ModuleInfo[];
  routerPrefixes: Map<string, Set<string>>;
} {
  const source = safeRead(filePath);
  const modules: ModuleInfo[] = [];
  const routerPrefixes = new Map<string, Set<string>>();
  if (source === undefined) {
    return { modules, routerPrefixes };
  }
  const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true);
  const importMap = buildImportMap(sf, filePath);

  // 1. Collect top-level `const x = [ ...identifiers ]` arrays so we can expand
  //    `controllers: [...someArray]` spreads.
  const arrayConsts = new Map<string, ts.ArrayLiteralExpression>();
  const collectConsts = (node: ts.Node) => {
    if (ts.isVariableStatement(node)) {
      for (const decl of node.declarationList.declarations) {
        if (
          ts.isIdentifier(decl.name) &&
          decl.initializer &&
          ts.isArrayLiteralExpression(decl.initializer)
        ) {
          arrayConsts.set(decl.name.text, decl.initializer);
        }
      }
    }
    ts.forEachChild(node, collectConsts);
  };
  collectConsts(sf);

  // Resolve an array literal's elements to a flat list of identifier names,
  // expanding spreads of known const arrays (recursively, with cycle guard).
  const resolveControllerNames = (
    arr: ts.ArrayLiteralExpression,
    seen = new Set<ts.ArrayLiteralExpression>(),
  ): string[] => {
    if (seen.has(arr)) {
      return [];
    }
    seen.add(arr);
    const names: string[] = [];
    for (const el of arr.elements) {
      if (ts.isIdentifier(el)) {
        names.push(el.text);
      } else if (ts.isSpreadElement(el)) {
        const target = el.expression;
        if (ts.isIdentifier(target) && arrayConsts.has(target.text)) {
          names.push(...resolveControllerNames(arrayConsts.get(target.text)!, seen));
        } else if (ts.isArrayLiteralExpression(target)) {
          names.push(...resolveControllerNames(target, seen));
        }
      }
    }
    return names;
  };

  // 2. Find @Module classes and read their `controllers` property.
  const visit = (node: ts.Node) => {
    if (ts.isClassDeclaration(node) && node.name) {
      const moduleDec = getDecorators(node).find((d) => decoratorName(d) === "Module");
      if (moduleDec) {
        const call = decoratorCall(moduleDec);
        const arg = call?.arguments[0];
        const controllerClasses: string[] = [];
        if (arg && ts.isObjectLiteralExpression(arg)) {
          for (const prop of arg.properties) {
            if (
              ts.isPropertyAssignment(prop) &&
              prop.name &&
              ts.isIdentifier(prop.name) &&
              prop.name.text === "controllers" &&
              ts.isArrayLiteralExpression(prop.initializer)
            ) {
              controllerClasses.push(...resolveControllerNames(prop.initializer));
            }
          }
        }
        const controllerFiles = controllerClasses
          .map((name) => importMap.get(name))
          .filter((p): p is string => typeof p === "string");
        modules.push({ className: node.name.text, controllerClasses, controllerFiles, filePath });
      }
    }

    // 3. Find RouterModule.register([ { path, module }, ... ]) calls.
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "register" &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === "RouterModule"
    ) {
      const arg = node.arguments[0];
      if (arg && ts.isArrayLiteralExpression(arg)) {
        collectRouterEntries(arg, "", routerPrefixes, importMap);
      }
    }

    ts.forEachChild(node, visit);
  };
  visit(sf);

  return { modules, routerPrefixes };
}

/**
 * Recursively walk RouterModule entries, accumulating nested `children` prefixes.
 * Keys the output by the resolved module FILE PATH (via importMap) when possible,
 * falling back to the class name prefixed with "name:" if the import is unresolved.
 */
function collectRouterEntries(
  arr: ts.ArrayLiteralExpression,
  parentPrefix: string,
  out: Map<string, Set<string>>,
  importMap: Map<string, string>,
) {
  for (const el of arr.elements) {
    if (!ts.isObjectLiteralExpression(el)) {
      continue;
    }
    let pathValue = "";
    let moduleName: string | undefined;
    let children: ts.ArrayLiteralExpression | undefined;
    for (const prop of el.properties) {
      if (!ts.isPropertyAssignment(prop) || !prop.name || !ts.isIdentifier(prop.name)) {
        continue;
      }
      if (prop.name.text === "path" && ts.isStringLiteralLike(prop.initializer)) {
        pathValue = prop.initializer.text;
      } else if (prop.name.text === "module" && ts.isIdentifier(prop.initializer)) {
        moduleName = prop.initializer.text;
      } else if (prop.name.text === "children" && ts.isArrayLiteralExpression(prop.initializer)) {
        children = prop.initializer;
      }
    }
    const fullPrefix = joinPath(parentPrefix, pathValue);
    if (moduleName) {
      const key = importMap.get(moduleName) ?? "name:" + moduleName;
      if (!out.has(key)) {
        out.set(key, new Set());
      }
      out.get(key)!.add(fullPrefix);
    }
    if (children) {
      collectRouterEntries(children, fullPrefix, out, importMap);
    }
  }
}

function joinPath(a: string, b: string): string {
  const parts = `${a}/${b}`.split("/").filter((s) => s.length > 0);
  return parts.join("/");
}

function safeRead(filePath: string): string | undefined {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return undefined;
  }
}

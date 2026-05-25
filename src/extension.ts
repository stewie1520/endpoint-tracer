import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";

import { parseControllerFile, parseModuleFile } from "./indexer";
import { matchEndpoint, parseQuery } from "./matcher";
import { buildRouteTable } from "./resolver";
import { ControllerInfo, ModuleInfo, ResolvedRoute, RouteMatch } from "./types";

class RouteIndex {
  private routes: ResolvedRoute[] = [];
  private building = false;
  private builtOnce = false;
  readonly onDidChange = new vscode.EventEmitter<void>();

  get size(): number {
    return this.routes.length;
  }
  get ready(): boolean {
    return this.builtOnce;
  }

  getRoutes(): ResolvedRoute[] {
    return this.routes;
  }

  /** Resolve the base directories to scan from the configured source roots. */
  private resolveScanDirs(): string[] {
    const folders = vscode.workspace.workspaceFolders ?? [];
    const patterns = vscode.workspace
      .getConfiguration("endpointTracer")
      .get<string[]>("sourceRoots", ["src", "apps/*/src", "libs/*/src", "packages/*/src"]);

    const dirs: string[] = [];
    for (const folder of folders) {
      const root = folder.uri.fsPath;
      let matchedForFolder = false;
      for (const pattern of patterns) {
        for (const candidate of expandPattern(root, pattern)) {
          if (safeIsDir(candidate)) {
            dirs.push(candidate);
            matchedForFolder = true;
          }
        }
      }
      // Fall back to the folder root if nothing matched.
      if (!matchedForFolder) {
        dirs.push(root);
      }
    }
    return [...new Set(dirs)];
  }

  async build(): Promise<void> {
    if (this.building) {
      return;
    }
    this.building = true;
    try {
      const scanDirs = this.resolveScanDirs();
      const controllers: ControllerInfo[] = [];
      const modules: ModuleInfo[] = [];
      const routerPrefixes = new Map<string, Set<string>>();

      for (const dir of scanDirs) {
        for (const file of walk(dir)) {
          if (file.endsWith(".controller.ts")) {
            controllers.push(...parseControllerFile(file));
          } else if (file.endsWith(".module.ts")) {
            const { modules: mods, routerPrefixes: prefixes } = parseModuleFile(file);
            modules.push(...mods);
            for (const [k, set] of prefixes) {
              if (!routerPrefixes.has(k)) {
                routerPrefixes.set(k, new Set());
              }
              for (const v of set) {
                routerPrefixes.get(k)!.add(v);
              }
            }
          }
        }
      }

      this.routes = buildRouteTable(controllers, modules, routerPrefixes);
      this.builtOnce = true;
      this.onDidChange.fire();
    } finally {
      this.building = false;
    }
  }
}

/** Expand a source-root pattern, supporting a single `*` directory segment. */
function expandPattern(root: string, pattern: string): string[] {
  const segments = pattern.split("/");
  const starIndex = segments.indexOf("*");
  if (starIndex === -1) {
    return [path.join(root, ...segments)];
  }
  const before = segments.slice(0, starIndex);
  const after = segments.slice(starIndex + 1);
  const baseDir = path.join(root, ...before);
  if (!safeIsDir(baseDir)) {
    return [];
  }
  const out: string[] = [];
  for (const entry of safeReadDir(baseDir)) {
    const child = path.join(baseDir, entry);
    if (safeIsDir(child)) {
      out.push(path.join(child, ...after));
    }
  }
  return out;
}

const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "out", "coverage", ".turbo", "migrations"]);

/** Recursively collect *.controller.ts / *.module.ts under a directory. */
function* walk(dir: string): Generator<string> {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) {
        continue;
      }
      yield* walk(full);
    } else if (entry.isFile() && (full.endsWith(".controller.ts") || full.endsWith(".module.ts"))) {
      yield full;
    }
  }
}

function safeIsDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}
function safeReadDir(p: string): string[] {
  try {
    return fs.readdirSync(p);
  } catch {
    return [];
  }
}

// --- Webview view -----------------------------------------------------------

interface MatchPayload {
  verb: string;
  fullPath: string;
  controllerClass: string;
  methodName: string;
  fileLabel: string;
  filePath: string;
  line: number;
  exact: boolean;
  modulePrefix: string;
  controllerPath: string;
  methodPath: string;
  params: Record<string, string>;
}

class TracerViewProvider implements vscode.WebviewViewProvider {
  private view?: vscode.WebviewView;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly index: RouteIndex,
  ) {
    index.onDidChange.event(() => this.postStatus());
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [this.context.extensionUri],
    };
    view.webview.html = this.html(view.webview);

    view.webview.onDidReceiveMessage(async (msg) => {
      if (msg.type === "trace") {
        await this.runTrace(msg.value as string);
      } else if (msg.type === "open") {
        await openMatch(msg.filePath as string, msg.line as number);
      } else if (msg.type === "reindex") {
        await this.index.build();
        this.postStatus();
      } else if (msg.type === "ready") {
        this.postStatus();
      }
    });
  }

  focusInput(): void {
    this.view?.show?.(true);
  }

  private postStatus(): void {
    this.view?.webview.postMessage({
      type: "status",
      ready: this.index.ready,
      count: this.index.size,
    });
  }

  private async runTrace(input: string): Promise<void> {
    if (!this.index.ready) {
      await this.index.build();
    }
    const query = parseQuery(input);
    const limit = vscode.workspace.getConfiguration("endpointTracer").get<number>("maxResults", 30);
    const matches = matchEndpoint(query, this.index.getRoutes(), limit);
    this.view?.webview.postMessage({
      type: "results",
      query: { verb: query.verb ?? null, path: query.path },
      matches: matches.map((m) => toPayload(m)),
    });
  }

  private html(webview: vscode.Webview): string {
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, "media", "main.js"),
    );
    const styleUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, "media", "style.css"),
    );
    const nonce = String(Math.random()).slice(2);
    return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';" />
  <link href="${styleUri}" rel="stylesheet" />
</head>
<body>
  <div class="bar">
    <textarea id="endpoint" rows="2" placeholder="http://localhost:3000/users/list?search=  ·  or  ·  POST /orders/:orderId/items"></textarea>
    <button id="trace">Trace endpoint</button>
  </div>
  <div id="status" class="status"></div>
  <div id="results"></div>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }
}

function toPayload(m: RouteMatch): MatchPayload {
  return {
    verb: m.route.verb,
    fullPath: m.route.fullPath,
    controllerClass: m.route.controllerClass,
    methodName: m.route.methodName,
    fileLabel: vscode.workspace.asRelativePath(m.route.filePath),
    filePath: m.route.filePath,
    line: m.route.line,
    exact: m.exact,
    modulePrefix: m.route.modulePrefix,
    controllerPath: m.route.controllerPath,
    methodPath: m.route.methodPath,
    params: m.params,
  };
}

async function openMatch(filePath: string, line: number): Promise<void> {
  const doc = await vscode.workspace.openTextDocument(filePath);
  const editor = await vscode.window.showTextDocument(doc);
  const pos = new vscode.Position(Math.max(0, line - 1), 0);
  editor.selection = new vscode.Selection(pos, pos);
  editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
}

// --- QuickPick command (alternative to the panel) ---------------------------

async function traceViaQuickPick(index: RouteIndex): Promise<void> {
  const input = await vscode.window.showInputBox({
    prompt: "Endpoint URL or path",
    placeHolder: "http://localhost:3000/users/list?search=  ·  or  ·  POST /orders/:orderId/items",
    ignoreFocusOut: true,
  });
  if (!input) {
    return;
  }
  if (!index.ready) {
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: "Endpoint Tracer: indexing routes…" },
      () => index.build(),
    );
  }
  const query = parseQuery(input);
  const limit = vscode.workspace.getConfiguration("endpointTracer").get<number>("maxResults", 30);
  const matches = matchEndpoint(query, index.getRoutes(), limit);

  if (!matches.length) {
    vscode.window.showWarningMessage(`Endpoint Tracer: no controller found for ${query.path}`);
    return;
  }

  const items = matches.map((m) => ({
    label: `$(${m.exact ? "check" : "search"}) [${m.route.verb}] ${m.route.fullPath}`,
    description: m.route.controllerClass + "." + m.route.methodName,
    detail: vscode.workspace.asRelativePath(m.route.filePath) + ":" + m.route.line,
    match: m,
  }));

  const picked = await vscode.window.showQuickPick(items, {
    title: matches[0].exact ? "Matching controllers" : "Closest matches (no exact route)",
    matchOnDescription: true,
    matchOnDetail: true,
  });
  if (picked) {
    await openMatch(picked.match.route.filePath, picked.match.route.line);
  }
}

export function activate(context: vscode.ExtensionContext): void {
  const index = new RouteIndex();
  // Kick off indexing in the background.
  void index.build();

  const provider = new TracerViewProvider(context, index);

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider("endpointTracer.panel", provider),
    vscode.commands.registerCommand("endpointTracer.trace", () => traceViaQuickPick(index)),
    vscode.commands.registerCommand("endpointTracer.reindex", async () => {
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: "Endpoint Tracer: rebuilding route index…" },
        () => index.build(),
      );
      vscode.window.showInformationMessage(`Endpoint Tracer: indexed ${index.size} routes.`);
    }),
  );

  // Rebuild when controllers or modules change.
  const watcher = vscode.workspace.createFileSystemWatcher("**/*.{controller,module}.ts");
  const rebuild = debounce(() => void index.build(), 800);
  watcher.onDidChange(rebuild);
  watcher.onDidCreate(rebuild);
  watcher.onDidDelete(rebuild);
  context.subscriptions.push(watcher);
}

export function deactivate(): void {
  /* no-op */
}

function debounce(fn: () => void, ms: number): () => void {
  let t: NodeJS.Timeout | undefined;
  return () => {
    if (t) {
      clearTimeout(t);
    }
    t = setTimeout(fn, ms);
  };
}

import { ControllerInfo, ModuleInfo, ResolvedRoute } from "./types";

/** Join path fragments, collapsing slashes and dropping empty parts. */
export function joinSegments(...parts: string[]): string {
  const segs = parts
    .join("/")
    .split("/")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return "/" + segs.join("/");
}

export function toSegments(path: string): string[] {
  return path.split("/").map((s) => s.trim()).filter((s) => s.length > 0);
}

/**
 * Build the full route table by combining:
 *   module RouterModule prefix  +  @Controller path  +  method decorator path
 *
 * A controller may belong to multiple modules and a module may be registered
 * under multiple prefixes, so a single handler can yield several routes.
 */
export function buildRouteTable(
  controllers: ControllerInfo[],
  modules: ModuleInfo[],
  routerPrefixes: Map<string, Set<string>>,
): ResolvedRoute[] {
  // controller FILE PATH -> set of route prefixes that apply (via its module(s)).
  // Keying by file path avoids collisions between same-named modules/controllers.
  const controllerPrefixes = new Map<string, Set<string>>();
  const addPrefix = (file: string, p: string) => {
    if (!controllerPrefixes.has(file)) {
      controllerPrefixes.set(file, new Set());
    }
    controllerPrefixes.get(file)!.add(p);
  };

  for (const mod of modules) {
    // A module's prefixes come from RouterModule.register entries that referenced
    // it. Those are keyed by the module's own file path (preferred) or class name.
    const byFile = routerPrefixes.get(mod.filePath);
    const byName = routerPrefixes.get("name:" + mod.className);
    const prefixes = new Set<string>([...(byFile ?? []), ...(byName ?? [])]);
    if (!prefixes.size) {
      continue;
    }
    for (const ctrlFile of mod.controllerFiles) {
      for (const p of prefixes) {
        addPrefix(ctrlFile, p);
      }
    }
  }

  const routes: ResolvedRoute[] = [];

  for (const ctrl of controllers) {
    // If no RouterModule prefix applies, the controller routes at root
    // (e.g. status controllers, or modules registered without a path).
    const prefixSet = controllerPrefixes.get(ctrl.filePath);
    const prefixes = prefixSet && prefixSet.size ? [...prefixSet] : [""];

    for (const prefix of prefixes) {
      for (const cPath of ctrl.controllerPaths) {
        for (const handler of ctrl.handlers) {
          for (const mPath of handler.methodPaths) {
            const fullPath = joinSegments(prefix, cPath, mPath);
            routes.push({
              verb: handler.verb,
              fullPath,
              segments: toSegments(fullPath),
              controllerClass: ctrl.className,
              methodName: handler.methodName,
              filePath: ctrl.filePath,
              line: handler.line,
              modulePrefix: prefix,
              controllerPath: cPath,
              methodPath: mPath,
            });
          }
        }
      }
    }
  }

  return routes;
}

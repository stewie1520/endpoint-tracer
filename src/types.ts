/** HTTP verbs recognised on controller methods. */
export type HttpVerb = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "OPTIONS" | "HEAD" | "ALL";

export const HTTP_VERBS: HttpVerb[] = ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD", "ALL"];

/** A single HTTP handler method extracted from a controller class. */
export interface HandlerInfo {
  verb: HttpVerb;
  /** Raw path argument(s) given to the method decorator, e.g. "/list-cargoes". */
  methodPaths: string[];
  /** Method name, e.g. "listCargoTypes". */
  methodName: string;
  /** 1-based line of the method decorator. */
  line: number;
}

/** A controller class parsed from a *.controller.ts file. */
export interface ControllerInfo {
  className: string;
  /** Path(s) declared on @Controller(...). Empty string means root. */
  controllerPaths: string[];
  handlers: HandlerInfo[];
  filePath: string;
  /** 1-based line of the class declaration. */
  classLine: number;
}

/** A module parsed from a *.module.ts file. */
export interface ModuleInfo {
  className: string;
  /** Controller class names declared in the module's `controllers: [...]`. */
  controllerClasses: string[];
  /** Resolved absolute file paths of those controller classes (best-effort via import map). */
  controllerFiles: string[];
  filePath: string;
}

/**
 * A fully-resolved route: module prefix + controller path + method path,
 * tied back to the source handler so we can navigate to it.
 */
export interface ResolvedRoute {
  verb: HttpVerb;
  /** Normalised full path, e.g. "/users/:id/orders". Param segments kept as ":id". */
  fullPath: string;
  /** Path segments (no leading/trailing slash). */
  segments: string[];
  controllerClass: string;
  methodName: string;
  filePath: string;
  line: number;
  /** Prefix contributed by a RouterModule registration, if any. */
  modulePrefix: string;
  controllerPath: string;
  methodPath: string;
}

/** A route ranked against a queried endpoint. */
export interface RouteMatch {
  route: ResolvedRoute;
  /** Higher is better. */
  score: number;
  /** True when every segment of the query lined up with the template. */
  exact: boolean;
  /** Captured path-param values, e.g. { namespaceId: "0355..." }. */
  params: Record<string, string>;
  /** How many leading segments matched (for partial ranking). */
  matchedLeading: number;
}

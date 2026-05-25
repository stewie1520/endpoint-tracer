import { HTTP_VERBS, HttpVerb, ResolvedRoute, RouteMatch } from "./types";

const VERB_SET = new Set<string>(HTTP_VERBS);

export interface ParsedQuery {
  verb?: HttpVerb;
  segments: string[];
  /** The path used for display, normalised. */
  path: string;
}

/**
 * Normalise whatever the user pasted into a verb (optional) + path segments.
 * Accepts:
 *   - full URLs: http://localhost:3000/users/list?search=
 *   - bare paths: /orders/0355.../items
 *   - "GET /foo" / "POST http://..."
 */
export function parseQuery(input: string): ParsedQuery {
  let raw = input.trim();
  let verb: HttpVerb | undefined;

  // Leading verb token, e.g. "GET /foo".
  const verbMatch = raw.match(/^([a-zA-Z]+)\s+(.*)$/);
  if (verbMatch && VERB_SET.has(verbMatch[1].toUpperCase())) {
    verb = verbMatch[1].toUpperCase() as HttpVerb;
    raw = verbMatch[2].trim();
  }

  // Strip scheme + host if present.
  let pathPart = raw;
  const urlMatch = raw.match(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/]+(\/.*)?$/);
  if (urlMatch) {
    pathPart = urlMatch[1] ?? "/";
  }

  // Drop query string and hash.
  pathPart = pathPart.split("?")[0].split("#")[0];

  // Decode percent-encoding where possible.
  let decoded = pathPart;
  try {
    decoded = decodeURIComponent(pathPart);
  } catch {
    /* keep raw */
  }

  const segments = decoded.split("/").map((s) => s.trim()).filter((s) => s.length > 0);
  return { verb, segments, path: "/" + segments.join("/") };
}

function isParam(seg: string): boolean {
  return seg.startsWith(":");
}

function isSplat(seg: string): boolean {
  // NestJS wildcard segment: "*", "*path", "{*splat}" etc.
  return seg === "*" || seg.startsWith("*") || (seg.startsWith("{") && seg.includes("*"));
}

function paramName(seg: string): string {
  return seg.replace(/^:/, "").replace(/\?$/, "");
}

/**
 * Try to match a query against one route template.
 * Returns null if the literal segments don't line up.
 */
function matchRoute(query: ParsedQuery, route: ResolvedRoute): RouteMatch | null {
  const q = query.segments;
  const t = route.segments;
  const params: Record<string, string> = {};

  let qi = 0;
  let ti = 0;
  let literalMatches = 0;
  let paramMatches = 0;
  let matchedLeading = 0;
  let leadingBroken = false;

  while (ti < t.length && qi < q.length) {
    const tSeg = t[ti];
    const qSeg = q[qi];

    if (isSplat(tSeg)) {
      // Splat consumes the rest of the query.
      params[paramName(tSeg) || "wildcard"] = q.slice(qi).join("/");
      qi = q.length;
      ti = t.length;
      break;
    }

    if (isParam(tSeg)) {
      params[paramName(tSeg)] = qSeg;
      paramMatches++;
      if (!leadingBroken) {
        matchedLeading++;
      }
    } else if (tSeg.toLowerCase() === qSeg.toLowerCase()) {
      literalMatches++;
      if (!leadingBroken) {
        matchedLeading++;
      }
    } else {
      leadingBroken = true;
      // Literal mismatch -> not a structural match. Bail.
      return partialOnly(query, route, matchedLeading);
    }
    qi++;
    ti++;
  }

  const consumedAll = qi === q.length && ti === t.length;

  if (!consumedAll) {
    // Different lengths -> only a partial (prefix) match is possible.
    return partialOnly(query, route, matchedLeading);
  }

  // Verb handling: when the user supplied a verb, it must match (ALL matches any).
  let verbScore = 0;
  if (query.verb) {
    if (route.verb !== query.verb && route.verb !== "ALL") {
      return null;
    }
    verbScore = 5;
  }

  const score =
    1000 + // exact structural match baseline
    literalMatches * 10 -
    paramMatches * 1 + // prefer fewer params when otherwise equal
    verbScore;

  return {
    route,
    score,
    exact: true,
    params,
    matchedLeading,
  };
}

/** When not an exact match, expose how far the leading segments aligned. */
function partialOnly(query: ParsedQuery, route: ResolvedRoute, matchedLeading: number): RouteMatch | null {
  if (matchedLeading < 1) {
    return null;
  }
  if (query.verb && route.verb !== query.verb && route.verb !== "ALL") {
    return null;
  }
  return {
    route,
    score: matchedLeading * 10,
    exact: false,
    params: {},
    matchedLeading,
  };
}

/** Rank all routes against the query. Exact matches first, best-scored on top. */
export function matchEndpoint(query: ParsedQuery, routes: ResolvedRoute[], limit: number): RouteMatch[] {
  const matches: RouteMatch[] = [];
  for (const route of routes) {
    const m = matchRoute(query, route);
    if (m) {
      matches.push(m);
    }
  }

  matches.sort((a, b) => {
    if (a.exact !== b.exact) {
      return a.exact ? -1 : 1;
    }
    if (b.score !== a.score) {
      return b.score - a.score;
    }
    // Stable-ish tiebreak by path then verb.
    if (a.route.fullPath !== b.route.fullPath) {
      return a.route.fullPath.localeCompare(b.route.fullPath);
    }
    return a.route.verb.localeCompare(b.route.verb);
  });

  // If there are exact matches, don't dilute with partials.
  const hasExact = matches.some((m) => m.exact);
  const filtered = hasExact ? matches.filter((m) => m.exact) : matches;

  return filtered.slice(0, limit);
}

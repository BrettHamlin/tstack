import { defaultHttpRequest, type HttpRequestFn, type HttpResponseLike } from "./github_app.ts";

export { defaultHttpRequest, type HttpRequestFn, type HttpResponseLike };

export const DEFAULT_GITHUB_API_URL = "https://api.github.com";

export interface RulesetBypassActor {
  readonly actor_type: string;
  readonly actor_id: number | null;
  readonly bypass_mode: string;
}

export const L1_RULESET_NAME = "fullsend-lock" as const;
export const L1_APP_BYPASS_ACTOR_TYPE = "Integration" as const;
export const L1_APP_BYPASS_MODE = "always" as const;

export const L1_ADMIN_BYPASS_ACTOR: RulesetBypassActor = {
  actor_type: "RepositoryRole",
  actor_id: 5,
  bypass_mode: "pull_request",
};

export interface L1RulesetPayload {
  readonly name: typeof L1_RULESET_NAME;
  readonly target: "branch";
  readonly enforcement: "active";
  readonly conditions: {
    readonly ref_name: {
      readonly include: readonly ["~DEFAULT_BRANCH"];
      readonly exclude: readonly [];
    };
  };
  readonly rules: readonly [{ readonly type: "update" }];
  readonly bypass_actors: readonly [RulesetBypassActor, RulesetBypassActor];
}

export function parseNumericAppId(appId: string | undefined): number | null {
  if (typeof appId !== "string") return null;
  const trimmed = appId.trim();
  if (!/^[1-9][0-9]*$/u.test(trimmed)) return null;
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num) || num <= 0) return null;
  return num;
}

export function buildL1AppBypassActor(appId: number): RulesetBypassActor {
  return {
    actor_type: L1_APP_BYPASS_ACTOR_TYPE,
    actor_id: appId,
    bypass_mode: L1_APP_BYPASS_MODE,
  };
}

export function buildL1ExpectedBypassActors(appId: number): readonly [RulesetBypassActor, RulesetBypassActor] {
  return [buildL1AppBypassActor(appId), L1_ADMIN_BYPASS_ACTOR];
}

export function buildL1RulesetPayload(appId: number): L1RulesetPayload {
  return {
    name: L1_RULESET_NAME,
    target: "branch",
    enforcement: "active",
    conditions: {
      ref_name: {
        include: ["~DEFAULT_BRANCH"],
        exclude: [],
      },
    },
    rules: [{ type: "update" }],
    bypass_actors: [...buildL1ExpectedBypassActors(appId)],
  };
}

function isSameBypassActor(actual: unknown, expected: RulesetBypassActor): boolean {
  if (typeof actual !== "object" || actual === null || Array.isArray(actual)) return false;
  const obj = actual as Record<string, unknown>;
  return (
    obj.actor_type === expected.actor_type &&
    obj.actor_id === expected.actor_id &&
    obj.bypass_mode === expected.bypass_mode
  );
}

export function matchesL1BypassActorsAllowlist(actual: unknown, numericAppId: number): boolean {
  if (!Array.isArray(actual) || actual.length !== 2) return false;
  const expectedApp = buildL1AppBypassActor(numericAppId);
  const [first, second] = actual as [unknown, unknown];
  return (
    (isSameBypassActor(first, expectedApp) && isSameBypassActor(second, L1_ADMIN_BYPASS_ACTOR)) ||
    (isSameBypassActor(first, L1_ADMIN_BYPASS_ACTOR) && isSameBypassActor(second, expectedApp))
  );
}

export function resolveGitHubApiBaseUrl(env: Record<string, string | undefined> = process.env): string {
  const override = env.FULLSEND_GITHUB_API_URL?.trim();
  const base = override || DEFAULT_GITHUB_API_URL;
  return base.replace(/\/+$/u, "");
}

export function getResponseHeader(headers: HttpResponseLike["headers"], name: string): string | undefined {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  if (typeof (headers as Headers).get === "function") {
    const direct = (headers as Headers).get(name);
    if (direct !== null && direct !== undefined) return direct;
    const lower = (headers as Headers).get(target);
    if (lower !== null && lower !== undefined) return lower;
    if (headers instanceof Map) {
      for (const [k, v] of headers.entries()) {
        if (k.toLowerCase() === target) return v;
      }
    }
    return undefined;
  }
  for (const [k, v] of Object.entries(headers as Record<string, string | undefined>)) {
    if (k.toLowerCase() === target) return v;
  }
  return undefined;
}

export function parseNextLinkUrl(linkHeader: string | undefined, baseUrl?: string): string | null {
  if (!linkHeader) return null;
  for (const part of linkHeader.split(",")) {
    const match = part.match(/^\s*<([^>]+)>\s*(.*)$/u);
    if (!match) continue;
    const rawUrl = match[1]!.trim();
    const params = match[2] ?? "";
    const relMatch = params.match(/;\s*rel\s*=\s*(?:"([^"]+)"|'([^']+)'|([^;\s]+))/iu);
    if (!relMatch) continue;
    const relValue = (relMatch[1] ?? relMatch[2] ?? relMatch[3] ?? "").trim().toLowerCase();
    const relTokens = relValue.split(/\s+/u);
    if (!relTokens.includes("next")) continue;
    if (!rawUrl) return null;
    if (rawUrl.startsWith("https://") || rawUrl.startsWith("http://")) {
      return rawUrl;
    }
    if (baseUrl) {
      try {
        return new URL(rawUrl, baseUrl).toString();
      } catch {
        return rawUrl;
      }
    }
    return rawUrl;
  }
  return null;
}

export function githubRestHeaders(token: string, extra?: Record<string, string>): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "tstack-fullsend-driver",
    ...(extra ?? {}),
  };
}

export type GitHubRestErrorKind = "network" | "http" | "json";

export class GitHubRestError extends Error {
  readonly kind: GitHubRestErrorKind;
  readonly url: string;
  readonly status?: number;
  readonly responseBody?: string;

  constructor(opts: {
    readonly kind: GitHubRestErrorKind;
    readonly url: string;
    readonly message: string;
    readonly status?: number;
    readonly responseBody?: string;
  }) {
    super(opts.message);
    this.name = "GitHubRestError";
    this.kind = opts.kind;
    this.url = opts.url;
    this.status = opts.status;
    this.responseBody = opts.responseBody;
  }
}

export interface GitHubRestJsonResponse<T = unknown> {
  readonly status: number;
  readonly headers: HttpResponseLike["headers"];
  readonly data: T;
  readonly rawText: string;
}

function summarizeHttpErrorDetail(bodyText: string): string {
  const trimmed = bodyText.trim();
  if (!trimmed) return "no response body";
  try {
    const parsed = JSON.parse(trimmed) as { message?: unknown };
    if (typeof parsed.message === "string" && parsed.message.trim()) {
      return parsed.message.trim();
    }
  } catch {
    // Fall back to raw response body snippet.
  }
  return trimmed.slice(0, 200);
}

export async function githubRestJsonRequest<T = unknown>(opts: {
  readonly url: string;
  readonly method?: string;
  readonly token: string;
  readonly body?: unknown;
  readonly httpRequest?: HttpRequestFn;
}): Promise<GitHubRestJsonResponse<T>> {
  const httpRequest = opts.httpRequest ?? defaultHttpRequest;
  const method = opts.method ?? "GET";
  const serializedBody = opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
  const headers = githubRestHeaders(
    opts.token,
    serializedBody !== undefined ? { "Content-Type": "application/json" } : undefined,
  );

  let res: HttpResponseLike;
  try {
    res = await httpRequest(opts.url, {
      method,
      headers,
      ...(serializedBody !== undefined ? { body: serializedBody } : {}),
    });
  } catch (err) {
    throw new GitHubRestError({
      kind: "network",
      url: opts.url,
      message: `GitHub REST ${method} ${opts.url} failed: ${err instanceof Error ? err.message : String(err)}`,
    });
  }

  let rawText: string;
  try {
    rawText = await res.text();
  } catch (err) {
    throw new GitHubRestError({
      kind: "network",
      url: opts.url,
      status: res.status,
      message: `Reading GitHub REST response from ${opts.url} failed: ${err instanceof Error ? err.message : String(err)}`,
    });
  }

  if (res.status < 200 || res.status >= 300) {
    throw new GitHubRestError({
      kind: "http",
      url: opts.url,
      status: res.status,
      responseBody: rawText,
      message: `GitHub REST ${method} ${opts.url} returned HTTP ${res.status}: ${summarizeHttpErrorDetail(rawText)}`,
    });
  }

  let data: T;
  try {
    data = JSON.parse(rawText) as T;
  } catch (err) {
    throw new GitHubRestError({
      kind: "json",
      url: opts.url,
      status: res.status,
      responseBody: rawText,
      message: `GitHub REST ${method} ${opts.url} returned invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
    });
  }

  return {
    status: res.status,
    headers: res.headers,
    data,
    rawText,
  };
}

export type GhAuthTokenFn = (env: Record<string, string | undefined>) => string | null;
export type AgentTokenResolver = (env: Record<string, string | undefined>) => Promise<string | null> | string | null;

export function resolveAgentTokenFromGh(env: Record<string, string | undefined> = process.env): string | null {
  const ghBin = env.TSTACK_GH?.trim() || "gh";
  try {
    const proc = Bun.spawnSync([ghBin, "auth", "token"], {
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    if (proc.exitCode !== 0) return null;
    const token = proc.stdout.toString("utf8").trim();
    return token.length > 0 ? token : null;
  } catch {
    return null;
  }
}

export function resolveAgentGitHubToken(
  env: Record<string, string | undefined> = process.env,
  ghAuthTokenFn: GhAuthTokenFn = resolveAgentTokenFromGh,
): string | null {
  const ghToken = env.GH_TOKEN?.trim();
  if (ghToken) return ghToken;
  const githubToken = env.GITHUB_TOKEN?.trim();
  if (githubToken) return githubToken;
  const fromGh = ghAuthTokenFn(env)?.trim();
  return fromGh ? fromGh : null;
}

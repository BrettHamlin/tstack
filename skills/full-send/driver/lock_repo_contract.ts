import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { format } from "node:util";
import { runCli } from "./fullsend.ts";
import type { HttpRequestFn } from "./github_app.ts";
import { resolveGitHubApiBaseUrl } from "./github_rest.ts";

export interface LockRepoHttpMock {
  readonly method: "GET" | "POST";
  readonly url: string;
  readonly token: string;
  readonly outcome: "response" | "network_error";
  readonly status?: number;
  readonly headers?: Record<string, string>;
  readonly json?: unknown;
}

export interface LockRepoScenarioEnv {
  readonly GH_TOKEN?: string;
  readonly GITHUB_TOKEN?: string;
  readonly FULLSEND_GITHUB_APP_ID?: string;
  readonly FULLSEND_GITHUB_API_URL?: string;
}

export type LockRepoDriverConfigFixture =
  | { readonly kind: "missing" }
  | { readonly kind: "missing_parent_dir" }
  | { readonly kind: "raw"; readonly rawText: string }
  | { readonly kind: "parent_is_file" };

export interface LockRepoScenarioInput {
  readonly argv: ReadonlyArray<string>;
  readonly env: LockRepoScenarioEnv;
  readonly ghAuthToken: { readonly exitCode: number; readonly stdout: string } | null;
  readonly driverConfig: LockRepoDriverConfigFixture;
  readonly httpMocks: ReadonlyArray<LockRepoHttpMock>;
}

export interface LockRepoScenarioOutput {
  readonly exitCode: number;
  readonly helpMentionsLockRepo: boolean | null;
  readonly writeRequestCount: number;
  readonly postRulesetUrl: string | null;
  readonly postRulesetToken: string | null;
  readonly postRulesetPayload: Record<string, unknown> | null;
  readonly configExistsAfter: boolean;
  readonly configUnchanged: boolean | null;
  readonly configJsonAfter: Record<string, unknown> | null;
  readonly printedRulesetPayload: Record<string, unknown> | null;
  readonly outputMentionsExistingRulesetId: number | null;
  readonly outputStatesUnchangedAndManualSteps: boolean | null;
  readonly outputMentionsPostCreatedAndNeedsConfigAdd: boolean | null;
  readonly errorReported: boolean;
}

interface RecordedRequest {
  readonly method: string;
  readonly url: string;
  readonly token: string;
  readonly body: string | undefined;
  readonly responseStatus: number | null;
  readonly responseJson: unknown;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractBearerToken(headers: Record<string, string>): string {
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === "authorization") {
      const m = v.trim().match(/^bearer\s+(.+)$/iu);
      return m ? m[1]!.trim() : "";
    }
  }
  return "";
}

function stripOnlyPerPageIfNoPage(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (!parsed.searchParams.has("per_page") || parsed.searchParams.has("page")) return null;
    parsed.searchParams.delete("per_page");
    return parsed.toString();
  } catch {
    return null;
  }
}

function tryParseJsonObject(raw: string | undefined): Record<string, unknown> | null {
  if (raw === undefined) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function extractPrintedJsonBlock(stdout: string): Record<string, unknown> | null {
  const lines = stdout.split(/\r?\n/u);
  const starts: number[] = [];
  const ends: number[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i] === "{") starts.push(i);
    if (lines[i] === "}") ends.push(i);
  }
  if (starts.length !== 1 || ends.length !== 1) return null;
  const start = starts[0]!;
  const end = ends[0]!;
  if (end <= start) return null;
  const block = lines.slice(start, end + 1).join("\n");
  return tryParseJsonObject(block);
}

function isRegularFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export async function evaluateLockRepo(input: LockRepoScenarioInput): Promise<LockRepoScenarioOutput> {
  const workDir = mkdtempSync(join(tmpdir(), "fullsend-lock-repo-eval-"));
  let configPath: string;
  let beforeBytes: Buffer | null = null;

  try {
    if (input.driverConfig.kind === "missing") {
      configPath = join(workDir, "config.json");
    } else if (input.driverConfig.kind === "missing_parent_dir") {
      configPath = join(workDir, "nested", "dir", "config.json");
    } else if (input.driverConfig.kind === "raw") {
      configPath = join(workDir, "config.json");
      beforeBytes = Buffer.from(input.driverConfig.rawText, "utf8");
      writeFileSync(configPath, beforeBytes);
    } else {
      const blockedPath = join(workDir, "blocked");
      writeFileSync(blockedPath, "blocked-parent-file\n", "utf8");
      configPath = join(blockedPath, "config.json");
    }

    const cliEnv: Record<string, string | undefined> = {
      PATH: process.env.PATH,
      HOME: workDir,
      FULLSEND_CONFIG_PATH: configPath,
    };
    for (const [k, v] of Object.entries(input.env)) {
      if (v !== undefined) {
        cliEnv[k] = v;
      }
    }

    const apiBaseUrl = resolveGitHubApiBaseUrl(cliEnv);
    const recorded: RecordedRequest[] = [];
    const observedHttp: {
      repoResponseServed: { readonly status: number; readonly json: unknown } | null;
      servedUpdateRulesetId: number | null;
    } = {
      repoResponseServed: null,
      servedUpdateRulesetId: null,
    };

    const httpRequest: HttpRequestFn = async (url, init) => {
      const method = init.method.toUpperCase();
      const token = extractBearerToken(init.headers);
      let matched = input.httpMocks.find(
        (m) => m.method.toUpperCase() === method && m.url === url && m.token === token,
      );
      if (!matched && method === "GET") {
        const withoutPerPage = stripOnlyPerPageIfNoPage(url);
        if (withoutPerPage !== null) {
          matched = input.httpMocks.find(
            (m) => m.method.toUpperCase() === "GET" && m.url === withoutPerPage && m.token === token,
          );
        }
      }

      if (!matched) {
        const notFoundJson = { message: "Not Found" };
        recorded.push({
          method,
          url,
          token,
          body: init.body,
          responseStatus: 404,
          responseJson: notFoundJson,
        });
        return {
          status: 404,
          headers: {},
          text: async () => JSON.stringify(notFoundJson),
        };
      }

      if (matched.outcome === "network_error") {
        recorded.push({
          method,
          url,
          token,
          body: init.body,
          responseStatus: null,
          responseJson: undefined,
        });
        throw new Error(`Simulated network error for ${method} ${url}`);
      }

      const status = matched.status ?? 200;
      const headers = matched.headers ?? {};
      const bodyText = matched.json === undefined ? "" : JSON.stringify(matched.json);
      recorded.push({
        method,
        url,
        token,
        body: init.body,
        responseStatus: status,
        responseJson: matched.json,
      });

      if (method === "GET" && status >= 200 && status < 300) {
        const strippedUrl = url.split("?")[0] ?? url;
        if (strippedUrl.startsWith(`${apiBaseUrl}/repos/`)) {
          const restPath = strippedUrl.slice(`${apiBaseUrl}/repos/`.length);
          const segments = restPath.split("/");
          if (observedHttp.repoResponseServed === null && segments.length === 2 && segments[0] && segments[1]) {
            observedHttp.repoResponseServed = { status, json: matched.json };
          } else if (
            segments.length >= 5 &&
            segments[2] === "rules" &&
            segments[3] === "branches" &&
            Array.isArray(matched.json)
          ) {
            for (const entry of matched.json) {
              if (
                isPlainObject(entry) &&
                entry.type === "update" &&
                typeof entry.ruleset_id === "number" &&
                Number.isInteger(entry.ruleset_id)
              ) {
                observedHttp.servedUpdateRulesetId = entry.ruleset_id;
              }
            }
          }
        }
      }

      return {
        status,
        headers,
        text: async () => bodyText,
      };
    };

    let stdout = "";
    let stderr = "";
    const origLog = console.log;
    const origInfo = console.info;
    const origWarn = console.warn;
    const origError = console.error;
    console.log = (...args: unknown[]) => {
      stdout += `${format(...args)}\n`;
    };
    console.info = (...args: unknown[]) => {
      stdout += `${format(...args)}\n`;
    };
    console.warn = (...args: unknown[]) => {
      stderr += `${format(...args)}\n`;
    };
    console.error = (...args: unknown[]) => {
      stderr += `${format(...args)}\n`;
    };

    let exitCode: number;
    try {
      exitCode = await runCli(input.argv, {
        env: cliEnv,
        httpRequest,
        ghAuthToken: () => {
          if (!input.ghAuthToken) return null;
          if (input.ghAuthToken.exitCode !== 0) return null;
          const trimmed = input.ghAuthToken.stdout.trim();
          return trimmed.length > 0 ? trimmed : null;
        },
        stdoutWrite: (chunk) => {
          stdout += chunk;
        },
        stderrWrite: (chunk) => {
          stderr += chunk;
        },
      });
    } catch (err) {
      stderr += `fullsend: ${err instanceof Error ? err.message : String(err)}\n`;
      exitCode = 1;
    } finally {
      console.log = origLog;
      console.info = origInfo;
      console.warn = origWarn;
      console.error = origError;
    }

    const hasHelp = input.argv.includes("--help");
    const helpMentionsLockRepo = hasHelp ? stdout.includes("lock-repo") : null;

    const writeRequestCount = recorded.filter((r) => r.method !== "GET").length;
    const firstPost = recorded.find((r) => r.method === "POST") ?? null;
    const postRulesetUrl = firstPost ? firstPost.url : null;
    const postRulesetToken = firstPost ? firstPost.token : null;
    const postRulesetPayload = firstPost ? tryParseJsonObject(firstPost.body) : null;
    const postAnswered2xx =
      firstPost !== null &&
      firstPost.responseStatus !== null &&
      firstPost.responseStatus >= 200 &&
      firstPost.responseStatus < 300;

    const repoResponseServed = observedHttp.repoResponseServed;
    const servedUpdateRulesetId = observedHttp.servedUpdateRulesetId;
    const repoHadAdminTrue =
      repoResponseServed !== null &&
      isPlainObject(repoResponseServed.json) &&
      isPlainObject(repoResponseServed.json.permissions) &&
      repoResponseServed.json.permissions.admin === true;

    const configExistsAfter = isRegularFile(configPath);
    const applyPathSucceeded = exitCode === 0 && !hasHelp && repoHadAdminTrue;
    let configUnchanged: boolean | null;
    if (applyPathSucceeded) {
      configUnchanged = null;
    } else if (beforeBytes === null) {
      configUnchanged = !configExistsAfter;
    } else if (!configExistsAfter) {
      configUnchanged = false;
    } else {
      const afterBytes = readFileSync(configPath);
      configUnchanged = Buffer.compare(beforeBytes, afterBytes) === 0;
    }

    let configJsonAfter: Record<string, unknown> | null = null;
    if (configExistsAfter) {
      try {
        const parsed = JSON.parse(readFileSync(configPath, "utf8")) as unknown;
        if (isPlainObject(parsed)) {
          configJsonAfter = parsed;
        }
      } catch {
        configJsonAfter = null;
      }
    }

    const combinedOutput = `${stdout}\n${stderr}`;
    const slugArg = input.argv.length >= 2 && input.argv[0] === "lock-repo" ? input.argv[1]! : "";

    const isPrintOnlySuccess = exitCode === 0 && !hasHelp && !repoHadAdminTrue;
    const printedRulesetPayload = isPrintOnlySuccess ? extractPrintedJsonBlock(stdout) : null;

    const escapedSlug = slugArg.length > 0 ? escapeRegExp(slugArg) : "";
    const hasAdminCreateStep =
      escapedSlug.length > 0 &&
      new RegExp(
        `admin[^\\n]*create\\s+(?:the\\s+)?(?:branch\\s+)?ruleset[^\\n]*${escapedSlug}|create\\s+(?:the\\s+)?(?:branch\\s+)?ruleset[^\\n]*${escapedSlug}[^\\n]*admin`,
        "iu",
      ).test(combinedOutput);
    const hasManualAddLockedReposStep =
      escapedSlug.length > 0 &&
      new RegExp(`\\badd\\b[^\\n]*${escapedSlug}[^\\n]*lockedRepos`, "iu").test(combinedOutput);
    const adminCreateMatch =
      escapedSlug.length > 0
        ? combinedOutput.match(
            new RegExp(
              `admin[^\\n]*create\\s+(?:the\\s+)?(?:branch\\s+)?ruleset[^\\n]*${escapedSlug}|create\\s+(?:the\\s+)?(?:branch\\s+)?ruleset[^\\n]*${escapedSlug}[^\\n]*admin`,
              "iu",
            ),
          )
        : null;
    const manualAddMatch =
      escapedSlug.length > 0
        ? combinedOutput.match(new RegExp(`\\badd\\b[^\\n]*${escapedSlug}[^\\n]*lockedRepos`, "iu"))
        : null;

    const outputStatesUnchangedAndManualSteps = isPrintOnlySuccess
      ? /nothing\s+(was\s+|has\s+been\s+)?changed/i.test(combinedOutput) &&
        hasAdminCreateStep &&
        hasManualAddLockedReposStep &&
        adminCreateMatch !== null &&
        manualAddMatch !== null &&
        (adminCreateMatch.index ?? -1) < (manualAddMatch.index ?? -1)
      : null;

    let outputMentionsExistingRulesetId: number | null = null;
    if (exitCode === 0 && !hasHelp && repoHadAdminTrue && firstPost === null && servedUpdateRulesetId !== null) {
      const re = new RegExp(`(?<!\\d)${servedUpdateRulesetId}(?!\\d)`, "u");
      if (re.test(combinedOutput)) {
        outputMentionsExistingRulesetId = servedUpdateRulesetId;
      }
    }

    const outputMentionsPostCreatedAndNeedsConfigAdd =
      exitCode === 1 && postAnswered2xx
        ? !/\b(?:not|never|failed\s+to\s+be)\s+created\b/i.test(combinedOutput) &&
          /\b(?:was\s+created|created\s+ruleset)\b/i.test(combinedOutput) &&
          hasManualAddLockedReposStep
        : null;

    const errorReported = exitCode === 1 && stderr.trim().length > 0;

    return {
      exitCode,
      helpMentionsLockRepo,
      writeRequestCount,
      postRulesetUrl,
      postRulesetToken,
      postRulesetPayload,
      configExistsAfter,
      configUnchanged,
      configJsonAfter,
      printedRulesetPayload,
      outputMentionsExistingRulesetId,
      outputStatesUnchangedAndManualSteps,
      outputMentionsPostCreatedAndNeedsConfigAdd,
      errorReported,
    };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

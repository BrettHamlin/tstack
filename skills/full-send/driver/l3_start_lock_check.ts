import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "./fullsend.ts";
import { GitHubAppAuthError, type GitHubAppTokenProvider, type HttpRequestFn } from "./github_app.ts";
import { UNLOCKED_REPO_LOCKED_PHRASE } from "./lock_check.ts";
import type { ReplayedRunState } from "./journal.ts";
import { FULLSEND_RUN_REPORT_TOOL } from "./run_report.ts";
import type { McpToolCaller } from "./t3.ts";

export interface L3StartLockCheckHttpMock {
  readonly url: string;
  readonly token: string;
  readonly outcome: "response" | "network_error";
  readonly status?: number;
  readonly headers?: Record<string, string>;
  readonly body?: string;
}

export interface L3StartLockCheckEnv {
  readonly FULLSEND_REPO?: string;
  readonly FULLSEND_GITHUB_API_URL?: string;
  readonly GH_TOKEN?: string;
  readonly GITHUB_TOKEN?: string;
  readonly T3CODE_THREAD_ID?: string;
  readonly FULLSEND_GITHUB_APP_ID?: string;
  readonly FULLSEND_GITHUB_APP_INSTALLATION_ID?: string;
  readonly FULLSEND_GITHUB_APP_PRIVATE_KEY_PATH?: string;
}

export type L3StartLockCheckDriverConfig =
  | { readonly kind: "missing" }
  | { readonly kind: "invalid_json" }
  | { readonly kind: "invalid_shape"; readonly rawJson: string }
  | {
      readonly kind: "valid";
      readonly lockedRepos: ReadonlyArray<string>;
      readonly githubApp?: {
        readonly appId?: string;
        readonly installationId?: string;
        readonly privateKeyPath?: string;
      };
    };

export type L3StartLockCheckAppAuth =
  | { readonly status: "ok"; readonly token: string }
  | { readonly status: "missing_credentials" }
  | { readonly status: "invalid_credentials" };

export interface L3StartLockCheckInput {
  readonly mode: "detach" | "foreground";
  readonly asJson: boolean;
  readonly cliRepo: string | null;
  readonly gitOriginUrl: string | null;
  readonly env: L3StartLockCheckEnv;
  readonly ghAuthToken: { readonly exitCode: number; readonly stdout: string } | null;
  readonly driverConfig: L3StartLockCheckDriverConfig;
  readonly appAuth: L3StartLockCheckAppAuth;
  readonly httpMocks: ReadonlyArray<L3StartLockCheckHttpMock>;
  readonly reportMcpBehavior: "ok" | "error";
}

export interface L3StartLockCheckOutput {
  readonly decision: "pass" | "refused";
  readonly exitCode: number | null;
  readonly runDirCreated: boolean | null;
  readonly startedReportSent: boolean | null;
  readonly workerSpawned: boolean | null;
  readonly stdoutRefusedJson: boolean | null;
  readonly stderrHasQuestion: boolean | null;
  readonly questionNonEmpty: boolean | null;
  readonly questionContainsUnlockedLockPhrase: boolean | null;
  readonly refusedReportSent: boolean;
  readonly refusedReportOriginThreadId: string | null;
  readonly refusedReportHasRunId: boolean;
  readonly refusedReportWarningEmitted: boolean;
}

function cleanGitEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    GIT_AUTHOR_NAME: "l3-test",
    GIT_AUTHOR_EMAIL: "l3-test@example.invalid",
    GIT_COMMITTER_NAME: "l3-test",
    GIT_COMMITTER_EMAIL: "l3-test@example.invalid",
  };
  return env;
}

function runGitSync(cwd: string, args: ReadonlyArray<string>): void {
  const proc = Bun.spawnSync(["git", "-C", cwd, ...args], {
    env: cleanGitEnv(),
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString("utf8").trim()}`);
  }
}

let cachedTemplateRepoDir: string | undefined;

function getTemplateGitRepoDir(): string {
  if (cachedTemplateRepoDir && existsSync(cachedTemplateRepoDir)) {
    return cachedTemplateRepoDir;
  }
  const dir = mkdtempSync(join(tmpdir(), "fullsend-l3-template-repo-"));
  runGitSync(dir, ["init", "-b", "main"]);
  writeFileSync(join(dir, "README.md"), "# l3 lock check fixture\n", "utf8");
  runGitSync(dir, ["add", "README.md"]);
  runGitSync(dir, ["commit", "-m", "initial"]);
  cachedTemplateRepoDir = dir;
  process.once("exit", () => {
    if (cachedTemplateRepoDir) {
      rmSync(cachedTemplateRepoDir, { recursive: true, force: true });
      cachedTemplateRepoDir = undefined;
    }
  });
  return dir;
}

function extractAuthToken(headers: Record<string, string>): string {
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === "authorization") {
      const trimmed = v.trim();
      if (/^bearer\s+/iu.test(trimmed)) return trimmed.replace(/^bearer\s+/iu, "").trim();
      if (/^token\s+/iu.test(trimmed)) return trimmed.replace(/^token\s+/iu, "").trim();
      return trimmed;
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

export function createMockGitHubHttp(mocks: ReadonlyArray<L3StartLockCheckHttpMock>): HttpRequestFn {
  return async (url, init) => {
    const method = init.method.toUpperCase();
    const token = extractAuthToken(init.headers);
    let matched =
      method === "GET" ? mocks.find((m) => m.url === url && m.token === token) : undefined;
    if (!matched && method === "GET") {
      const withoutPerPage = stripOnlyPerPageIfNoPage(url);
      if (withoutPerPage !== null) {
        matched = mocks.find((m) => m.url === withoutPerPage && m.token === token);
      }
    }
    if (!matched) {
      return {
        status: 404,
        headers: {},
        text: async () => JSON.stringify({ message: "Not Found" }),
      };
    }
    if (matched.outcome === "network_error") {
      throw new Error(`Simulated network error for ${url}`);
    }
    return {
      status: matched.status ?? 200,
      headers: matched.headers ?? {},
      text: async () => matched.body ?? "",
    };
  };
}

interface RecordedRunReportCall {
  readonly status: string;
  readonly originThreadId: string | null;
  readonly hasRunId: boolean;
  readonly question: string | null;
}

export async function evaluateL3StartLockCheck(input: L3StartLockCheckInput): Promise<L3StartLockCheckOutput> {
  const workDir = mkdtempSync(join(tmpdir(), "fullsend-l3-eval-"));
  const repoDir = join(workDir, "repo");
  const stateDir = join(workDir, "state");
  const configPath = join(workDir, "config.json");

  try {
    cpSync(getTemplateGitRepoDir(), repoDir, { recursive: true });
    if (input.gitOriginUrl !== null) {
      runGitSync(repoDir, ["remote", "add", "origin", input.gitOriginUrl]);
    }
    mkdirSync(stateDir, { recursive: true });

    if (input.driverConfig.kind === "invalid_json") {
      writeFileSync(configPath, "{not valid json", "utf8");
    } else if (input.driverConfig.kind === "invalid_shape") {
      writeFileSync(configPath, input.driverConfig.rawJson, "utf8");
    } else if (input.driverConfig.kind === "valid") {
      const cfgObj: Record<string, unknown> = {
        lockedRepos: [...input.driverConfig.lockedRepos],
      };
      if (input.driverConfig.githubApp !== undefined) {
        cfgObj.githubApp = input.driverConfig.githubApp;
      }
      writeFileSync(configPath, JSON.stringify(cfgObj), "utf8");
    }

    const cliEnv: Record<string, string | undefined> = {
      PATH: process.env.PATH,
      HOME: workDir,
      FULLSEND_CONFIG_PATH: configPath,
      FULLSEND_STATE_DIR: stateDir,
    };
    for (const [k, v] of Object.entries(input.env)) {
      if (v !== undefined) {
        cliEnv[k] = v;
      }
    }

    const recordedReports: RecordedRunReportCall[] = [];
    const fakeReportClient: McpToolCaller = {
      async callTool<T = Record<string, unknown>>(
        toolName: string,
        args: Record<string, unknown> = {},
      ): Promise<T> {
        if (toolName === FULLSEND_RUN_REPORT_TOOL) {
          recordedReports.push({
            status: typeof args.status === "string" ? args.status : "",
            originThreadId: typeof args.originThreadId === "string" ? args.originThreadId : null,
            hasRunId: "runId" in args && args.runId !== undefined,
            question: typeof args.question === "string" ? args.question : null,
          });
        }
        if (input.reportMcpBehavior === "error") {
          throw new Error("Simulated T3 fullsend_run_report error");
        }
        return {} as T;
      },
    };

    const appTokenProvider: GitHubAppTokenProvider = {
      async getInstallationToken(): Promise<string> {
        if (input.appAuth.status === "ok") {
          return input.appAuth.token;
        }
        if (input.appAuth.status === "missing_credentials") {
          throw new GitHubAppAuthError("Locked repository requires GitHub App credentials.");
        }
        throw new GitHubAppAuthError("GitHub App installation token exchange failed (invalid credentials).");
      },
    };

    let workerSpawned = false;
    let stdout = "";
    let stderr = "";

    const argv: string[] = [
      "start",
      "Implement feature.",
      input.mode === "detach" ? "--detach" : "--foreground",
      "--repo-root",
      repoDir,
      "--state-dir",
      stateDir,
    ];
    if (input.asJson) argv.push("--json");
    if (input.cliRepo !== null) argv.push("--repo", input.cliRepo);

    const exitCode = await runCli(argv, {
      httpRequest: createMockGitHubHttp(input.httpMocks),
      ghAuthToken: () => {
        if (!input.ghAuthToken) return null;
        if (input.ghAuthToken.exitCode !== 0) return null;
        const trimmed = input.ghAuthToken.stdout.trim();
        return trimmed.length > 0 ? trimmed : null;
      },
      appTokenProvider,
      spawnWorker: () => {
        workerSpawned = true;
        return { pid: 99_999 };
      },
      executeRun: async (runId) =>
        ({
          runId,
          status: "completed",
          currentStage: "report",
        }) as unknown as ReplayedRunState,
      stdoutWrite: (chunk) => {
        stdout += chunk;
      },
      stderrWrite: (chunk) => {
        stderr += chunk;
      },
      pipeline: {
        env: cliEnv,
        reportOpenClient: async () => ({ client: fakeReportClient }),
      },
    });

    const runsDir = join(stateDir, "runs");
    const runDirCreated = existsSync(runsDir) && readdirSync(runsDir).length > 0;
    const startedReportSent = recordedReports.some((r) => r.status === "started");
    const refusedReports = recordedReports.filter((r) => r.status === "refused");
    const refusedReport = refusedReports[0] ?? null;
    const refusedReportSent = refusedReport !== null;
    const refusedReportWarningEmitted = stderr.includes("warning: fullsend_run_report(refused) failed");

    if (exitCode === 0) {
      return {
        decision: "pass",
        exitCode: null,
        runDirCreated: null,
        startedReportSent: null,
        workerSpawned: null,
        stdoutRefusedJson: null,
        stderrHasQuestion: null,
        questionNonEmpty: null,
        questionContainsUnlockedLockPhrase: null,
        refusedReportSent,
        refusedReportOriginThreadId: refusedReport ? refusedReport.originThreadId : null,
        refusedReportHasRunId: refusedReport ? refusedReport.hasRunId : false,
        refusedReportWarningEmitted,
      };
    }

    let stdoutRefusedJson = false;
    let parsedJsonQuestion: string | null = null;
    if (stdout.trim().length > 0) {
      try {
        const parsed = JSON.parse(stdout) as Record<string, unknown>;
        if (
          typeof parsed === "object" &&
          parsed !== null &&
          !Array.isArray(parsed) &&
          parsed.status === "refused" &&
          typeof parsed.question === "string" &&
          parsed.question.trim().length > 0
        ) {
          stdoutRefusedJson = true;
          parsedJsonQuestion = parsed.question;
        }
      } catch {
        stdoutRefusedJson = false;
      }
    }

    const nonWarningStderrLines = stderr
      .split(/\r?\n/u)
      .filter((line) => line.length > 0 && !line.startsWith("warning: fullsend_run_report(refused) failed"));
    const stderrQuestionText = nonWarningStderrLines.join("\n").trim();
    const observedQuestion = input.asJson ? parsedJsonQuestion : stderrQuestionText || null;

    if (stdoutRefusedJson && refusedReport && refusedReport.question !== parsedJsonQuestion) {
      stdoutRefusedJson = false;
    }

    const questionNonEmpty = observedQuestion !== null && observedQuestion.trim().length > 0;
    const stderrHasQuestion = input.asJson
      ? null
      : questionNonEmpty && stderr.includes(observedQuestion!) && (refusedReport ? stderr.includes(refusedReport.question ?? "") : true);

    return {
      decision: "refused",
      exitCode,
      runDirCreated,
      startedReportSent,
      workerSpawned,
      stdoutRefusedJson,
      stderrHasQuestion,
      questionNonEmpty,
      questionContainsUnlockedLockPhrase:
        observedQuestion !== null && observedQuestion.includes(UNLOCKED_REPO_LOCKED_PHRASE),
      refusedReportSent,
      refusedReportOriginThreadId: refusedReport ? refusedReport.originThreadId : null,
      refusedReportHasRunId: refusedReport ? refusedReport.hasRunId : false,
      refusedReportWarningEmitted,
    };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

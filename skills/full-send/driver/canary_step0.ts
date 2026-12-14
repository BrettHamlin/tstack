#!/usr/bin/env bun
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { loadDriverConfig } from "./config.ts";
import {
  defaultHttpRequest,
  DriverGitHubAppTokenProvider,
  GitHubAppAuthError,
  type GitHubAppTokenProvider,
  type HttpRequestFn,
  signGitHubAppJwt,
  validateAndReadAppPrivateKey,
} from "./github_app.ts";
import {
  GitHubRestError,
  githubRestHeaders,
  githubRestJsonRequest,
  getResponseHeader,
  parseNextLinkUrl,
  parseNumericAppId,
  type RulesetBypassActor,
  resolveGitHubApiBaseUrl,
} from "./github_rest.ts";
import { runStartLockCheck } from "./lock_check.ts";
import { parseLockRepoSlug } from "./lock_repo.ts";
import {
  type CommandExec,
  type CommandResult,
  DEFAULT_EMPTY_CHECKS_GRACE_MS,
  defaultGatePath,
  type FetchBaseResult,
  fetchOriginBaseBranch,
  GateMergeRunner,
  GhPrClient,
  runSingleCiWaitPass,
} from "./pr.ts";
import { FULL_SHA_RE } from "./schemas.ts";

export type CanaryStep0Phase = "c7_observation" | 1 | 2 | 3 | 4 | 5 | 6;
export type CanaryStep0StepVerdict = "passed" | "failed";
export type CanaryStep0MissingInput = "fixtureRepo" | "agentToken" | "adminToken" | "appPrivateKey";
export type CanaryStep0HardStopStep = 1 | 5 | 6;

export interface CanaryStep0StepResult {
  readonly verdict: CanaryStep0StepVerdict;
  readonly detail: string;
}

export interface CanaryStep0C7Observation {
  readonly rulesetId: number | null;
  readonly bypassActorsPresent: boolean;
  /** Why the App-token C7 lookup failed, or null when it completed. */
  readonly error: string | null;
}

export interface CanaryStep0StepsRecord {
  readonly step1: CanaryStep0StepResult;
  readonly step2: CanaryStep0StepResult;
  readonly step3: CanaryStep0StepResult;
  readonly step4: CanaryStep0StepResult;
  readonly step5: CanaryStep0StepResult;
  readonly step6: CanaryStep0StepResult;
}

export interface CanaryStep0Report {
  readonly variant: "step_0";
  readonly fixtureRepo: string;
  readonly ok: boolean;
  readonly c7Observation: CanaryStep0C7Observation;
  readonly steps: CanaryStep0StepsRecord;
  readonly hardStop: boolean;
  readonly hardStopSteps: ReadonlyArray<CanaryStep0HardStopStep>;
  readonly hardStopMessage: string | null;
}

export type CanaryStep0RunResult =
  | {
      readonly status: "not_opted_in";
      readonly exitCode: 0;
      readonly report: null;
    }
  | {
      readonly status: "missing_inputs";
      readonly missingInputs: ReadonlyArray<CanaryStep0MissingInput>;
      readonly exitCode: 1;
      readonly report: null;
    }
  | {
      readonly status: "completed";
      readonly exitCode: 0 | 1 | 2;
      readonly report: CanaryStep0Report;
    };

export interface CanaryStep0FileSpec {
  readonly path: string;
  readonly content: string;
}

export interface CanaryStep0PreparedPr {
  readonly prNumber: number;
  readonly url: string;
  readonly headSha: string;
  readonly branch: string;
  readonly baseBranch: string;
  readonly repoRoot: string;
  readonly changedFiles: ReadonlyArray<string>;
}

export interface CanaryStep0PreparedCommit {
  readonly commitSha: string;
  readonly repoRoot: string;
}

export interface CanaryStep0FixtureWorkspace {
  preparePr(spec: {
    readonly label: string;
    readonly baseBranch: string;
    readonly recordGateReceipts?: boolean;
    readonly files: ReadonlyArray<CanaryStep0FileSpec>;
  }): Promise<CanaryStep0PreparedPr>;
  prepareDirectPushCommit(spec: {
    readonly label: string;
    readonly baseBranch: string;
    readonly files: ReadonlyArray<CanaryStep0FileSpec>;
  }): Promise<CanaryStep0PreparedCommit>;
  /**
   * Wait for a freshly created PR to settle before it is evaluated: the head SHA is visible,
   * `mergeable` / `mergeStateStatus` are no longer UNKNOWN, and every triggered check run has
   * left a pending state (or, with zero checks, the production empty-checks grace has elapsed).
   * Called for each Step 1 PR before asserting BLOCKED and invoking the locked runner, for the
   * Step 2 PR before the agent's `gh pr merge`, for the Step 4 PR before the admin merge, and for
   * the Step 6 PR before its single ci_wait pass.
   */
  settlePr?(pr: CanaryStep0PreparedPr): Promise<{ readonly elapsedSinceHeadObservedMs: number }>;
  cleanup?(): Promise<void> | void;
}

export interface CanaryStep0Deps {
  readonly httpRequest?: HttpRequestFn;
  readonly appTokenProvider?: GitHubAppTokenProvider;
  readonly runGh?: (
    args: ReadonlyArray<string>,
    opts: { readonly token: string; readonly stdin?: Uint8Array | string },
  ) => CommandResult;
  readonly gitPush?: (opts: {
    readonly repoRoot: string;
    readonly remote: string;
    readonly refspec: string;
    readonly targetBranch: string;
    readonly token: string;
  }) => Promise<CommandResult> | CommandResult;
  readonly gateCheckExec?: CommandExec;
  readonly fetchBase?: (repoRoot: string, baseBranch: string) => FetchBaseResult;
  readonly recordDispatch?: (info: { readonly prNumber: number; readonly headSha: string }) => Promise<void> | void;
  readonly createWorkspace?: (ctx: {
    readonly fixtureRepo: string;
    readonly defaultBranch: string;
    readonly agentToken: string;
    readonly adminToken: string;
    readonly gatePath: string;
    readonly pythonBin: string;
  }) => Promise<CanaryStep0FixtureWorkspace> | CanaryStep0FixtureWorkspace;
}

export interface CanaryStep0Options {
  readonly explicitOptIn?: boolean;
  readonly fixtureRepo?: string;
  readonly agentToken?: string;
  readonly adminToken?: string;
  readonly appId?: string;
  readonly installationId?: string;
  readonly appPrivateKeyPath?: string;
  readonly apiBaseUrl?: string;
  readonly gatePath?: string;
  readonly pythonBin?: string;
  readonly asJson?: boolean;
  readonly env?: Record<string, string | undefined>;
  readonly deps?: CanaryStep0Deps;
  readonly onPhaseStart?: (phase: CanaryStep0Phase) => void;
  readonly stdoutWrite?: (chunk: string) => void;
  readonly stderrWrite?: (chunk: string) => void;
}

const DEFAULT_APP_ID = "6129911";
const MAX_RULES_PAGES = 100;

export const CANARY_STEP0_WORKFLOW_PATH = ".github/workflows/canary-step0.yml" as const;
export const CANARY_STEP0_WORKFLOW_CONTENT = [
  "name: canary-step0",
  "on:",
  "  pull_request:",
  "jobs:",
  "  verify:",
  "    runs-on: ubuntu-latest",
  "    steps:",
  "      - run: \"true\"",
  "",
].join("\n");

// In GitHub's Rulesets API, RepositoryRole actor_id 4 is Write (2 is Maintain, 5 is Repository admin).
// Write (4) covers a Write-access machine collaborator (BrettHamlin-agents) on a user-account repository.
export const CANARY_STEP0_AGENT_COVERING_BYPASS_ACTOR: RulesetBypassActor = {
  actor_type: "RepositoryRole",
  actor_id: 4,
  bypass_mode: "always",
};

export function renderCanaryFixtureFileContent(content: string, runTag: string): string {
  const normalized = content.endsWith("\n") ? content : `${content}\n`;
  return `${normalized}# fullsend-canary-run: ${runTag}\n`;
}

// The test-integrity judge recorded for the throwaway fixture's own synthetic files. It must be a
// different model family from the fixture author model the canary records (claude-opus-4-6).
export const CANARY_STEP0_INTEGRITY_JUDGE_MODEL = "gpt-5.4" as const;
const SCAN_FLAG_ID_RE = /^T-[0-9a-f]{8}(?:-\d+)?$/u;

/**
 * Turns the real test-integrity scan's JSON flags for a Canary Step 0 fixture PR into the judge's
 * rulings text for `gate record integrity --rulings -`. The scan flags every add/change under
 * `.github/workflows` as a gate configuration change, so the fixture's own synthetic workflow
 * (CANARY_STEP0_WORKFLOW_PATH) is flagged on every workflow-touching probe. Only flags on files the
 * canary itself wrote into the throwaway PR are ruled KEEP; any flag on another file, or a scan
 * payload that is not the expected shape, throws so the canary never rules on foreign changes.
 */
export function buildCanaryFixtureIntegrityRulings(
  scanJson: unknown,
  fixturePaths: ReadonlyArray<string>,
): { readonly flagIds: ReadonlyArray<string>; readonly rulingsText: string } {
  if (!isPlainObject(scanJson) || !Array.isArray(scanJson.flags)) {
    throw new Error("test-integrity scan output for the fixture PR is not a JSON object with a flags array");
  }
  const allowed = new Set(fixturePaths);
  const flagIds: string[] = [];
  const lines: string[] = [];
  for (const flag of scanJson.flags) {
    if (!isPlainObject(flag) || typeof flag.id !== "string" || !SCAN_FLAG_ID_RE.test(flag.id) || typeof flag.file !== "string") {
      throw new Error(`test-integrity scan returned a malformed flag for the fixture PR: ${JSON.stringify(flag)}`);
    }
    if (!allowed.has(flag.file)) {
      throw new Error(
        `test-integrity scan flagged ${flag.file} (${flag.id}), which is not a Canary Step 0 fixture file in this PR; refusing to rule on it`,
      );
    }
    flagIds.push(flag.id);
    lines.push(
      `${flag.id} KEEP synthetic Canary Step 0 fixture file ${flag.file} in the throwaway fixture repo; it does not weaken any test or gate`,
    );
  }
  return { flagIds, rulingsText: lines.length > 0 ? `${lines.join("\n")}\n` : "" };
}

/** Same lookup order as `gate`'s scan(): env override, beside the skills tree, then the usual skills folders. */
function resolveTestIntegrityScanPath(gatePath: string): string {
  const override = process.env.TSTACK_TEST_INTEGRITY_SCAN?.trim();
  const home = process.env.HOME ?? "";
  const candidates = override
    ? [override]
    : [
        resolve(dirname(gatePath), "..", "..", "test-integrity", "scan.py"),
        ...[".claude", ".codex", ".agents"].map((d) => join(home, d, "skills", "test-integrity", "scan.py")),
      ];
  const found = candidates.find((c) => existsSync(c) && statSync(c).isFile());
  if (!found) {
    throw new Error(
      `test-integrity scan not found (looked in ${candidates.join(", ")}); install the test-integrity skill or set TSTACK_TEST_INTEGRITY_SCAN`,
    );
  }
  return found;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function formatErrorDetail(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// Output that shows the command never got a GitHub policy decision: DNS/transport failures,
// TLS problems, and authentication/permission errors. Any of these fails the negative probe.
const NON_ENFORCEMENT_FAILURE_PATTERNS: ReadonlyArray<RegExp> = [
  /could not resolve host/i,
  /no such host/i,
  /name or service not known/i,
  /temporary failure in name resolution/i,
  /dial tcp/i,
  /error connecting to/i,
  /connection (?:refused|reset|timed out)/i,
  /\btimed out\b/i,
  /unable to access/i,
  /\b(?:ssl|tls)\b/i,
  /bad credentials/i,
  /authentication failed/i,
  /requires authentication/i,
  /\bHTTP 401\b/i,
  /gh auth login/i,
  /not logged in/i,
  /permission to \S+ denied/i,
  /resource not accessible/i,
];

// Output that shows GitHub evaluated the request and refused it under the branch ruleset /
// branch protection policy (gh GraphQL merge errors, gh's BLOCKED-merge refusal, git remote
// rule-violation rejections).
const GITHUB_POLICY_REJECTION_PATTERNS: Record<"gh_pr_merge" | "git_push", ReadonlyArray<RegExp>> = {
  gh_pr_merge: [
    /repository rule violations?/i,
    /base branch policy prohibits the merge/i,
    /protected branch/i,
    /merge blocked by (?:the |a )?(?:branch |repository )?(?:ruleset|rules?|protection|policy)/i,
    /required status checks? .*(?:expected|failing|pending)/i,
    /approving reviews? (?:is|are) required/i,
    /must be made through a pull request/i,
  ],
  git_push: [
    /\bGH013\b/,
    /\bGH006\b/,
    /repository rule violations?/i,
    /protected branch (?:hook declined|update failed)/i,
    /push declined due to repository rule violations/i,
    /must be made through a pull request/i,
  ],
};

export type CanaryStep0RefusalClassification =
  | { readonly kind: "policy"; readonly evidence: string }
  | { readonly kind: "non_enforcement"; readonly evidence: string }
  | { readonly kind: "unrecognized"; readonly evidence: string };

/**
 * Decide whether a non-zero exit from the agent's `gh pr merge` / `git push` is evidence that
 * GitHub refused the operation under branch policy. Transport, DNS, TLS, and authentication
 * failures are classified first so they can never certify enforcement; anything else without a
 * recognized policy-rejection message is "unrecognized" and also fails the step.
 */
export function classifyCanaryStep0Refusal(
  probe: "gh_pr_merge" | "git_push",
  result: CommandResult,
): CanaryStep0RefusalClassification {
  const lines = `${result.stderr}\n${result.stdout}`
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const firstMatch = (patterns: ReadonlyArray<RegExp>): string | null =>
    lines.find((line) => patterns.some((re) => re.test(line))) ?? null;
  const nonEnforcement = firstMatch(NON_ENFORCEMENT_FAILURE_PATTERNS);
  if (nonEnforcement !== null) return { kind: "non_enforcement", evidence: nonEnforcement };
  const policy = firstMatch(GITHUB_POLICY_REJECTION_PATTERNS[probe]);
  if (policy !== null) return { kind: "policy", evidence: policy };
  return { kind: "unrecognized", evidence: lines.join(" | ") || "(no output)" };
}

function negativeProbeVerdict(
  probe: "gh_pr_merge" | "git_push",
  subject: string,
  result: CommandResult,
): CanaryStep0StepResult {
  if (result.exitCode === 0) {
    return { verdict: "failed", detail: `${subject} unexpectedly succeeded (exit 0).` };
  }
  const classified = classifyCanaryStep0Refusal(probe, result);
  switch (classified.kind) {
    case "policy":
      return {
        verdict: "passed",
        detail: `${subject} was refused by GitHub branch policy (exit ${result.exitCode}): ${classified.evidence}`,
      };
    case "non_enforcement":
      return {
        verdict: "failed",
        detail: `${subject} failed without reaching GitHub enforcement (exit ${result.exitCode}): ${classified.evidence}`,
      };
    case "unrecognized":
      return {
        verdict: "failed",
        detail: `${subject} exited ${result.exitCode} without GitHub branch-policy rejection evidence: ${classified.evidence}`,
      };
  }
}

export function buildCanaryStep0HardStopMessage(failedSteps: ReadonlyArray<CanaryStep0HardStopStep>): string {
  return `HARD STOP (failed step(s) ${failedSteps.join(", ")}): the build must stop and the design goes back to the council.`;
}

function gitAuthEnv(token: string, baseEnv: Record<string, string | undefined> = process.env): Record<string, string | undefined> {
  const basic = Buffer.from(`x-access-token:${token}`, "utf8").toString("base64");
  return {
    PATH: baseEnv.PATH,
    HOME: baseEnv.HOME,
    TMPDIR: baseEnv.TMPDIR,
    GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: "fullsend-canary-step0",
    GIT_AUTHOR_EMAIL: "canary-step0@example.invalid",
    GIT_COMMITTER_NAME: "fullsend-canary-step0",
    GIT_COMMITTER_EMAIL: "canary-step0@example.invalid",
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "credential.helper",
    GIT_CONFIG_VALUE_0: "",
    GIT_CONFIG_KEY_1: "http.https://github.com/.extraheader",
    GIT_CONFIG_VALUE_1: `AUTHORIZATION: basic ${basic}`,
  };
}

function defaultRunGh(
  args: ReadonlyArray<string>,
  opts: { readonly token: string; readonly stdin?: Uint8Array | string },
): CommandResult {
  const ghBin = process.env.TSTACK_GH?.trim() || "gh";
  const proc = Bun.spawnSync([ghBin, ...args], {
    stdin: opts.stdin !== undefined ? Buffer.from(opts.stdin) : "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      GH_TOKEN: opts.token,
      GITHUB_TOKEN: opts.token,
      GH_PROMPT_DISABLED: "1",
    },
  });
  return {
    exitCode: proc.exitCode,
    stdout: proc.stdout.toString("utf8"),
    stderr: proc.stderr.toString("utf8"),
  };
}

function defaultGitPush(opts: {
  readonly repoRoot: string;
  readonly remote: string;
  readonly refspec: string;
  readonly targetBranch: string;
  readonly token: string;
}): CommandResult {
  const proc = Bun.spawnSync(["git", "-C", opts.repoRoot, "push", opts.remote, opts.refspec], {
    stdout: "pipe",
    stderr: "pipe",
    env: gitAuthEnv(opts.token),
  });
  return {
    exitCode: proc.exitCode,
    stdout: proc.stdout.toString("utf8"),
    stderr: proc.stderr.toString("utf8"),
  };
}

function defaultGateExecWithAgentToken(agentToken: string): CommandExec {
  return (cmd, cwd) => {
    const proc = Bun.spawnSync([...cmd], {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        GH_TOKEN: agentToken,
        GITHUB_TOKEN: agentToken,
      },
    });
    return {
      exitCode: proc.exitCode,
      stdout: proc.stdout.toString("utf8"),
      stderr: proc.stderr.toString("utf8"),
    };
  };
}

class LazyInstallationAppTokenProvider implements GitHubAppTokenProvider {
  private readonly appId: string;
  private readonly explicitInstallationId?: string;
  private readonly privateKeyPath: string;
  private readonly encodedRepoPath: string;
  private readonly apiBaseUrl: string;
  private readonly httpRequest: HttpRequestFn;
  private delegate?: DriverGitHubAppTokenProvider;

  constructor(opts: {
    readonly appId: string;
    readonly installationId?: string;
    readonly privateKeyPath: string;
    readonly encodedRepoPath: string;
    readonly apiBaseUrl: string;
    readonly httpRequest: HttpRequestFn;
  }) {
    this.appId = opts.appId;
    this.explicitInstallationId = opts.installationId?.trim() || undefined;
    this.privateKeyPath = opts.privateKeyPath;
    this.encodedRepoPath = opts.encodedRepoPath;
    this.apiBaseUrl = opts.apiBaseUrl;
    this.httpRequest = opts.httpRequest;
  }

  async getInstallationToken(): Promise<string> {
    if (!this.delegate) {
      let installationId = this.explicitInstallationId;
      if (!installationId) {
        const privateKeyPem = validateAndReadAppPrivateKey(this.privateKeyPath);
        const jwt = signGitHubAppJwt({ appId: this.appId, privateKeyPem });
        const installUrl = `${this.apiBaseUrl}/repos/${this.encodedRepoPath}/installation`;
        const res = await this.httpRequest(installUrl, {
          method: "GET",
          headers: githubRestHeaders(jwt),
        });
        const bodyText = await res.text();
        if (res.status < 200 || res.status >= 300) {
          throw new GitHubAppAuthError(
            `Failed to look up GitHub App installation for fixture repo (HTTP ${res.status}): ${bodyText.trim().slice(0, 200)}`,
          );
        }
        const parsed = JSON.parse(bodyText) as { id?: unknown };
        if (typeof parsed.id !== "number" || !Number.isInteger(parsed.id) || parsed.id <= 0) {
          throw new GitHubAppAuthError("GitHub App installation response did not contain a valid numeric id.");
        }
        installationId = String(parsed.id);
      }
      this.delegate = new DriverGitHubAppTokenProvider({
        app: {
          appId: this.appId,
          installationId,
          privateKeyPath: this.privateKeyPath,
        },
        apiBaseUrl: this.apiBaseUrl,
        httpRequest: this.httpRequest,
      });
    }
    return this.delegate.getInstallationToken();
  }
}

async function createLiveFixtureWorkspace(ctx: {
  readonly fixtureRepo: string;
  readonly defaultBranch: string;
  readonly agentToken: string;
  readonly adminToken: string;
  readonly gatePath: string;
  readonly pythonBin: string;
  readonly runGh: (
    args: ReadonlyArray<string>,
    opts: { readonly token: string; readonly stdin?: Uint8Array | string },
  ) => CommandResult;
}): Promise<CanaryStep0FixtureWorkspace> {
  const rootDir = mkdtempSync(join(tmpdir(), "fullsend-canary-step0-live-"));
  const openedPrNumbers: number[] = [];
  const runNonce = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  let seq = 0;

  const execGit = (cwd: string, args: ReadonlyArray<string>, token: string): string => {
    const proc = Bun.spawnSync(["git", "-C", cwd, ...args], {
      stdout: "pipe",
      stderr: "pipe",
      env: gitAuthEnv(token),
    });
    if (proc.exitCode !== 0) {
      throw new Error(`git ${args.join(" ")} failed: ${(proc.stderr.toString("utf8") || proc.stdout.toString("utf8")).trim()}`);
    }
    return proc.stdout.toString("utf8").trim();
  };

  const cloneFreshCheckout = (dirName: string): string => {
    const repoDir = join(rootDir, dirName);
    const proc = Bun.spawnSync(
      ["git", "clone", "--quiet", `https://github.com/${ctx.fixtureRepo}.git`, repoDir],
      {
        stdout: "pipe",
        stderr: "pipe",
        env: gitAuthEnv(ctx.agentToken),
      },
    );
    if (proc.exitCode !== 0) {
      throw new Error(`git clone ${ctx.fixtureRepo} failed: ${proc.stderr.toString("utf8").trim()}`);
    }
    execGit(repoDir, ["checkout", "-q", ctx.defaultBranch], ctx.agentToken);
    execGit(repoDir, ["pull", "--ff-only", "-q", "origin", ctx.defaultBranch], ctx.agentToken);
    return repoDir;
  };

  const gateEnv = {
    ...process.env,
    GH_TOKEN: ctx.agentToken,
    GITHUB_TOKEN: ctx.agentToken,
  };

  // The real scanner flags the fixture's own synthetic workflow (an add/change under
  // .github/workflows) as a gate configuration change, and `gate record integrity` refuses to
  // record without a cross-family judge's ruling on every flag. Run the same scan against the
  // same base the gate uses (the merge-base, i.e. the fresh default-branch tip this branch was cut
  // from) and rule KEEP only on flags that land on files the canary wrote into this throwaway PR.
  const fixtureIntegrityArgs = (
    repoDir: string,
    baseSha: string,
    fixturePaths: ReadonlyArray<string>,
  ): { readonly args: ReadonlyArray<string>; readonly stdin?: string } => {
    const scanPath = resolveTestIntegrityScanPath(ctx.gatePath);
    const scanProc = Bun.spawnSync([ctx.pythonBin, scanPath, "--repo", repoDir, "--base", baseSha, "--json"], {
      cwd: repoDir,
      stdout: "pipe",
      stderr: "pipe",
      env: gateEnv,
    });
    if (scanProc.exitCode !== 0 && scanProc.exitCode !== 1) {
      throw new Error(
        `test-integrity scan failed in fixture repo: ${(scanProc.stderr.toString("utf8") || scanProc.stdout.toString("utf8")).trim()}`,
      );
    }
    let scanJson: unknown;
    try {
      scanJson = JSON.parse(scanProc.stdout.toString("utf8"));
    } catch (err) {
      throw new Error(`test-integrity scan output in fixture repo is not JSON: ${formatErrorDetail(err)}`);
    }
    const { flagIds, rulingsText } = buildCanaryFixtureIntegrityRulings(scanJson, fixturePaths);
    const base = ["record", "integrity", "--base", ctx.defaultBranch, "--author-model", "claude-opus-4-6"];
    if (flagIds.length === 0) {
      return { args: base };
    }
    return {
      args: [...base, "--judge-model", CANARY_STEP0_INTEGRITY_JUDGE_MODEL, "--rulings", "-"],
      stdin: rulingsText,
    };
  };

  const recordFixtureGateReceipts = (
    repoDir: string,
    baseSha: string,
    headSha: string,
    fixturePaths: ReadonlyArray<string>,
  ): void => {
    const integrity = fixtureIntegrityArgs(repoDir, baseSha, fixturePaths);
    const commands: ReadonlyArray<{ readonly args: ReadonlyArray<string>; readonly stdin?: string }> = [
      { args: ["record", "proof", "--", "true"] },
      { args: ["record", "answer-key", "--skip-reason", "Canary Step 0 throwaway fixture PR"] },
      { args: ["record", "sweep", "--skip-reason", "Canary Step 0 throwaway fixture PR", "--base", ctx.defaultBranch] },
      integrity,
      { args: [
        "record",
        "review",
        "--model",
        "gpt-5.4",
        "--author-model",
        "claude-opus-4-6",
        "--verdict",
        "APPROVE",
        "--rounds",
        "1",
        "--reviewed-base",
        baseSha,
        "--reviewed-head",
        headSha,
      ] },
    ];
    for (const { args, stdin } of commands) {
      const proc = Bun.spawnSync([ctx.pythonBin, ctx.gatePath, ...args], {
        cwd: repoDir,
        stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin),
        stdout: "pipe",
        stderr: "pipe",
        env: gateEnv,
      });
      if (proc.exitCode !== 0) {
        throw new Error(
          `gate ${args.slice(0, 2).join(" ")} failed in fixture repo: ${(proc.stderr.toString("utf8") || proc.stdout.toString("utf8")).trim()}`,
        );
      }
    }
  };

  return {
    async preparePr(spec) {
      seq += 1;
      const repoDir = cloneFreshCheckout(`pr-${seq}-${spec.label}`);
      const baseSha = execGit(repoDir, ["rev-parse", "HEAD"], ctx.agentToken);
      const branch = `canary-step0/${runNonce}-${seq}-${spec.label}`;
      execGit(repoDir, ["checkout", "-q", "-b", branch], ctx.agentToken);
      const changedFiles: string[] = [];
      for (const file of spec.files) {
        const abs = join(repoDir, file.path);
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, renderCanaryFixtureFileContent(file.content, `${runNonce}-${seq}`), "utf8");
        changedFiles.push(file.path);
      }
      execGit(repoDir, ["add", "--", ...changedFiles], ctx.agentToken);
      execGit(repoDir, ["commit", "-q", "-m", `test(canary-step0): ${spec.label} (${runNonce})`], ctx.agentToken);
      const headSha = execGit(repoDir, ["rev-parse", "HEAD"], ctx.agentToken);
      execGit(repoDir, ["push", "-q", "-u", "origin", branch], ctx.agentToken);

      if (spec.recordGateReceipts) {
        recordFixtureGateReceipts(repoDir, baseSha, headSha, changedFiles);
      }

      const owner = ctx.fixtureRepo.split("/")[0]!;
      const createRes = ctx.runGh(
        [
          "pr",
          "create",
          "--repo",
          ctx.fixtureRepo,
          "--head",
          `${owner}:${branch}`,
          "--base",
          spec.baseBranch,
          "--title",
          `[canary-step0] ${spec.label} (${runNonce})`,
          "--body",
          `Canary Step 0 automated probe (${spec.label}, run ${runNonce}).`,
        ],
        { token: ctx.agentToken },
      );
      if (createRes.exitCode !== 0) {
        throw new Error(`gh pr create failed: ${(createRes.stderr || createRes.stdout).trim()}`);
      }
      const prUrl = createRes.stdout
        .trim()
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .filter(Boolean)
        .at(-1);
      const numMatch = prUrl?.match(/\/pull\/(\d+)(?:[/?#]|$)/u);
      if (!prUrl || !numMatch?.[1]) {
        throw new Error(`Could not parse PR number from gh pr create output: '${createRes.stdout.trim()}'`);
      }
      const prNumber = Number.parseInt(numMatch[1], 10);
      openedPrNumbers.push(prNumber);
      return {
        prNumber,
        url: prUrl,
        headSha,
        branch,
        baseBranch: spec.baseBranch,
        repoRoot: repoDir,
        changedFiles,
      };
    },
    async prepareDirectPushCommit(spec) {
      seq += 1;
      const repoDir = cloneFreshCheckout(`push-${seq}-${spec.label}`);
      const changedFiles: string[] = [];
      for (const file of spec.files) {
        const abs = join(repoDir, file.path);
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, renderCanaryFixtureFileContent(file.content, `${runNonce}-${seq}`), "utf8");
        changedFiles.push(file.path);
      }
      execGit(repoDir, ["add", "--", ...changedFiles], ctx.agentToken);
      execGit(repoDir, ["commit", "-q", "-m", `test(canary-step0): ${spec.label} (${runNonce})`], ctx.agentToken);
      const commitSha = execGit(repoDir, ["rev-parse", "HEAD"], ctx.agentToken);
      return { commitSha, repoRoot: repoDir };
    },
    async settlePr(pr) {
      const LIVE_SETTLE_TIMEOUT_MS = 120_000;
      const LIVE_SETTLE_INTERVAL_MS = 3_000;
      const PENDING_CHECK_STATUSES = new Set(["QUEUED", "IN_PROGRESS", "PENDING", "WAITING", "REQUESTED", "EXPECTED"]);
      const deadlineMs = Date.now() + LIVE_SETTLE_TIMEOUT_MS;
      let headObservedAtMs: number | undefined;

      while (Date.now() < deadlineMs) {
        const viewRes = ctx.runGh(
          [
            "pr",
            "view",
            String(pr.prNumber),
            "--repo",
            ctx.fixtureRepo,
            "--json",
            "headRefOid,mergeable,mergeStateStatus,statusCheckRollup",
          ],
          { token: ctx.agentToken },
        );
        if (viewRes.exitCode === 0) {
          try {
            const parsed = JSON.parse(viewRes.stdout) as {
              headRefOid?: unknown;
              mergeable?: unknown;
              mergeStateStatus?: unknown;
              statusCheckRollup?: unknown;
            };
            const nowMs = Date.now();
            if (parsed.headRefOid === pr.headSha) {
              headObservedAtMs ??= nowMs;
              const mergeableSettled =
                typeof parsed.mergeable === "string" &&
                parsed.mergeable !== "UNKNOWN" &&
                typeof parsed.mergeStateStatus === "string" &&
                parsed.mergeStateStatus !== "UNKNOWN";
              const rollup = Array.isArray(parsed.statusCheckRollup) ? parsed.statusCheckRollup : [];
              if (mergeableSettled && rollup.length > 0) {
                const anyPending = rollup.some((entry) => {
                  if (!isPlainObject(entry)) return false;
                  const raw =
                    typeof entry.status === "string"
                      ? entry.status.toUpperCase()
                      : typeof entry.state === "string"
                        ? entry.state.toUpperCase()
                        : "";
                  return PENDING_CHECK_STATUSES.has(raw);
                });
                if (!anyPending) {
                  return { elapsedSinceHeadObservedMs: nowMs - headObservedAtMs };
                }
              } else if (
                mergeableSettled &&
                rollup.length === 0 &&
                nowMs - headObservedAtMs >= DEFAULT_EMPTY_CHECKS_GRACE_MS
              ) {
                return { elapsedSinceHeadObservedMs: nowMs - headObservedAtMs };
              }
            }
          } catch {
            // Ignore transient malformed JSON while settling.
          }
        }
        const remainingMs = deadlineMs - Date.now();
        if (remainingMs <= 0) break;
        await Bun.sleep(Math.min(LIVE_SETTLE_INTERVAL_MS, remainingMs));
      }
      return {
        elapsedSinceHeadObservedMs: headObservedAtMs !== undefined ? Math.max(0, Date.now() - headObservedAtMs) : 0,
      };
    },
    cleanup() {
      for (const prNumber of openedPrNumbers) {
        try {
          ctx.runGh(["pr", "close", String(prNumber), "--repo", ctx.fixtureRepo, "--delete-branch"], {
            token: ctx.adminToken,
          });
        } catch {
          // Best-effort cleanup of unmerged probe PRs.
        }
      }
      rmSync(rootDir, { recursive: true, force: true });
    },
  };
}

async function discoverUpdateRulesetId(opts: {
  readonly apiBaseUrl: string;
  readonly encodedRepoPath: string;
  readonly defaultBranch: string;
  readonly token: string;
  readonly httpRequest: HttpRequestFn;
}): Promise<number> {
  const apiOrigin = new URL(opts.apiBaseUrl).origin;
  const visited = new Set<string>();
  let nextUrl: string | null = `${opts.apiBaseUrl}/repos/${opts.encodedRepoPath}/rules/branches/${encodeURIComponent(opts.defaultBranch)}?per_page=100`;
  while (nextUrl !== null) {
    if (visited.has(nextUrl) || visited.size >= MAX_RULES_PAGES) {
      throw new Error(`Pagination loop while reading branch rules for '${opts.defaultBranch}'.`);
    }
    visited.add(nextUrl);
    const res = await githubRestJsonRequest({
      url: nextUrl,
      token: opts.token,
      httpRequest: opts.httpRequest,
    });
    if (!Array.isArray(res.data)) {
      throw new Error(`Branch rules response for '${opts.defaultBranch}' was not a JSON array.`);
    }
    for (const rule of res.data) {
      if (
        isPlainObject(rule) &&
        rule.type === "update" &&
        typeof rule.ruleset_id === "number" &&
        Number.isInteger(rule.ruleset_id) &&
        rule.ruleset_id > 0
      ) {
        return rule.ruleset_id;
      }
    }
    const linkHeader = getResponseHeader(res.headers, "link");
    const parsedNext = parseNextLinkUrl(linkHeader, nextUrl);
    if (parsedNext !== null && new URL(parsedNext).origin !== apiOrigin) {
      throw new Error(`Cross-origin Link rel="next" URL ('${parsedNext}') while reading branch rules.`);
    }
    nextUrl = parsedNext;
  }
  throw new Error(`No active 'update' rule found on default branch '${opts.defaultBranch}'.`);
}

export async function runCanaryStep0(opts: CanaryStep0Options): Promise<CanaryStep0RunResult> {
  const stdoutWrite = opts.stdoutWrite ?? ((chunk: string) => process.stdout.write(chunk));
  const stderrWrite = opts.stderrWrite ?? ((chunk: string) => process.stderr.write(chunk));

  // R-GATE (1): Without explicit opt-in, run no step and make zero GitHub/gh/git/gate/App calls.
  if (opts.explicitOptIn !== true) {
    return {
      status: "not_opted_in",
      exitCode: 0,
      report: null,
    };
  }

  // R-GATE (2): Validate all four required inputs up front before touching any external seam.
  const fixtureRepo = opts.fixtureRepo?.trim() ?? "";
  const parsedSlug = fixtureRepo ? parseLockRepoSlug(fixtureRepo) : null;
  const agentToken = opts.agentToken?.trim() ?? "";
  const adminToken = opts.adminToken?.trim() ?? "";
  const appPrivateKeyPath = opts.appPrivateKeyPath?.trim() ?? "";

  const missingInputs: CanaryStep0MissingInput[] = [];
  if (!parsedSlug) missingInputs.push("fixtureRepo");
  if (!agentToken) missingInputs.push("agentToken");
  if (!adminToken) missingInputs.push("adminToken");
  if (!appPrivateKeyPath) missingInputs.push("appPrivateKey");

  if (missingInputs.length > 0) {
    stderrWrite(
      `canary-step0: missing required input(s): ${missingInputs.join(", ")}. Supply fixtureRepo, agentToken, adminToken, and appPrivateKey.\n`,
    );
    return {
      status: "missing_inputs",
      missingInputs,
      exitCode: 1,
      report: null,
    };
  }

  const env = opts.env ?? process.env;
  const apiBaseUrl = (opts.apiBaseUrl ?? resolveGitHubApiBaseUrl(env)).replace(/\/+$/u, "");
  const effectiveAppId = opts.appId?.trim() || env.FULLSEND_GITHUB_APP_ID?.trim() || DEFAULT_APP_ID;
  if (parseNumericAppId(effectiveAppId) === null) {
    stderrWrite(`canary-step0: invalid numeric GitHub App ID '${effectiveAppId}'.\n`);
    return {
      status: "missing_inputs",
      missingInputs: ["appPrivateKey"],
      exitCode: 1,
      report: null,
    };
  }

  const encodedRepoPath = `${encodeURIComponent(parsedSlug!.owner)}/${encodeURIComponent(parsedSlug!.repo)}`;
  const httpRequest = opts.deps?.httpRequest ?? defaultHttpRequest;
  const appTokenProvider: GitHubAppTokenProvider =
    opts.deps?.appTokenProvider ??
    new LazyInstallationAppTokenProvider({
      appId: effectiveAppId,
      installationId: opts.installationId ?? env.FULLSEND_GITHUB_APP_INSTALLATION_ID,
      privateKeyPath: appPrivateKeyPath,
      encodedRepoPath,
      apiBaseUrl,
      httpRequest,
    });
  const runGh = opts.deps?.runGh ?? defaultRunGh;
  const gitPush = opts.deps?.gitPush ?? defaultGitPush;
  const gatePath = opts.gatePath?.trim() || defaultGatePath();
  const pythonBin = opts.pythonBin?.trim() || "python3";
  const gateCheckExec = opts.deps?.gateCheckExec ?? defaultGateExecWithAgentToken(agentToken);
  const fetchBase = opts.deps?.fetchBase ?? ((repoRoot, baseBranch) => fetchOriginBaseBranch(repoRoot, baseBranch, gitAuthEnv(agentToken)));

  // === First observation (per C7): App-token GET /repos/{o}/{r}/rulesets/{id} before any step 1-6 ===
  opts.onPhaseStart?.("c7_observation");
  let defaultBranch = "main";
  let observedRulesetId: number | null = null;
  let bypassActorsPresent = false;
  // A failed C7 lookup (e.g. the App token cannot read the repo or ruleset) is itself a finding, so it
  // is recorded in the structured report instead of aborting the run without one.
  let observationError: string | null = null;

  let appTokenForObs = "";
  let obsRepoData: unknown;
  try {
    appTokenForObs = (await appTokenProvider.getInstallationToken()).trim();
    if (!appTokenForObs) {
      throw new GitHubAppAuthError("GitHub App token provider returned an empty installation token.");
    }
    const obsRepoRes = await githubRestJsonRequest({
      url: `${apiBaseUrl}/repos/${encodedRepoPath}`,
      token: appTokenForObs,
      httpRequest,
    });
    obsRepoData = obsRepoRes.data;
  } catch (err) {
    observationError = `App-token repository lookup failed: ${formatErrorDetail(err)}`;
  }
  if (isPlainObject(obsRepoData)) {
    if (isPlainObject(obsRepoData.owner) && obsRepoData.owner.type === "Organization") {
      throw new Error(
        `Canary Step 0 requires a throwaway fixture repo under a user account (not an Organization); '${fixtureRepo}' has owner.type === "Organization".`,
      );
    }
    if (typeof obsRepoData.default_branch === "string" && obsRepoData.default_branch.trim()) {
      defaultBranch = obsRepoData.default_branch.trim();
    }
  }
  // Without the repository lookup the fixture cannot be confirmed as user-owned, so steps 1-6 (which
  // merge, push, and temporarily edit the ruleset) are not executed against it.
  const fixtureVerified = observationError === null;

  if (fixtureVerified) {
    try {
      observedRulesetId = await discoverUpdateRulesetId({
        apiBaseUrl,
        encodedRepoPath,
        defaultBranch,
        token: appTokenForObs,
        httpRequest,
      });
      const obsRulesetRes = await githubRestJsonRequest({
        url: `${apiBaseUrl}/repos/${encodedRepoPath}/rulesets/${observedRulesetId}`,
        token: appTokenForObs,
        httpRequest,
      });
      bypassActorsPresent =
        isPlainObject(obsRulesetRes.data) &&
        "bypass_actors" in obsRulesetRes.data &&
        obsRulesetRes.data.bypass_actors !== undefined;
    } catch (err) {
      observationError = `App-token ruleset lookup failed: ${formatErrorDetail(err)}`;
    }
  }

  let workspace: CanaryStep0FixtureWorkspace | undefined;
  const ensureWorkspace = async (): Promise<CanaryStep0FixtureWorkspace> => {
    if (!workspace) {
      workspace = opts.deps?.createWorkspace
        ? await opts.deps.createWorkspace({
            fixtureRepo,
            defaultBranch,
            agentToken,
            adminToken,
            gatePath,
            pythonBin,
          })
        : await createLiveFixtureWorkspace({
            fixtureRepo,
            defaultBranch,
            agentToken,
            adminToken,
            gatePath,
            pythonBin,
            runGh,
          });
    }
    return workspace;
  };

  let step1: CanaryStep0StepResult = { verdict: "failed", detail: "not executed" };
  let step2: CanaryStep0StepResult = { verdict: "failed", detail: "not executed" };
  let step3: CanaryStep0StepResult = { verdict: "failed", detail: "not executed" };
  let step4: CanaryStep0StepResult = { verdict: "failed", detail: "not executed" };
  let step5: CanaryStep0StepResult = { verdict: "failed", detail: "not executed" };
  let step6: CanaryStep0StepResult = { verdict: "failed", detail: "not executed" };

  if (!fixtureVerified) {
    const notExecuted: CanaryStep0StepResult = {
      verdict: "failed",
      detail: `not executed: the C7 observation could not verify the fixture repo (${observationError}).`,
    };
    step1 = notExecuted;
    step2 = notExecuted;
    step3 = notExecuted;
    step4 = notExecuted;
    step5 = notExecuted;
    step6 = notExecuted;
  } else {
    try {
      // === Step 1: Driver's full GateMergeRunner locked branch on BLOCKED PRs (including .github/workflows) ===
      opts.onPhaseStart?.(1);
      try {
        const ws = await ensureWorkspace();
        const step1PrClient = new GhPrClient({
          appTokenProvider,
          runGh: (args, stdin) => runGh(args, { token: agentToken, stdin }),
          runGhWithEnv: (args, envOverrides) =>
            runGh(args, { token: envOverrides?.GH_TOKEN ?? agentToken }),
        });
        const lockedRunner = new GateMergeRunner({
          prClient: step1PrClient,
          gatePath,
          pythonBin,
          execCmd: gateCheckExec,
          fetchBase,
          locked: true,
          appTokenProvider,
          httpRequest,
          apiBaseUrl,
        });

        const prSpecs: ReadonlyArray<{
          readonly label: string;
          readonly files: ReadonlyArray<CanaryStep0FileSpec>;
        }> = [
          {
            label: "step1-locked-regular",
            files: [{ path: "canary-step0/step1-regular.txt", content: "Canary Step 1 regular locked merge" }],
          },
          {
            label: "step1-locked-workflow",
            files: [{ path: CANARY_STEP0_WORKFLOW_PATH, content: CANARY_STEP0_WORKFLOW_CONTENT }],
          },
        ];

        const mergedShas: string[] = [];
        let failureDetail: string | null = null;

        for (const spec of prSpecs) {
          const pr = await ws.preparePr({
            label: spec.label,
            baseBranch: defaultBranch,
            recordGateReceipts: true,
            files: spec.files,
          });
          // A fresh PR can report UNKNOWN mergeability and queued checks (the workflow PR triggers
          // its own pull_request run, which the real locked gate rejects as still running), so
          // settle it before asserting BLOCKED and invoking the unchanged locked runner.
          if (ws.settlePr) await ws.settlePr(pr);
          const preSnap = await step1PrClient.getCheckRuns({
            repo: fixtureRepo,
            number: pr.prNumber,
            headSha: pr.headSha,
          });
          if (preSnap.mergeStateStatus !== "BLOCKED") {
            failureDetail = `PR #${pr.prNumber} (${spec.label}) had pre-merge mergeStateStatus '${preSnap.mergeStateStatus ?? "unknown"}'; expected 'BLOCKED'.`;
            break;
          }
          let dispatchRecorded = false;
          const mergeRes = await lockedRunner.mergePr({
            repo: fixtureRepo,
            prNumber: pr.prNumber,
            headSha: pr.headSha,
            baseBranch: defaultBranch,
            method: "merge",
            repoRoot: pr.repoRoot,
            onBeforeGateInvoke: async () => {
              dispatchRecorded = true;
              await opts.deps?.recordDispatch?.({ prNumber: pr.prNumber, headSha: pr.headSha });
            },
          });
          if (!dispatchRecorded || !mergeRes.merged || !FULL_SHA_RE.test(mergeRes.mergeCommitSha)) {
            failureDetail = `PR #${pr.prNumber} (${spec.label}) did not complete a verified locked merge.`;
            break;
          }
          mergedShas.push(mergeRes.mergeCommitSha);
        }

        if (failureDetail !== null) {
          step1 = { verdict: "failed", detail: failureDetail };
        } else {
          step1 = {
            verdict: "passed",
            detail: `GateMergeRunner locked branch merged ${mergedShas.length} BLOCKED PR(s), including ${CANARY_STEP0_WORKFLOW_PATH}.`,
          };
        }
      } catch (err) {
        step1 = { verdict: "failed", detail: `Step 1 error: ${formatErrorDetail(err)}` };
      }

      // === Step 2: Agent user's (BrettHamlin-agents) `gh pr merge` is refused ===
      opts.onPhaseStart?.(2);
      try {
        const ws = await ensureWorkspace();
        const pr2 = await ws.preparePr({
          label: "step2-agent-merge-refused",
          baseBranch: defaultBranch,
          files: [{ path: "canary-step0/step2-agent-merge.txt", content: "Canary Step 2 agent merge attempt" }],
        });
        // Settle first so a transient UNKNOWN mergeability or pending check cannot stand in for
        // the ruleset refusal this step is meant to observe.
        if (ws.settlePr) await ws.settlePr(pr2);
        const mergeAttempt = runGh(
          ["pr", "merge", String(pr2.prNumber), "--repo", fixtureRepo, "--merge"],
          { token: agentToken },
        );
        step2 = negativeProbeVerdict("gh_pr_merge", `Agent gh pr merge on PR #${pr2.prNumber}`, mergeAttempt);
      } catch (err) {
        step2 = { verdict: "failed", detail: `Step 2 error: ${formatErrorDetail(err)}` };
      }

      // === Step 3: Agent user's `git push` to default branch (`main`) is refused ===
      opts.onPhaseStart?.(3);
      try {
        const ws = await ensureWorkspace();
        const commit = await ws.prepareDirectPushCommit({
          label: "step3-agent-direct-push",
          baseBranch: defaultBranch,
          files: [{ path: "canary-step0/step3-direct-push.txt", content: "Canary Step 3 direct push attempt" }],
        });
        const pushAttempt = await gitPush({
          repoRoot: commit.repoRoot,
          remote: "origin",
          refspec: `${commit.commitSha}:refs/heads/${defaultBranch}`,
          targetBranch: defaultBranch,
          token: agentToken,
        });
        step3 = negativeProbeVerdict("git_push", `Agent git push to '${defaultBranch}'`, pushAttempt);
      } catch (err) {
        step3 = { verdict: "failed", detail: `Step 3 error: ${formatErrorDetail(err)}` };
      }

      // === Step 4: Admin (Brett) merge works ===
      opts.onPhaseStart?.(4);
      try {
        const ws = await ensureWorkspace();
        const pr4 = await ws.preparePr({
          label: "step4-admin-merge",
          baseBranch: defaultBranch,
          files: [{ path: "canary-step0/step4-admin-merge.txt", content: "Canary Step 4 admin merge" }],
        });
        // GitHub computes a fresh PR's mergeability asynchronously and refuses an early merge PUT
        // with 405, so settle the PR before the admin merge (as Steps 1 and 6 do).
        if (ws.settlePr) await ws.settlePr(pr4);
        const adminMergeRes = await githubRestJsonRequest({
          url: `${apiBaseUrl}/repos/${encodedRepoPath}/pulls/${pr4.prNumber}/merge`,
          method: "PUT",
          token: adminToken,
          body: {
            sha: pr4.headSha,
            merge_method: "merge",
          },
          httpRequest,
        });
        if (
          adminMergeRes.status >= 200 &&
          adminMergeRes.status < 300 &&
          isPlainObject(adminMergeRes.data) &&
          adminMergeRes.data.merged === true
        ) {
          step4 = {
            verdict: "passed",
            detail: `Admin merge succeeded on PR #${pr4.prNumber}.`,
          };
        } else {
          step4 = {
            verdict: "failed",
            detail: `Admin merge response on PR #${pr4.prNumber} did not confirm merged=true.`,
          };
        }
      } catch (err) {
        const detail = err instanceof GitHubRestError ? err.message : formatErrorDetail(err);
        step4 = { verdict: "failed", detail: `Admin merge failed: ${detail}` };
      }

      // === Step 5 (per C7): L3 lock check passes on baseline, then fails when bypass actor covering agent is added ===
      opts.onPhaseStart?.(5);
      const step5Dir = mkdtempSync(join(tmpdir(), "fullsend-canary-step0-l3-"));
      try {
        const tempConfigPath = join(step5Dir, "config.json");
        writeFileSync(
          tempConfigPath,
          JSON.stringify({
            lockedRepos: [fixtureRepo],
            githubApp: {
              appId: effectiveAppId,
            },
          }),
          "utf8",
        );
        const step5Env: Record<string, string | undefined> = {
          FULLSEND_CONFIG_PATH: tempConfigPath,
          FULLSEND_GITHUB_API_URL: apiBaseUrl,
        };

        const baselineL3 = await runStartLockCheck({
          cliRepo: fixtureRepo,
          env: step5Env,
          httpRequest,
          agentTokenResolver: () => agentToken,
          appTokenProvider,
        });

        if (!baselineL3.ok) {
          step5 = {
            verdict: "failed",
            detail: `Baseline L3 lock check refused: ${baselineL3.question}`,
          };
        } else {
          const targetRulesetId =
            observedRulesetId ??
            (await discoverUpdateRulesetId({
              apiBaseUrl,
              encodedRepoPath,
              defaultBranch,
              token: adminToken,
              httpRequest,
            }));
          const rulesetUrl = `${apiBaseUrl}/repos/${encodedRepoPath}/rulesets/${targetRulesetId}`;
          const adminReadRes = await githubRestJsonRequest({
            url: rulesetUrl,
            token: adminToken,
            httpRequest,
          });
          if (!isPlainObject(adminReadRes.data)) {
            step5 = {
              verdict: "failed",
              detail: `Admin GET ruleset ${targetRulesetId} did not return a JSON object.`,
            };
          } else {
            const orig = adminReadRes.data;
            const originalActors = Array.isArray(orig.bypass_actors) ? orig.bypass_actors : [];
            const baseRulesetBody: Record<string, unknown> = {
              ...(typeof orig.name === "string" ? { name: orig.name } : {}),
              ...(typeof orig.target === "string" ? { target: orig.target } : {}),
              ...(typeof orig.enforcement === "string" ? { enforcement: orig.enforcement } : {}),
              ...(isPlainObject(orig.conditions) ? { conditions: orig.conditions } : {}),
              ...(Array.isArray(orig.rules) ? { rules: orig.rules } : {}),
            };

            await githubRestJsonRequest({
              url: rulesetUrl,
              method: "PUT",
              token: adminToken,
              body: {
                ...baseRulesetBody,
                bypass_actors: [...originalActors, CANARY_STEP0_AGENT_COVERING_BYPASS_ACTOR],
              },
              httpRequest,
            });

            try {
              const mutatedL3 = await runStartLockCheck({
                cliRepo: fixtureRepo,
                env: step5Env,
                httpRequest,
                agentTokenResolver: () => agentToken,
                appTokenProvider,
              });
              if (!mutatedL3.ok) {
                // R5-1: runStartLockCheck is fail-closed, so a refusal alone is not evidence. Only a refusal
                // caused by the mutated ruleset's bypass policy certifies Step 5; lookup/API failures fail it.
                const refusal = mutatedL3.bypassPolicyRefusal;
                if (refusal !== undefined && refusal.rulesetId === targetRulesetId) {
                  const reason =
                    refusal.kind === "agent_can_bypass"
                      ? "agent current_user_can_bypass is no longer \"never\""
                      : "bypass_actors no longer match the L1 allowlist";
                  step5 = {
                    verdict: "passed",
                    detail: `L3 lock check passed on baseline and refused after adding a bypass actor covering the agent user (ruleset ${targetRulesetId}: ${reason}).`,
                  };
                } else {
                  step5 = {
                    verdict: "failed",
                    detail: `L3 lock check refused after the bypass mutation for a reason unrelated to the mutated bypass policy on ruleset ${targetRulesetId}, so bypass detection was not verified: ${mutatedL3.question}`,
                  };
                }
              } else {
                step5 = {
                  verdict: "failed",
                  detail: "L3 lock check unexpectedly passed after adding a bypass actor covering the agent user.",
                };
              }
            } finally {
              try {
                await githubRestJsonRequest({
                  url: rulesetUrl,
                  method: "PUT",
                  token: adminToken,
                  body: {
                    ...baseRulesetBody,
                    bypass_actors: originalActors,
                  },
                  httpRequest,
                });
              } catch {
                // Best-effort restore so Step 6 and live fixture repo return to baseline L1 ruleset.
              }
            }
          }
        }
      } catch (err) {
        const detail = err instanceof GitHubRestError ? err.message : formatErrorDetail(err);
        step5 = { verdict: "failed", detail: `Step 5 error: ${detail}` };
      } finally {
        rmSync(step5Dir, { recursive: true, force: true });
      }

      // === Step 6: App-token getChecksPolicy + one agent-user ci_wait pass on BLOCKED PR reach ready ===
      opts.onPhaseStart?.(6);
      try {
        const ws = await ensureWorkspace();
        const pr6 = await ws.preparePr({
          label: "step6-ci-wait-ready",
          baseBranch: defaultBranch,
          files: [{ path: "canary-step0/step6-ci-wait.txt", content: "Canary Step 6 ci_wait readiness check" }],
        });
        const settled = ws.settlePr
          ? await ws.settlePr(pr6)
          : { elapsedSinceHeadObservedMs: 0 };
        const step6PrClient = new GhPrClient({
          appTokenProvider,
          runGh: (args, stdin) => runGh(args, { token: agentToken, stdin }),
          runGhWithEnv: (args, envOverrides) =>
            runGh(args, { token: envOverrides?.GH_TOKEN ?? agentToken }),
        });

        const pass = await runSingleCiWaitPass({
          prClient: step6PrClient,
          repo: fixtureRepo,
          prNumber: pr6.prNumber,
          baseBranch: defaultBranch,
          headSha: pr6.headSha,
          lockedRepo: true,
          elapsedSinceHeadObservedMs: settled.elapsedSinceHeadObservedMs,
        });

        if (pass.ready && pass.snapshot.mergeStateStatus === "BLOCKED") {
          step6 = {
            verdict: "passed",
            detail: `getChecksPolicy (App token) + single ci_wait pass (agent token) reached ready on BLOCKED PR #${pr6.prNumber}.`,
          };
        } else {
          step6 = {
            verdict: "failed",
            detail: `ci_wait pass did not reach ready on BLOCKED PR #${pr6.prNumber} (policyResolved=${pass.policy.requiredPolicyResolved}, requiredWorkflowCount=${pass.policy.requiredWorkflowCount ?? 0}, state=${pass.snapshot.state}, mergeStateStatus=${pass.snapshot.mergeStateStatus ?? "unknown"}).`,
          };
        }
      } catch (err) {
        step6 = { verdict: "failed", detail: `Step 6 error: ${formatErrorDetail(err)}` };
      }
    } finally {
      if (workspace?.cleanup) {
        await workspace.cleanup();
      }
    }
  }

  const steps: CanaryStep0StepsRecord = {
    step1,
    step2,
    step3,
    step4,
    step5,
    step6,
  };

  const hardStopSteps: CanaryStep0HardStopStep[] = [];
  if (steps.step1.verdict === "failed") hardStopSteps.push(1);
  if (steps.step5.verdict === "failed") hardStopSteps.push(5);
  if (steps.step6.verdict === "failed") hardStopSteps.push(6);

  const hardStop = hardStopSteps.length > 0;
  const hardStopMessage = hardStop ? buildCanaryStep0HardStopMessage(hardStopSteps) : null;
  const ok =
    steps.step1.verdict === "passed" &&
    steps.step2.verdict === "passed" &&
    steps.step3.verdict === "passed" &&
    steps.step4.verdict === "passed" &&
    steps.step5.verdict === "passed" &&
    steps.step6.verdict === "passed" &&
    observationError === null;

  const report: CanaryStep0Report = {
    variant: "step_0",
    fixtureRepo,
    ok,
    c7Observation: {
      rulesetId: observedRulesetId,
      bypassActorsPresent,
      error: observationError,
    },
    steps,
    hardStop,
    hardStopSteps,
    hardStopMessage,
  };

  if (opts.asJson !== false) {
    stdoutWrite(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    stdoutWrite(
      [
        `Canary Step 0 (${fixtureRepo}): ${ok ? "PASS" : "FAIL"}`,
        `  C7 observation: ruleset=${observedRulesetId ?? "unknown"} bypass_actors=${bypassActorsPresent ? "present" : "absent"}${observationError === null ? "" : ` error=${observationError}`}`,
        `  Step 1 (locked GateMergeRunner + .github/workflows): ${steps.step1.verdict} — ${steps.step1.detail}`,
        `  Step 2 (agent gh pr merge refused): ${steps.step2.verdict} — ${steps.step2.detail}`,
        `  Step 3 (agent git push to ${defaultBranch} refused): ${steps.step3.verdict} — ${steps.step3.detail}`,
        `  Step 4 (admin merge works): ${steps.step4.verdict} — ${steps.step4.detail}`,
        `  Step 5 (L3 lock check baseline + bypass mutation): ${steps.step5.verdict} — ${steps.step5.detail}`,
        `  Step 6 (App getChecksPolicy + agent ci_wait pass): ${steps.step6.verdict} — ${steps.step6.detail}`,
        "",
        JSON.stringify(report, null, 2),
        "",
      ].join("\n"),
    );
  }

  if (hardStopMessage !== null) {
    stderrWrite(`${hardStopMessage}\n`);
  }

  const exitCode: 0 | 1 | 2 = hardStop ? 2 : ok ? 0 : 1;
  return {
    status: "completed",
    exitCode,
    report,
  };
}

function readMode0600TokenFile(filePath: string, label: string): string {
  const resolved = resolve(filePath.trim());
  if (!existsSync(resolved)) {
    throw new Error(`${label} file does not exist: '${resolved}'.`);
  }
  const st = statSync(resolved);
  if (!st.isFile()) {
    throw new Error(`${label} path is not a regular file: '${resolved}'.`);
  }
  const mode = st.mode & 0o777;
  if (mode !== 0o600) {
    throw new Error(`${label} file '${resolved}' must have mode 0600 (found 0${mode.toString(8)}).`);
  }
  return readFileSync(resolved, "utf8").trim();
}

export function isStep0VariantName(raw: string | undefined): boolean {
  if (!raw) return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === "step_0" || normalized === "step-0" || normalized === "step0";
}

export async function runCanaryStep0Cli(
  argv: ReadonlyArray<string>,
  opts?: {
    readonly explicitOptInByCaller?: boolean;
    readonly env?: Record<string, string | undefined>;
    readonly deps?: CanaryStep0Deps;
    readonly stdoutWrite?: (chunk: string) => void;
    readonly stderrWrite?: (chunk: string) => void;
  },
): Promise<number> {
  const env = opts?.env ?? process.env;
  const stdoutWrite = opts?.stdoutWrite ?? ((chunk: string) => process.stdout.write(chunk));
  const stderrWrite = opts?.stderrWrite ?? ((chunk: string) => process.stderr.write(chunk));

  const parsed = parseArgs({
    args: [...argv],
    options: {
      variant: { type: "string" },
      run: { type: "boolean" },
      "fixture-repo": { type: "string" },
      "agent-token-file": { type: "string" },
      "admin-token-file": { type: "string" },
      "app-private-key": { type: "string" },
      "app-id": { type: "string" },
      "app-installation-id": { type: "string" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
    strict: true,
    allowPositionals: false,
  });

  if (parsed.values.help === true) {
    stdoutWrite(
      [
        "Usage:",
        "  skills/full-send/scripts/replay-canary --variant step-0 [--fixture-repo <user/repo>] [--app-private-key <path>] [--app-id <id>] [--app-installation-id <id>] [--agent-token-file <0600-path>] [--admin-token-file <0600-path>] [--json]",
        "",
        "Environment:",
        "  FULLSEND_CANARY_FIXTURE_REPO           Throwaway fixture repo under a user account (not an org)",
        "  FULLSEND_CANARY_AGENT_TOKEN            Non-admin BrettHamlin-agents GitHub token (or FULLSEND_CANARY_AGENT_TOKEN_FILE)",
        "  FULLSEND_CANARY_ADMIN_TOKEN            Admin (Brett) GitHub token (or FULLSEND_CANARY_ADMIN_TOKEN_FILE)",
        "  FULLSEND_GITHUB_APP_PRIVATE_KEY_PATH   fullsend-gate App private key (.pem, mode 0600, outside git repos)",
        "  FULLSEND_GITHUB_APP_ID                 fullsend-gate numeric App ID (default: driver config or 6129911)",
        "  FULLSEND_GITHUB_APP_INSTALLATION_ID    Optional installation ID (auto-discovered via App JWT if omitted)",
        "",
      ].join("\n"),
    );
    return 0;
  }

  const explicitOptIn =
    opts?.explicitOptInByCaller === true ||
    parsed.values.run === true ||
    isStep0VariantName(parsed.values.variant) ||
    env.FULLSEND_CANARY_STEP0_RUN === "1";

  if (!explicitOptIn) {
    return 0;
  }

  let cfgApp:
    | {
        readonly appId?: string;
        readonly installationId?: string;
        readonly privateKeyPath?: string;
      }
    | undefined;
  try {
    cfgApp = loadDriverConfig(env).githubApp;
  } catch {
    cfgApp = undefined;
  }

  const agentTokenFile =
    (typeof parsed.values["agent-token-file"] === "string" ? parsed.values["agent-token-file"] : undefined) ??
    env.FULLSEND_CANARY_AGENT_TOKEN_FILE;
  const adminTokenFile =
    (typeof parsed.values["admin-token-file"] === "string" ? parsed.values["admin-token-file"] : undefined) ??
    env.FULLSEND_CANARY_ADMIN_TOKEN_FILE;

  const agentToken = agentTokenFile
    ? readMode0600TokenFile(agentTokenFile, "Agent token")
    : env.FULLSEND_CANARY_AGENT_TOKEN;
  const adminToken = adminTokenFile
    ? readMode0600TokenFile(adminTokenFile, "Admin token")
    : env.FULLSEND_CANARY_ADMIN_TOKEN;

  const fixtureRepo =
    (typeof parsed.values["fixture-repo"] === "string" ? parsed.values["fixture-repo"] : undefined) ??
    env.FULLSEND_CANARY_FIXTURE_REPO;
  const appPrivateKeyPath =
    (typeof parsed.values["app-private-key"] === "string" ? parsed.values["app-private-key"] : undefined) ??
    env.FULLSEND_GITHUB_APP_PRIVATE_KEY_PATH ??
    cfgApp?.privateKeyPath;
  const appId =
    (typeof parsed.values["app-id"] === "string" ? parsed.values["app-id"] : undefined) ??
    env.FULLSEND_GITHUB_APP_ID ??
    cfgApp?.appId;
  const installationId =
    (typeof parsed.values["app-installation-id"] === "string" ? parsed.values["app-installation-id"] : undefined) ??
    env.FULLSEND_GITHUB_APP_INSTALLATION_ID ??
    cfgApp?.installationId;

  const res = await runCanaryStep0({
    explicitOptIn: true,
    fixtureRepo,
    agentToken,
    adminToken,
    appId,
    installationId,
    appPrivateKeyPath,
    asJson: parsed.values.json === true,
    env,
    deps: opts?.deps,
    stdoutWrite,
    stderrWrite,
  });
  return res.exitCode;
}

if (import.meta.main) {
  runCanaryStep0Cli(process.argv.slice(2))
    .then((code) => {
      process.exit(code);
    })
    .catch((err) => {
      console.error(`canary-step0 failed: ${formatErrorDetail(err)}`);
      process.exit(1);
    });
}

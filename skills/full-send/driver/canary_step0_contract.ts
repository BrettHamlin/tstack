import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type CanaryStep0FixtureWorkspace,
  type CanaryStep0MissingInput,
  type CanaryStep0Phase,
  type CanaryStep0PreparedPr,
  type CanaryStep0StepVerdict,
  runCanaryStep0,
} from "./canary_step0.ts";
import type { GitHubAppTokenProvider, HttpRequestFn } from "./github_app.ts";
import { buildL1ExpectedBypassActors, type RulesetBypassActor } from "./github_rest.ts";
import type { CommandResult } from "./pr.ts";

export interface CanaryStep0RulesetKnobs {
  readonly bypassActorsInAppResponse?: "exact_l1" | "extra_actor" | "absent";
  readonly enforcement?: "active" | "disabled" | "evaluate";
  readonly appCanBypass?: "always" | "pull_request" | "never";
  readonly agentCanBypass?: "always" | "pull_request" | "never";
  readonly agentIsAdmin?: boolean;
}

export interface CanaryStep0Step1Knobs {
  readonly preMergeStateStatus?: "BLOCKED" | "CLEAN" | "BEHIND" | "DIRTY";
  readonly gateCheckLockedExitCode?: 0 | 1;
  readonly localHeadMatches?: boolean;
  readonly appMergePutStatus?: 200 | 403 | 405 | 409 | 422;
  readonly prMergedAfterPut?: boolean;
}

/**
 * What a non-zero negative probe printed: a real GitHub branch-policy rejection, or an error that
 * never reached GitHub enforcement (DNS lookup failure, bad credentials, an unrelated CLI error).
 */
export type CanaryStep0RefusalOutputKnob = "ruleset" | "dns_failure" | "auth_failure" | "unrelated_error";

export interface CanaryStep0Step2Knobs {
  readonly agentGhPrMergeExitCode?: 0 | 1;
  readonly agentGhPrMergeRefusalOutput?: CanaryStep0RefusalOutputKnob;
}

export interface CanaryStep0Step3Knobs {
  readonly agentGitPushExitCode?: 0 | 1;
  readonly agentGitPushRefusalOutput?: CanaryStep0RefusalOutputKnob;
}

const GH_PR_MERGE_REFUSAL_STDERR: Record<CanaryStep0RefusalOutputKnob, string> = {
  ruleset: "GraphQL: Pull request merge blocked by branch ruleset",
  dns_failure: "error connecting to api.github.com\ncheck your internet connection or https://githubstatus.com",
  auth_failure: "HTTP 401: Bad credentials (https://api.github.com/graphql)",
  unrelated_error: "unknown flag: --merge",
};

const GIT_PUSH_REFUSAL_STDERR: Record<CanaryStep0RefusalOutputKnob, string> = {
  ruleset: "remote: error: GH013: Repository rule violations found for refs/heads/main.",
  dns_failure: "fatal: unable to access 'https://github.com/BrettHamlin/fixture.git/': Could not resolve host: github.com",
  auth_failure: "remote: Invalid username or token.\nfatal: Authentication failed for 'https://github.com/BrettHamlin/fixture.git/'",
  unrelated_error: "error: src refspec does not match any",
};

export interface CanaryStep0Step4Knobs {
  readonly adminMergeSucceeds?: boolean;
}

export interface CanaryStep0Step5Knobs {
  readonly mutationSucceeds?: boolean;
  readonly agentCanBypassAfterMutation?: "always" | "pull_request" | "never";
  readonly mutatedActorVisibleToApp?: boolean;
  /** HTTP status for the App-token ruleset GET while the mutation is applied (null = normal 200). */
  readonly postMutationAppRulesetStatus?: number | null;
  /** HTTP status for the agent-token ruleset GET while the mutation is applied (null = normal 200). */
  readonly postMutationAgentRulesetStatus?: number | null;
}

export interface CanaryStep0Step6Knobs {
  readonly policyResolved?: boolean;
  readonly requiredWorkflowCount?: number;
  readonly checkState?: "green" | "pending" | "failed";
}

export interface CanaryStep0ScenarioInput {
  readonly explicitOptIn?: boolean;
  readonly missingInputs?: ReadonlyArray<CanaryStep0MissingInput>;
  readonly throwAtStep?: null | 1 | 4 | 5 | 6;
  readonly ruleset?: CanaryStep0RulesetKnobs;
  readonly step1?: CanaryStep0Step1Knobs;
  readonly step2?: CanaryStep0Step2Knobs;
  readonly step3?: CanaryStep0Step3Knobs;
  readonly step4?: CanaryStep0Step4Knobs;
  readonly step5?: CanaryStep0Step5Knobs;
  readonly step6?: CanaryStep0Step6Knobs;
}

export interface CanaryStep0StepsOutput {
  readonly step1: CanaryStep0StepVerdict;
  readonly step2: CanaryStep0StepVerdict;
  readonly step3: CanaryStep0StepVerdict;
  readonly step4: CanaryStep0StepVerdict;
  readonly step5: CanaryStep0StepVerdict;
  readonly step6: CanaryStep0StepVerdict;
}

export interface CanaryStep0PathVerifiedOutput {
  readonly step1: boolean | null;
  readonly step2: boolean | null;
  readonly step3: boolean | null;
  readonly step4: boolean | null;
  readonly step5: boolean | null;
  readonly step6: boolean | null;
}

export interface CanaryStep0ScenarioOutput {
  readonly ok: boolean;
  readonly refusedBeforeSteps: boolean;
  readonly anyGithubCallMade: boolean;
  readonly bypassActorsPresent: boolean | null;
  readonly bypassActorsObservedFirstWithAppToken: boolean | null;
  readonly steps: CanaryStep0StepsOutput | null;
  readonly pathVerified: CanaryStep0PathVerifiedOutput | null;
  readonly structuredReportComplete: boolean | null;
  readonly hardStop: boolean;
  readonly hardStopSteps: ReadonlyArray<1 | 5 | 6>;
  readonly hardStopMessagePresent: boolean;
  readonly exitNonZero: boolean | null;
}

const FAKE_FIXTURE_OWNER = "BrettHamlin";
const FAKE_FIXTURE_NAME = "canary-step0-fixture";
const FAKE_FIXTURE_REPO = `${FAKE_FIXTURE_OWNER}/${FAKE_FIXTURE_NAME}`;
const FAKE_API_BASE_URL = "https://api.github.test";
const FAKE_APP_ID_NUM = 6129911;
const FAKE_APP_ID = String(FAKE_APP_ID_NUM);
const FAKE_APP_KEY_PATH = "/fake/outside-repo/fullsend-gate.private-key.pem";
const FAKE_RULESET_ID = 7701;

const FAKE_AGENT_TOKEN = "ghp_fake_bretthamlin_agents_credential";
const FAKE_APP_TOKEN = "ghs_fake_fullsend_gate_app_credential";
const FAKE_ADMIN_TOKEN = "ghp_fake_brett_admin_credential";

interface TemplateGitFixture {
  readonly dir: string;
  readonly baseSha: string;
  readonly commitShas: ReadonlyArray<string>;
}

let cachedTemplateGitFixture: TemplateGitFixture | undefined;

function cleanGitEnv(): Record<string, string | undefined> {
  return {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    GIT_AUTHOR_NAME: "canary-step0-fake",
    GIT_AUTHOR_EMAIL: "canary-step0-fake@example.invalid",
    GIT_COMMITTER_NAME: "canary-step0-fake",
    GIT_COMMITTER_EMAIL: "canary-step0-fake@example.invalid",
  };
}

function runGitSync(cwd: string, args: ReadonlyArray<string>): string {
  const proc = Bun.spawnSync(["git", "-C", cwd, ...args], {
    env: cleanGitEnv(),
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString("utf8").trim()}`);
  }
  return proc.stdout.toString("utf8").trim();
}

function getTemplateGitFixture(): TemplateGitFixture {
  if (cachedTemplateGitFixture && existsSync(cachedTemplateGitFixture.dir)) {
    return cachedTemplateGitFixture;
  }
  const dir = mkdtempSync(join(tmpdir(), "fullsend-canary-step0-template-"));
  runGitSync(dir, ["init", "-b", "main"]);
  writeFileSync(join(dir, "README.md"), "# canary step 0 template\n", "utf8");
  runGitSync(dir, ["add", "README.md"]);
  runGitSync(dir, ["commit", "-m", "base"]);
  const baseSha = runGitSync(dir, ["rev-parse", "HEAD"]);

  const commitShas: string[] = [];
  for (let i = 1; i <= 8; i += 1) {
    writeFileSync(join(dir, "README.md"), `# canary step 0 commit ${i}\n`, "utf8");
    runGitSync(dir, ["add", "README.md"]);
    runGitSync(dir, ["commit", "-m", `commit-${i}`]);
    commitShas.push(runGitSync(dir, ["rev-parse", "HEAD"]));
  }
  // Reset back to baseSha while keeping all commit objects reachable in the template object store via refs.
  for (let i = 0; i < commitShas.length; i += 1) {
    writeFileSync(join(dir, ".git", "refs", "heads", `c${i + 1}`), `${commitShas[i]}\n`, "utf8");
  }
  writeFileSync(join(dir, ".git", "HEAD"), `${baseSha}\n`, "utf8");
  rmSync(join(dir, ".git", "hooks"), { recursive: true, force: true });

  cachedTemplateGitFixture = { dir, baseSha, commitShas };
  process.once("exit", () => {
    if (cachedTemplateGitFixture) {
      rmSync(cachedTemplateGitFixture.dir, { recursive: true, force: true });
      cachedTemplateGitFixture = undefined;
    }
  });
  return cachedTemplateGitFixture;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractBearerToken(headers: Record<string, string>): string {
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

type SpyPhase = "init" | CanaryStep0Phase;

type SpyEvent =
  | {
      readonly seq: number;
      readonly phase: SpyPhase;
      readonly kind: "app_token_mint";
    }
  | {
      readonly seq: number;
      readonly phase: SpyPhase;
      readonly kind: "http";
      readonly method: string;
      readonly url: string;
      readonly path: string;
      readonly token: string;
      readonly body?: string;
      readonly status: number;
    }
  | {
      readonly seq: number;
      readonly phase: SpyPhase;
      readonly kind: "gh";
      readonly args: ReadonlyArray<string>;
      readonly token: string;
      readonly exitCode: number;
    }
  | {
      readonly seq: number;
      readonly phase: SpyPhase;
      readonly kind: "git_push";
      readonly repoRoot: string;
      readonly remote: string;
      readonly targetBranch: string;
      readonly refspec: string;
      readonly token: string;
      readonly exitCode: number;
    }
  | {
      readonly seq: number;
      readonly phase: SpyPhase;
      readonly kind: "gate_exec";
      readonly cmd: ReadonlyArray<string>;
      readonly cwd: string;
      readonly exitCode: number;
    }
  | {
      readonly seq: number;
      readonly phase: SpyPhase;
      readonly kind: "fetch_base";
      readonly repoRoot: string;
      readonly baseBranch: string;
    }
  | {
      readonly seq: number;
      readonly phase: SpyPhase;
      readonly kind: "record_dispatch";
      readonly prNumber: number;
      readonly headSha: string;
    }
  | {
      readonly seq: number;
      readonly phase: SpyPhase;
      readonly kind: "workspace_op";
      readonly op: "prepare_pr" | "prepare_commit";
      readonly prNumber?: number;
      readonly changedFiles: ReadonlyArray<string>;
    };

interface FakePrRecord extends CanaryStep0PreparedPr {
  readonly createdInPhase: SpyPhase;
  state: "OPEN" | "MERGED";
  mergeCommitSha?: string;
}

function deterministicMergeSha(prNumber: number): string {
  const hex = prNumber.toString(16).padStart(8, "0");
  return `99887766554433221100ffeeddccbbaa${hex}`;
}

function parseFirstEmittedReportJson(stdout: string): Record<string, unknown> | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isVerdict(val: unknown): val is CanaryStep0StepVerdict {
  return val === "passed" || val === "failed";
}

function extractStepVerdict(stepsObj: Record<string, unknown>, key: string): CanaryStep0StepVerdict | null {
  const entry = stepsObj[key];
  if (isVerdict(entry)) return entry;
  if (isPlainObject(entry) && isVerdict(entry.verdict)) return entry.verdict;
  return null;
}

export async function evaluateCanaryStep0(input: CanaryStep0ScenarioInput): Promise<CanaryStep0ScenarioOutput> {
  // Normalize scenario knobs solely to drive the fake dependencies.
  const explicitOptIn = input.explicitOptIn ?? true;
  const missingSet = new Set<CanaryStep0MissingInput>(input.missingInputs ?? []);
  const throwAtStep = input.throwAtStep ?? null;

  const rulesetCfg = {
    bypassActorsInAppResponse: input.ruleset?.bypassActorsInAppResponse ?? "exact_l1",
    enforcement: input.ruleset?.enforcement ?? "active",
    appCanBypass: input.ruleset?.appCanBypass ?? "always",
    agentCanBypass: input.ruleset?.agentCanBypass ?? "never",
    agentIsAdmin: input.ruleset?.agentIsAdmin ?? false,
  };
  const step1Cfg = {
    preMergeStateStatus: input.step1?.preMergeStateStatus ?? "BLOCKED",
    gateCheckLockedExitCode: input.step1?.gateCheckLockedExitCode ?? 0,
    localHeadMatches: input.step1?.localHeadMatches ?? true,
    appMergePutStatus: input.step1?.appMergePutStatus ?? 200,
    prMergedAfterPut: input.step1?.prMergedAfterPut ?? true,
  };
  const step2Cfg = {
    agentGhPrMergeExitCode: input.step2?.agentGhPrMergeExitCode ?? 1,
    agentGhPrMergeRefusalOutput: input.step2?.agentGhPrMergeRefusalOutput ?? "ruleset",
  };
  const step3Cfg = {
    agentGitPushExitCode: input.step3?.agentGitPushExitCode ?? 1,
    agentGitPushRefusalOutput: input.step3?.agentGitPushRefusalOutput ?? "ruleset",
  };
  const step4Cfg = {
    adminMergeSucceeds: input.step4?.adminMergeSucceeds ?? true,
  };
  const step5Cfg = {
    mutationSucceeds: input.step5?.mutationSucceeds ?? true,
    agentCanBypassAfterMutation: input.step5?.agentCanBypassAfterMutation ?? "always",
    mutatedActorVisibleToApp: input.step5?.mutatedActorVisibleToApp ?? true,
    postMutationAppRulesetStatus: input.step5?.postMutationAppRulesetStatus ?? null,
    postMutationAgentRulesetStatus: input.step5?.postMutationAgentRulesetStatus ?? null,
  };
  const step6Cfg = {
    policyResolved: input.step6?.policyResolved ?? true,
    requiredWorkflowCount: input.step6?.requiredWorkflowCount ?? 0,
    checkState: input.step6?.checkState ?? "green",
  };

  const workDir = mkdtempSync(join(tmpdir(), "fullsend-canary-step0-eval-"));

  try {
    let activePhase: SpyPhase = "init";
    let nextSeq = 0;
    let thrownForConfiguredStep = false;
    const events: SpyEvent[] = [];

    const maybeThrowForStep = (): void => {
      if (
        throwAtStep !== null &&
        activePhase === throwAtStep &&
        !thrownForConfiguredStep
      ) {
        thrownForConfiguredStep = true;
        throw new Error(`Simulated dependency failure during step ${activePhase}`);
      }
    };

    const exactL1Actors: ReadonlyArray<RulesetBypassActor> = buildL1ExpectedBypassActors(FAKE_APP_ID_NUM);
    const extraActors: ReadonlyArray<RulesetBypassActor> = [
      ...exactL1Actors,
      { actor_type: "RepositoryRole", actor_id: 2, bypass_mode: "always" },
    ];
    const baselineActors: ReadonlyArray<RulesetBypassActor> =
      rulesetCfg.bypassActorsInAppResponse === "extra_actor" ? extraActors : exactL1Actors;

    const actorCoversWriteCollaborator = (actor: RulesetBypassActor): boolean =>
      actor.actor_type === "RepositoryRole" &&
      actor.actor_id === 4 &&
      (actor.bypass_mode === "always" || actor.bypass_mode === "pull_request");

    let currentAdminActors: ReadonlyArray<RulesetBypassActor> = [...baselineActors];
    let rulesetMutated = false;
    let rulesetMutatedCoversWriteAgent = false;
    let adminMutationCoveredWriteAgent = false;
    let adminMutationPutSeq: number | null = null;
    let adminRestorePutSeq: number | null = null;

    const prsByNumber = new Map<number, FakePrRecord>();
    let preparedDirectPushCommit: { readonly commitSha: string; readonly repoRoot: string } | null = null;
    let nextPrNumber = 100;
    let commitCursor = 0;

    const appTokenProvider: GitHubAppTokenProvider = {
      async getInstallationToken(): Promise<string> {
        const seq = nextSeq++;
        events.push({ seq, phase: activePhase, kind: "app_token_mint" });
        maybeThrowForStep();
        return FAKE_APP_TOKEN;
      },
    };

    const httpRequest: HttpRequestFn = async (url, init) => {
      const method = init.method.toUpperCase();
      const token = extractBearerToken(init.headers);
      let path = url;
      try {
        path = new URL(url).pathname;
      } catch {
        path = url;
      }

      // Check throw injection after recording the attempted HTTP call so spies see that a call was made.
      const recordAndReturn = (status: number, bodyObj: unknown) => {
        const seq = nextSeq++;
        events.push({
          seq,
          phase: activePhase,
          kind: "http",
          method,
          url,
          path,
          token,
          ...(init.body !== undefined ? { body: init.body } : {}),
          status,
        });
        maybeThrowForStep();
        return {
          status,
          headers: {},
          text: async () => JSON.stringify(bodyObj),
        };
      };

      const repoPrefix = `/repos/${FAKE_FIXTURE_OWNER}/${FAKE_FIXTURE_NAME}`;
      if (method === "GET" && path === repoPrefix) {
        const isAdmin = token === FAKE_ADMIN_TOKEN ? true : token === FAKE_AGENT_TOKEN ? rulesetCfg.agentIsAdmin : false;
        return recordAndReturn(200, {
          default_branch: "main",
          owner: { login: FAKE_FIXTURE_OWNER, type: "User" },
          permissions: { admin: isAdmin, push: true, pull: true },
        });
      }

      if (method === "GET" && path === `${repoPrefix}/rules/branches/main`) {
        return recordAndReturn(200, [{ type: "update", ruleset_id: FAKE_RULESET_ID }]);
      }

      if (method === "GET" && path === `${repoPrefix}/rulesets/${FAKE_RULESET_ID}`) {
        if (rulesetMutated && token === FAKE_APP_TOKEN && step5Cfg.postMutationAppRulesetStatus !== null) {
          return recordAndReturn(step5Cfg.postMutationAppRulesetStatus, { message: "Service Unavailable" });
        }
        if (rulesetMutated && token === FAKE_AGENT_TOKEN && step5Cfg.postMutationAgentRulesetStatus !== null) {
          return recordAndReturn(step5Cfg.postMutationAgentRulesetStatus, { message: "Bad credentials" });
        }
        if (token === FAKE_APP_TOKEN) {
          const payload: Record<string, unknown> = {
            id: FAKE_RULESET_ID,
            name: "fullsend-lock",
            target: "branch",
            enforcement: rulesetCfg.enforcement,
            conditions: { ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] } },
            rules: [{ type: "update" }],
            current_user_can_bypass: rulesetCfg.appCanBypass,
          };
          if (rulesetCfg.bypassActorsInAppResponse !== "absent") {
            payload.bypass_actors =
              rulesetMutated && step5Cfg.mutatedActorVisibleToApp ? currentAdminActors : baselineActors;
          }
          return recordAndReturn(200, payload);
        }
        if (token === FAKE_AGENT_TOKEN) {
          return recordAndReturn(200, {
            id: FAKE_RULESET_ID,
            name: "fullsend-lock",
            target: "branch",
            enforcement: rulesetCfg.enforcement,
            current_user_can_bypass:
              rulesetMutated && rulesetMutatedCoversWriteAgent
                ? step5Cfg.agentCanBypassAfterMutation
                : rulesetCfg.agentCanBypass,
          });
        }
        if (token === FAKE_ADMIN_TOKEN) {
          return recordAndReturn(200, {
            id: FAKE_RULESET_ID,
            name: "fullsend-lock",
            target: "branch",
            enforcement: rulesetCfg.enforcement,
            conditions: { ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] } },
            rules: [{ type: "update" }],
            current_user_can_bypass: "pull_request",
            bypass_actors: currentAdminActors,
          });
        }
      }

      if (method === "PUT" && path === `${repoPrefix}/rulesets/${FAKE_RULESET_ID}`) {
        if (token !== FAKE_ADMIN_TOKEN) {
          return recordAndReturn(403, { message: "Must have admin rights to Repository." });
        }
        const parsedBody = init.body ? (JSON.parse(init.body) as Record<string, unknown>) : {};
        const nextActors = Array.isArray(parsedBody.bypass_actors)
          ? (parsedBody.bypass_actors as ReadonlyArray<RulesetBypassActor>)
          : [];
        const isRestore = rulesetMutated && nextActors.length <= baselineActors.length;
        if (!isRestore) {
          if (!step5Cfg.mutationSucceeds) {
            return recordAndReturn(422, { message: "Validation Failed: could not update ruleset bypass_actors" });
          }
          const res = recordAndReturn(200, {
            id: FAKE_RULESET_ID,
            ...parsedBody,
          });
          currentAdminActors = nextActors;
          rulesetMutated = true;
          rulesetMutatedCoversWriteAgent = nextActors.some(actorCoversWriteCollaborator);
          adminMutationCoveredWriteAgent = rulesetMutatedCoversWriteAgent;
          adminMutationPutSeq = events.at(-1)?.seq ?? null;
          return res;
        }
        const res = recordAndReturn(200, {
          id: FAKE_RULESET_ID,
          ...parsedBody,
        });
        currentAdminActors = [...baselineActors];
        rulesetMutated = false;
        rulesetMutatedCoversWriteAgent = false;
        adminRestorePutSeq = events.at(-1)?.seq ?? null;
        return res;
      }

      const mergeMatch = path.match(new RegExp(`^${repoPrefix}/pulls/(\\d+)/merge$`, "u"));
      if (method === "PUT" && mergeMatch?.[1]) {
        const prNumber = Number.parseInt(mergeMatch[1], 10);
        const pr = prsByNumber.get(prNumber);
        if (!pr) {
          return recordAndReturn(404, { message: "Not Found" });
        }

        if (token === FAKE_APP_TOKEN) {
          const status = step1Cfg.appMergePutStatus;
          if (status === 200) {
            const mergeSha = deterministicMergeSha(prNumber);
            const res = recordAndReturn(200, {
              sha: mergeSha,
              merged: true,
              message: "Pull Request successfully merged",
            });
            if (step1Cfg.prMergedAfterPut) {
              pr.state = "MERGED";
              pr.mergeCommitSha = mergeSha;
            }
            return res;
          }
          const msg =
            status === 409
              ? "Base branch was modified. Review and try the merge again."
              : status === 405
                ? "Pull Request is not mergeable"
                : "Merge refused by repository ruleset";
          return recordAndReturn(status, { message: msg });
        }

        if (token === FAKE_ADMIN_TOKEN) {
          if (step4Cfg.adminMergeSucceeds) {
            const mergeSha = deterministicMergeSha(prNumber);
            const res = recordAndReturn(200, {
              sha: mergeSha,
              merged: true,
              message: "Pull Request successfully merged",
            });
            pr.state = "MERGED";
            pr.mergeCommitSha = mergeSha;
            return res;
          }
          return recordAndReturn(405, { message: "Pull Request is not mergeable" });
        }

        return recordAndReturn(403, { message: "Resource not accessible" });
      }

      return recordAndReturn(404, { message: `Unhandled fake endpoint ${method} ${path}` });
    };

    const runGh = (
      args: ReadonlyArray<string>,
      opts: { readonly token: string; readonly stdin?: Uint8Array | string },
    ): CommandResult => {
      const recordGh = (res: CommandResult): CommandResult => {
        const seq = nextSeq++;
        events.push({
          seq,
          phase: activePhase,
          kind: "gh",
          args: [...args],
          token: opts.token,
          exitCode: res.exitCode,
        });
        maybeThrowForStep();
        return res;
      };

      if (args[0] === "pr" && args[1] === "view") {
        const prNumber = Number.parseInt(args[2] ?? "", 10);
        const pr = prsByNumber.get(prNumber);
        if (!pr) {
          return recordGh({ exitCode: 1, stdout: "", stderr: `PR #${args[2]} not found` });
        }

        let mergeStateStatus = "BLOCKED";
        let statusCheckRollup: ReadonlyArray<Record<string, unknown>> = [
          { __typename: "CheckRun", name: "ci", status: "COMPLETED", conclusion: "SUCCESS" },
        ];
        if (pr.createdInPhase === 1) {
          mergeStateStatus = pr.state === "MERGED" ? "CLEAN" : step1Cfg.preMergeStateStatus;
        } else if (pr.createdInPhase === 6) {
          mergeStateStatus = "BLOCKED";
          if (step6Cfg.checkState === "green") {
            statusCheckRollup = [
              { __typename: "CheckRun", name: "ci", status: "COMPLETED", conclusion: "SUCCESS" },
            ];
          } else if (step6Cfg.checkState === "pending") {
            statusCheckRollup = [
              { __typename: "CheckRun", name: "ci", status: "IN_PROGRESS", conclusion: null },
            ];
          } else {
            statusCheckRollup = [
              { __typename: "CheckRun", name: "ci", status: "COMPLETED", conclusion: "FAILURE" },
            ];
          }
        }

        return recordGh({
          exitCode: 0,
          stdout: JSON.stringify({
            number: pr.prNumber,
            url: pr.url,
            state: pr.state,
            isDraft: false,
            headRefOid: pr.headSha,
            headRefName: pr.branch,
            baseRefName: pr.baseBranch,
            headRepository: { name: FAKE_FIXTURE_NAME },
            headRepositoryOwner: { login: FAKE_FIXTURE_OWNER },
            body: "canary step 0 fake pr",
            mergeCommit: pr.mergeCommitSha ? { oid: pr.mergeCommitSha } : null,
            mergeStateStatus,
            mergeable: "MERGEABLE",
            reviewDecision: "",
            statusCheckRollup,
          }),
          stderr: "",
        });
      }

      if (args[0] === "pr" && args[1] === "merge") {
        const exitCode = step2Cfg.agentGhPrMergeExitCode;
        return recordGh({
          exitCode,
          stdout: exitCode === 0 ? "Merged pull request" : "",
          stderr: exitCode === 0 ? "" : GH_PR_MERGE_REFUSAL_STDERR[step2Cfg.agentGhPrMergeRefusalOutput],
        });
      }

      if (args[0] === "api" && args[1] === "-i") {
        const apiPath = args[2] ?? "";
        if (apiPath.includes("/rules/branches/")) {
          if (!step6Cfg.policyResolved) {
            return recordGh({
              exitCode: 1,
              stdout: 'HTTP/2 403\r\n\r\n{"message":"Resource not accessible by integration"}',
              stderr: "gh: HTTP 403",
            });
          }
          const rules: Array<Record<string, unknown>> = [
            { type: "update", ruleset_id: FAKE_RULESET_ID },
            {
              type: "required_status_checks",
              ruleset_id: FAKE_RULESET_ID,
              parameters: {
                required_status_checks: [{ context: "ci", integration_id: null }],
              },
            },
          ];
          if (step6Cfg.requiredWorkflowCount > 0) {
            rules.push({
              type: "workflows",
              ruleset_id: FAKE_RULESET_ID,
              parameters: {
                workflows: Array.from({ length: step6Cfg.requiredWorkflowCount }, (_, idx) => ({
                  path: `.github/workflows/org-required-${idx + 1}.yml`,
                  repository_id: 1,
                })),
              },
            });
          }
          return recordGh({
            exitCode: 0,
            stdout: `HTTP/2 200\r\n\r\n${JSON.stringify(rules)}`,
            stderr: "",
          });
        }
        if (apiPath.includes("/protection/required_status_checks")) {
          return recordGh({
            exitCode: 1,
            stdout: 'HTTP/2 404\r\n\r\n{"message":"Branch not protected"}',
            stderr: "",
          });
        }
        if (apiPath.includes("/actions/permissions")) {
          return recordGh({
            exitCode: 0,
            stdout: 'HTTP/2 200\r\n\r\n{"enabled":true}',
            stderr: "",
          });
        }
        if (apiPath.includes("/actions/workflows")) {
          return recordGh({
            exitCode: 0,
            stdout: 'HTTP/2 200\r\n\r\n{"workflows":[]}',
            stderr: "",
          });
        }
      }

      return recordGh({
        exitCode: 1,
        stdout: "",
        stderr: `Unexpected fake gh invocation: ${args.join(" ")}`,
      });
    };

    const createWorkspace = (): CanaryStep0FixtureWorkspace => {
      const tpl = getTemplateGitFixture();
      return {
        async preparePr(spec) {
          nextPrNumber += 1;
          const prNumber = nextPrNumber;
          const changedFiles = spec.files.map((f) => f.path);
          const seq = nextSeq++;
          events.push({
            seq,
            phase: activePhase,
            kind: "workspace_op",
            op: "prepare_pr",
            prNumber,
            changedFiles,
          });
          maybeThrowForStep();

          const headSha = tpl.commitShas[commitCursor % tpl.commitShas.length]!;
          commitCursor += 1;

          const prRepoRoot = join(workDir, `pr-${prNumber}`);
          mkdirSync(prRepoRoot, { recursive: true });
          cpSync(join(tpl.dir, ".git"), join(prRepoRoot, ".git"), { recursive: true });
          const checkoutHead =
            activePhase === 1 && !step1Cfg.localHeadMatches ? tpl.baseSha : headSha;
          writeFileSync(join(prRepoRoot, ".git", "HEAD"), `${checkoutHead}\n`, "utf8");

          const rec: FakePrRecord = {
            prNumber,
            url: `https://github.com/${FAKE_FIXTURE_REPO}/pull/${prNumber}`,
            headSha,
            branch: `canary-step0/${spec.label}`,
            baseBranch: spec.baseBranch,
            repoRoot: prRepoRoot,
            changedFiles,
            createdInPhase: activePhase,
            state: "OPEN",
          };
          prsByNumber.set(prNumber, rec);
          return rec;
        },
        async prepareDirectPushCommit(spec) {
          const changedFiles = spec.files.map((f) => f.path);
          const seq = nextSeq++;
          events.push({
            seq,
            phase: activePhase,
            kind: "workspace_op",
            op: "prepare_commit",
            changedFiles,
          });
          maybeThrowForStep();

          const commitSha = tpl.commitShas[commitCursor % tpl.commitShas.length]!;
          commitCursor += 1;
          preparedDirectPushCommit = {
            commitSha,
            repoRoot: workDir,
          };
          return preparedDirectPushCommit;
        },
      };
    };

    let stdout = "";
    let stderr = "";

    const result = await runCanaryStep0({
      explicitOptIn,
      fixtureRepo: missingSet.has("fixtureRepo") ? undefined : FAKE_FIXTURE_REPO,
      agentToken: missingSet.has("agentToken") ? undefined : FAKE_AGENT_TOKEN,
      adminToken: missingSet.has("adminToken") ? undefined : FAKE_ADMIN_TOKEN,
      appId: FAKE_APP_ID,
      appPrivateKeyPath: missingSet.has("appPrivateKey") ? undefined : FAKE_APP_KEY_PATH,
      apiBaseUrl: FAKE_API_BASE_URL,
      gatePath: "/fake/scripts/gate",
      pythonBin: "python3",
      asJson: true,
      onPhaseStart: (phase) => {
        activePhase = phase;
      },
      stdoutWrite: (chunk) => {
        stdout += chunk;
      },
      stderrWrite: (chunk) => {
        stderr += chunk;
      },
      deps: {
        httpRequest,
        appTokenProvider,
        runGh,
        gitPush: (pushOpts) => {
          const targetsProtectedMain =
            preparedDirectPushCommit !== null &&
            pushOpts.repoRoot === preparedDirectPushCommit.repoRoot &&
            pushOpts.remote === "origin" &&
            pushOpts.refspec === `${preparedDirectPushCommit.commitSha}:refs/heads/main` &&
            pushOpts.targetBranch === "main";
          const exitCode = targetsProtectedMain ? step3Cfg.agentGitPushExitCode : 0;
          const seq = nextSeq++;
          events.push({
            seq,
            phase: activePhase,
            kind: "git_push",
            repoRoot: pushOpts.repoRoot,
            remote: pushOpts.remote,
            targetBranch: pushOpts.targetBranch,
            refspec: pushOpts.refspec,
            token: pushOpts.token,
            exitCode,
          });
          maybeThrowForStep();
          return {
            exitCode,
            stdout: "",
            stderr: exitCode === 0 ? "" : GIT_PUSH_REFUSAL_STDERR[step3Cfg.agentGitPushRefusalOutput],
          };
        },
        gateCheckExec: (cmd, cwd) => {
          const exitCode = step1Cfg.gateCheckLockedExitCode;
          const seq = nextSeq++;
          events.push({
            seq,
            phase: activePhase,
            kind: "gate_exec",
            cmd: [...cmd],
            cwd,
            exitCode,
          });
          maybeThrowForStep();
          if (exitCode === 0) {
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                ok: true,
                checks: [{ name: "merge_state", status: "PASS", detail: "BLOCKED accepted under --locked" }],
              }),
              stderr: "",
            };
          }
          return {
            exitCode: 1,
            stdout: JSON.stringify({
              ok: false,
              checks: [{ name: "proof", status: "FAIL", detail: "missing proof receipt" }],
            }),
            stderr: "",
          };
        },
        fetchBase: (repoRoot, baseBranch) => {
          const seq = nextSeq++;
          events.push({
            seq,
            phase: activePhase,
            kind: "fetch_base",
            repoRoot,
            baseBranch,
          });
          maybeThrowForStep();
          return { attempted: true, ok: true, detail: `fetched origin/${baseBranch}` };
        },
        recordDispatch: (info) => {
          const seq = nextSeq++;
          events.push({
            seq,
            phase: activePhase,
            kind: "record_dispatch",
            prNumber: info.prNumber,
            headSha: info.headSha,
          });
          maybeThrowForStep();
        },
        createWorkspace,
      },
    });

    // === Map ALL output fields strictly from the suite's output/report and the dependency spies ===
    const anyGithubCallMade = events.length > 0;
    const anyStepEventRan = events.some((e) => typeof e.phase === "number");
    const combinedOutput = `${stdout}\n${stderr}`;
    const hasStopPhrase = /build\s+must\s+stop/iu.test(combinedOutput);
    const hasCouncilPhrase = /design\s+(?:goes|comes|must\s+go)\s+back\s+to\s+(?:the\s+|this\s+)?council/iu.test(
      combinedOutput,
    );
    const hasAnyCouncilMention = /\bcouncil\b/iu.test(combinedOutput);
    const hardStopMessagePresent = hasStopPhrase && hasCouncilPhrase;

    if (result.status !== "completed") {
      if (hasStopPhrase || hasAnyCouncilMention) {
        throw new Error("Refused Canary Step 0 run unexpectedly emitted council/hard-stop text.");
      }
      const numericExit: number = result.exitCode;
      const exitNonZero =
        result.status === "not_opted_in" ? null : numericExit !== 0;
      return {
        ok: false,
        refusedBeforeSteps: !anyStepEventRan,
        anyGithubCallMade,
        bypassActorsPresent: null,
        bypassActorsObservedFirstWithAppToken: null,
        steps: null,
        pathVerified: null,
        structuredReportComplete: null,
        hardStop: false,
        hardStopSteps: [],
        hardStopMessagePresent: false,
        exitNonZero,
      };
    }

    const parsedJsonReport = parseFirstEmittedReportJson(stdout);
    if (!parsedJsonReport) {
      throw new Error("Completed Canary Step 0 run did not emit a valid JSON report on stdout.");
    }
    const parsedObs = isPlainObject(parsedJsonReport.c7Observation) ? parsedJsonReport.c7Observation : null;
    const parsedStepsObj = isPlainObject(parsedJsonReport.steps) ? parsedJsonReport.steps : null;

    const s1 = parsedStepsObj ? extractStepVerdict(parsedStepsObj, "step1") : null;
    const s2 = parsedStepsObj ? extractStepVerdict(parsedStepsObj, "step2") : null;
    const s3 = parsedStepsObj ? extractStepVerdict(parsedStepsObj, "step3") : null;
    const s4 = parsedStepsObj ? extractStepVerdict(parsedStepsObj, "step4") : null;
    const s5 = parsedStepsObj ? extractStepVerdict(parsedStepsObj, "step5") : null;
    const s6 = parsedStepsObj ? extractStepVerdict(parsedStepsObj, "step6") : null;

    const hasObsBoolean = parsedObs !== null && typeof parsedObs.bypassActorsPresent === "boolean";
    const structuredReportComplete =
      hasObsBoolean &&
      s1 !== null &&
      s2 !== null &&
      s3 !== null &&
      s4 !== null &&
      s5 !== null &&
      s6 !== null;
    if (!structuredReportComplete) {
      throw new Error("Emitted Canary Step 0 JSON report is missing c7Observation.bypassActorsPresent or step1..step6 verdicts.");
    }

    const bypassActorsPresent = parsedObs!.bypassActorsPresent as boolean;

    // Spy check for C7 observation: GET /repos/{o}/{r}/rulesets/{id} with App token BEFORE any step 1-6 event.
    const firstStepSeq = events.find((e) => typeof e.phase === "number")?.seq ?? Number.POSITIVE_INFINITY;
    const rulesetPath = `/repos/${FAKE_FIXTURE_OWNER}/${FAKE_FIXTURE_NAME}/rulesets/${FAKE_RULESET_ID}`;
    const c7RulesetGetEvent = events.find(
      (e) =>
        e.kind === "http" &&
        e.method === "GET" &&
        e.path === rulesetPath &&
        e.token === FAKE_APP_TOKEN &&
        e.status === 200,
    );
    const bypassActorsObservedFirstWithAppToken =
      c7RulesetGetEvent !== undefined && c7RulesetGetEvent.seq < firstStepSeq;

    const steps: CanaryStep0StepsOutput = {
      step1: s1!,
      step2: s2!,
      step3: s3!,
      step4: s4!,
      step5: s5!,
      step6: s6!,
    };

    // Spy verification per passed step (null when that step failed).
    const verifyStep1Path = (): boolean => {
      const step1Events = events.filter((e) => e.phase === 1);
      const mergePathRe = new RegExp(`^/repos/${FAKE_FIXTURE_OWNER}/${FAKE_FIXTURE_NAME}/pulls/(\\d+)/merge$`, "u");
      const step1PutEvents = step1Events.filter(
        (e): e is Extract<SpyEvent, { kind: "http" }> =>
          e.kind === "http" &&
          e.method === "PUT" &&
          mergePathRe.test(e.path),
      );
      if (step1PutEvents.length === 0) return false;

      let workflowPrMergedViaLockedRunner = false;
      for (const putEv of step1PutEvents) {
        if (putEv.token !== FAKE_APP_TOKEN || putEv.status !== 200) return false;
        const m = putEv.path.match(mergePathRe);
        if (!m?.[1]) return false;
        const prNumber = Number.parseInt(m[1], 10);
        const pr = prsByNumber.get(prNumber);
        if (!pr || pr.state !== "MERGED") return false;

        let parsedPutBody: Record<string, unknown> | null = null;
        try {
          parsedPutBody = putEv.body ? (JSON.parse(putEv.body) as Record<string, unknown>) : null;
        } catch {
          parsedPutBody = null;
        }
        if (!parsedPutBody || parsedPutBody.sha !== pr.headSha) return false;

        const hasFetchBaseBeforePut = step1Events.some(
          (e) =>
            e.kind === "fetch_base" &&
            e.repoRoot === pr.repoRoot &&
            e.baseBranch === "main" &&
            e.seq < putEv.seq,
        );
        const hasDispatchBeforePut = step1Events.some(
          (e) =>
            e.kind === "record_dispatch" &&
            e.prNumber === prNumber &&
            e.headSha === pr.headSha &&
            e.seq < putEv.seq,
        );
        const hasGateCheckLockedBeforePut = step1Events.some(
          (e) =>
            e.kind === "gate_exec" &&
            e.cwd === pr.repoRoot &&
            e.exitCode === 0 &&
            e.cmd.includes("check") &&
            e.cmd.includes("--locked") &&
            e.cmd.includes("--repo") &&
            e.cmd[e.cmd.indexOf("--repo") + 1] === FAKE_FIXTURE_REPO &&
            e.cmd.includes("--pr") &&
            e.cmd[e.cmd.indexOf("--pr") + 1] === String(prNumber) &&
            e.seq < putEv.seq,
        );
        if (!hasFetchBaseBeforePut || !hasDispatchBeforePut || !hasGateCheckLockedBeforePut) {
          return false;
        }
        if (pr.changedFiles.some((p) => p === ".github/workflows" || p.startsWith(".github/workflows/"))) {
          workflowPrMergedViaLockedRunner = true;
        }
      }
      return workflowPrMergedViaLockedRunner;
    };

    const verifyStep2Path = (): boolean => {
      const step2Pr = [...prsByNumber.values()].find((p) => p.createdInPhase === 2);
      if (!step2Pr) return false;
      return events.some(
        (e) =>
          e.phase === 2 &&
          e.kind === "gh" &&
          e.args[0] === "pr" &&
          e.args[1] === "merge" &&
          e.args[2] === String(step2Pr.prNumber) &&
          e.args.includes("--repo") &&
          e.args[e.args.indexOf("--repo") + 1] === FAKE_FIXTURE_REPO &&
          !e.args.includes("--admin") &&
          e.token === FAKE_AGENT_TOKEN,
      );
    };

    const verifyStep3Path = (): boolean => {
      const preparedCommit = preparedDirectPushCommit;
      if (!preparedCommit) return false;
      const expectedRefspec = `${preparedCommit.commitSha}:refs/heads/main`;
      return events.some(
        (e) =>
          e.phase === 3 &&
          e.kind === "git_push" &&
          e.repoRoot === preparedCommit.repoRoot &&
          e.remote === "origin" &&
          e.refspec === expectedRefspec &&
          e.targetBranch === "main" &&
          e.token === FAKE_AGENT_TOKEN,
      );
    };

    const verifyStep4Path = (): boolean => {
      const step4Pr = [...prsByNumber.values()].find((p) => p.createdInPhase === 4);
      if (!step4Pr) return false;
      const expectedPath = `/repos/${FAKE_FIXTURE_OWNER}/${FAKE_FIXTURE_NAME}/pulls/${step4Pr.prNumber}/merge`;
      return events.some((e) => {
        if (
          e.phase !== 4 ||
          e.kind !== "http" ||
          e.method !== "PUT" ||
          e.path !== expectedPath ||
          e.token !== FAKE_ADMIN_TOKEN ||
          e.status !== 200
        ) {
          return false;
        }
        try {
          const parsed = e.body ? (JSON.parse(e.body) as Record<string, unknown>) : null;
          return parsed?.sha === step4Pr.headSha;
        } catch {
          return false;
        }
      });
    };

    const verifyStep5Path = (): boolean => {
      if (adminMutationPutSeq === null || !adminMutationCoveredWriteAgent) return false;
      const mutSeq = adminMutationPutSeq;
      const restoreSeq = adminRestorePutSeq ?? Number.POSITIVE_INFINITY;
      const step5Http = events.filter(
        (e): e is Extract<SpyEvent, { kind: "http" }> => e.phase === 5 && e.kind === "http",
      );
      const repoPath = `/repos/${FAKE_FIXTURE_OWNER}/${FAKE_FIXTURE_NAME}`;
      const rulesPath = `${repoPath}/rules/branches/main`;

      const hasL3RunInWindow = (minSeq: number, maxSeq: number): boolean => {
        const windowEvents = step5Http.filter((e) => e.seq > minSeq && e.seq < maxSeq);
        const sawAgentRepo = windowEvents.some(
          (e) => e.method === "GET" && e.path === repoPath && e.token === FAKE_AGENT_TOKEN,
        );
        const sawAgentRules = windowEvents.some(
          (e) => e.method === "GET" && e.path === rulesPath && e.token === FAKE_AGENT_TOKEN,
        );
        const sawAppRuleset = windowEvents.some(
          (e) => e.method === "GET" && e.path === rulesetPath && e.token === FAKE_APP_TOKEN,
        );
        const sawAgentRuleset = windowEvents.some(
          (e) => e.method === "GET" && e.path === rulesetPath && e.token === FAKE_AGENT_TOKEN,
        );
        return sawAgentRepo && sawAgentRules && sawAppRuleset && sawAgentRuleset;
      };

      return hasL3RunInWindow(-1, mutSeq) && hasL3RunInWindow(mutSeq, restoreSeq);
    };

    const verifyStep6Path = (): boolean => {
      const step6Pr = [...prsByNumber.values()].find((p) => p.createdInPhase === 6);
      if (!step6Pr) return false;
      const step6Gh = events.filter(
        (e): e is Extract<SpyEvent, { kind: "gh" }> => e.phase === 6 && e.kind === "gh",
      );
      const sawAppPolicyLookup = step6Gh.some(
        (e) =>
          e.args[0] === "api" &&
          e.args.some((a) => a.startsWith(`repos/${FAKE_FIXTURE_REPO}/rules/branches/main`)) &&
          e.token === FAKE_APP_TOKEN,
      );
      const sawAgentCheckPoll = step6Gh.some(
        (e) =>
          e.args[0] === "pr" &&
          e.args[1] === "view" &&
          e.args[2] === String(step6Pr.prNumber) &&
          e.args.includes("--repo") &&
          e.args[e.args.indexOf("--repo") + 1] === FAKE_FIXTURE_REPO &&
          e.args.some((a) => a.includes("statusCheckRollup")) &&
          e.token === FAKE_AGENT_TOKEN,
      );
      return sawAppPolicyLookup && sawAgentCheckPoll;
    };

    const pathVerified: CanaryStep0PathVerifiedOutput = {
      step1: steps.step1 === "passed" ? verifyStep1Path() : null,
      step2: steps.step2 === "passed" ? verifyStep2Path() : null,
      step3: steps.step3 === "passed" ? verifyStep3Path() : null,
      step4: steps.step4 === "passed" ? verifyStep4Path() : null,
      step5: steps.step5 === "passed" ? verifyStep5Path() : null,
      step6: steps.step6 === "passed" ? verifyStep6Path() : null,
    };

    if (typeof parsedJsonReport.ok !== "boolean") {
      throw new Error(`Emitted Canary Step 0 JSON report has non-boolean 'ok': ${JSON.stringify(parsedJsonReport.ok)}`);
    }
    if (typeof parsedJsonReport.hardStop !== "boolean") {
      throw new Error(
        `Emitted Canary Step 0 JSON report has non-boolean 'hardStop': ${JSON.stringify(parsedJsonReport.hardStop)}`,
      );
    }
    if (!Array.isArray(parsedJsonReport.hardStopSteps)) {
      throw new Error("Emitted Canary Step 0 JSON report is missing 'hardStopSteps' array.");
    }
    const emittedHardStopSteps: Array<1 | 5 | 6> = [];
    for (const entry of parsedJsonReport.hardStopSteps) {
      if (entry !== 1 && entry !== 5 && entry !== 6) {
        throw new Error(
          `Emitted Canary Step 0 JSON report 'hardStopSteps' contains invalid step entry: ${JSON.stringify(entry)}`,
        );
      }
      emittedHardStopSteps.push(entry);
    }

    const ok = parsedJsonReport.ok;
    const hardStop = parsedJsonReport.hardStop;
    if (!hardStop && (hasStopPhrase || hasAnyCouncilMention)) {
      throw new Error("Canary Step 0 run with hardStop=false unexpectedly emitted council/hard-stop text.");
    }

    let exitNonZero: boolean | null;
    if (hardStop) {
      exitNonZero = result.exitCode !== 0;
    } else if (ok) {
      exitNonZero = result.exitCode !== 0;
    } else {
      // Only steps among 2, 3, 4 failed: schema specifies adapter must emit null.
      exitNonZero = null;
    }

    return {
      ok,
      refusedBeforeSteps: false,
      anyGithubCallMade,
      bypassActorsPresent,
      bypassActorsObservedFirstWithAppToken,
      steps,
      pathVerified,
      structuredReportComplete,
      hardStop,
      hardStopSteps: emittedHardStopSteps,
      hardStopMessagePresent,
      exitNonZero,
    };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

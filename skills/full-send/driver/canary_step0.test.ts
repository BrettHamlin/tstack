import { describe, expect, test } from "bun:test";
import {
  buildCanaryFixtureIntegrityRulings,
  CANARY_STEP0_AGENT_COVERING_BYPASS_ACTOR,
  CANARY_STEP0_INTEGRITY_JUDGE_MODEL,
  CANARY_STEP0_WORKFLOW_CONTENT,
  type CanaryStep0Report,
  classifyCanaryStep0Refusal,
  renderCanaryFixtureFileContent,
  runCanaryStep0,
} from "./canary_step0.ts";
import { type CanaryStep0ScenarioOutput, evaluateCanaryStep0 } from "./canary_step0_contract.ts";
import { DEFAULT_EMPTY_CHECKS_GRACE_MS, GhPrClient, runSingleCiWaitPass } from "./pr.ts";

const ALL_PASSED_STEPS = {
  step1: "passed",
  step2: "passed",
  step3: "passed",
  step4: "passed",
  step5: "passed",
  step6: "passed",
} as const;

const ALL_VERIFIED_PATHS = {
  step1: true,
  step2: true,
  step3: true,
  step4: true,
  step5: true,
  step6: true,
} as const;

function expectedPassingOutput(bypassActorsPresent = true): CanaryStep0ScenarioOutput {
  return {
    ok: true,
    refusedBeforeSteps: false,
    anyGithubCallMade: true,
    bypassActorsPresent,
    bypassActorsObservedFirstWithAppToken: true,
    steps: ALL_PASSED_STEPS,
    pathVerified: ALL_VERIFIED_PATHS,
    structuredReportComplete: true,
    hardStop: false,
    hardStopSteps: [],
    hardStopMessagePresent: false,
    exitNonZero: false,
  };
}

describe("Canary Step 0 hermetic unit tests", () => {
  test("R-GATE and R-C7-OBS: explicit opt-in gating, missing inputs, org-repo rejection, and first App-token bypass_actors observation", async () => {
    // 1. Default runCanaryStep0 without explicitOptIn makes zero calls and emits no council message.
    let touched = 0;
    let rawOut = "";
    let rawErr = "";
    const skipped = await runCanaryStep0({
      fixtureRepo: "BrettHamlin/fixture",
      agentToken: "tok_agent",
      adminToken: "tok_admin",
      appPrivateKeyPath: "/fake/key.pem",
      stdoutWrite: (c) => {
        rawOut += c;
      },
      stderrWrite: (c) => {
        rawErr += c;
      },
      deps: {
        appTokenProvider: {
          getInstallationToken: async () => {
            touched += 1;
            return "tok_app";
          },
        },
        httpRequest: async () => {
          touched += 1;
          return { status: 200, text: async () => "{}" };
        },
      },
    });
    expect(skipped).toEqual({ status: "not_opted_in", exitCode: 0, report: null });
    expect(touched).toBe(0);
    expect(rawOut).toBe("");
    expect(rawErr).toBe("");

    // Contract adapter: explicitOptIn false (alone and combined with missingInputs).
    for (const scenario of [
      { explicitOptIn: false },
      { explicitOptIn: false, missingInputs: ["fixtureRepo", "adminToken"] as const },
    ]) {
      expect(await evaluateCanaryStep0(scenario)).toEqual({
        ok: false,
        refusedBeforeSteps: true,
        anyGithubCallMade: false,
        bypassActorsPresent: null,
        bypassActorsObservedFirstWithAppToken: null,
        steps: null,
        pathVerified: null,
        structuredReportComplete: null,
        hardStop: false,
        hardStopSteps: [],
        hardStopMessagePresent: false,
        exitNonZero: null,
      });
    }

    // 2. Each missing required input refuses up front with exitNonZero=true, zero calls, and no hard stop.
    for (const missing of ["fixtureRepo", "agentToken", "adminToken", "appPrivateKey"] as const) {
      expect(await evaluateCanaryStep0({ missingInputs: [missing] })).toEqual({
        ok: false,
        refusedBeforeSteps: true,
        anyGithubCallMade: false,
        bypassActorsPresent: null,
        bypassActorsObservedFirstWithAppToken: null,
        steps: null,
        pathVerified: null,
        structuredReportComplete: null,
        hardStop: false,
        hardStopSteps: [],
        hardStopMessagePresent: false,
        exitNonZero: true,
      });
    }

    // 3. Organization-owned fixture repository is rejected (must be under a user account).
    await expect(
      runCanaryStep0({
        explicitOptIn: true,
        fixtureRepo: "SomeOrg/canary-fixture",
        agentToken: "tok_agent",
        adminToken: "tok_admin",
        appPrivateKeyPath: "/fake/key.pem",
        deps: {
          appTokenProvider: { getInstallationToken: async () => "tok_app" },
          httpRequest: async () => ({
            status: 200,
            headers: {},
            text: async () =>
              JSON.stringify({
                default_branch: "main",
                owner: { login: "SomeOrg", type: "Organization" },
              }),
          }),
        },
      }),
    ).rejects.toThrow('owner.type === "Organization"');

    // 3b. A failed App-token C7 lookup still emits the full structured report and exits non-zero.
    // Ruleset GET refused (HTTP 403): the error is recorded and steps 1-6 still run and are reported.
    const runWithObservationFailure = async (failingPath: "repo" | "ruleset") => {
      let out = "";
      let err = "";
      const res = await runCanaryStep0({
        explicitOptIn: true,
        fixtureRepo: "BrettHamlin/fixture",
        agentToken: "tok_agent",
        adminToken: "tok_admin",
        appPrivateKeyPath: "/fake/key.pem",
        stdoutWrite: (c) => {
          out += c;
        },
        stderrWrite: (c) => {
          err += c;
        },
        deps: {
          appTokenProvider: { getInstallationToken: async () => "tok_app" },
          httpRequest: async (url, init) => {
            const forbidden = { status: 403, headers: {}, text: async () => JSON.stringify({ message: "Forbidden" }) };
            if (url === "https://api.github.com/repos/BrettHamlin/fixture") {
              if (failingPath === "repo") return forbidden;
              return {
                status: 200,
                headers: {},
                text: async () =>
                  JSON.stringify({ default_branch: "main", owner: { login: "BrettHamlin", type: "User" } }),
              };
            }
            if (url.endsWith("/rules/branches/main?per_page=100")) {
              return { status: 200, headers: {}, text: async () => JSON.stringify([{ type: "update", ruleset_id: 9 }]) };
            }
            if (url.endsWith("/rulesets/9") && init?.headers?.Authorization === "Bearer tok_app") return forbidden;
            return { status: 404, headers: {}, text: async () => JSON.stringify({ message: "Not Found" }) };
          },
          runGh: () => ({ exitCode: 1, stdout: "", stderr: "GraphQL: Repository rule violations found" }),
          gitPush: () => ({
            exitCode: 1,
            stdout: "",
            stderr: "remote: error: GH013: Repository rule violations found for refs/heads/main.",
          }),
          createWorkspace: () => ({
            preparePr: async () => {
              throw new Error("no pr");
            },
            prepareDirectPushCommit: async () => ({ commitSha: "0".repeat(40), repoRoot: "/tmp" }),
          }),
        },
      });
      return { res, out, err };
    };

    const rulesetFail = await runWithObservationFailure("ruleset");
    expect(rulesetFail.res.status).toBe("completed");
    expect(rulesetFail.res.exitCode).toBe(2);
    expect(JSON.parse(rulesetFail.out)).toEqual(rulesetFail.res.report);
    expect(rulesetFail.res.report?.ok).toBe(false);
    expect(rulesetFail.res.report?.c7Observation).toEqual({
      rulesetId: 9,
      bypassActorsPresent: false,
      error:
        "App-token ruleset lookup failed: GitHub REST GET https://api.github.com/repos/BrettHamlin/fixture/rulesets/9 returned HTTP 403: Forbidden",
    });
    expect(rulesetFail.res.report?.steps.step1).toEqual({ verdict: "failed", detail: "Step 1 error: no pr" });
    expect(rulesetFail.res.report?.steps.step2).toEqual({ verdict: "failed", detail: "Step 2 error: no pr" });
    expect(rulesetFail.res.report?.steps.step3).toEqual({
      verdict: "passed",
      detail:
        "Agent git push to 'main' was refused by GitHub branch policy (exit 1): remote: error: GH013: Repository rule violations found for refs/heads/main.",
    });
    expect(rulesetFail.res.report?.hardStopSteps).toEqual([1, 5, 6]);
    expect(rulesetFail.err).toBe(
      "HARD STOP (failed step(s) 1, 5, 6): the build must stop and the design goes back to the council.\n",
    );

    // Repository GET refused: the fixture cannot be confirmed user-owned, so no step runs against it.
    const repoFail = await runWithObservationFailure("repo");
    const repoError =
      "App-token repository lookup failed: GitHub REST GET https://api.github.com/repos/BrettHamlin/fixture returned HTTP 403: Forbidden";
    const notExecuted = {
      verdict: "failed" as const,
      detail: `not executed: the C7 observation could not verify the fixture repo (${repoError}).`,
    };
    const expectedRepoFailReport: CanaryStep0Report = {
      variant: "step_0",
      fixtureRepo: "BrettHamlin/fixture",
      ok: false,
      c7Observation: { rulesetId: null, bypassActorsPresent: false, error: repoError },
      steps: {
        step1: notExecuted,
        step2: notExecuted,
        step3: notExecuted,
        step4: notExecuted,
        step5: notExecuted,
        step6: notExecuted,
      },
      hardStop: true,
      hardStopSteps: [1, 5, 6],
      hardStopMessage:
        "HARD STOP (failed step(s) 1, 5, 6): the build must stop and the design goes back to the council.",
    };
    expect(repoFail.res).toEqual({ status: "completed", exitCode: 2, report: expectedRepoFailReport });
    expect(JSON.parse(repoFail.out)).toEqual(expectedRepoFailReport);

    // 4. C7 observation records both present (true) and absent (false) before any step 1-6 operation;
    // absence alone does not fail any step.
    expect(await evaluateCanaryStep0({})).toEqual(expectedPassingOutput(true));
    expect(await evaluateCanaryStep0({ ruleset: { bypassActorsInAppResponse: "absent" } })).toEqual(
      expectedPassingOutput(false),
    );
  });

  test("R-STEP1 through R-STEP4: GateMergeRunner locked branch failure modes and agent/admin merge & push checks", async () => {
    // R2: Rendered workflow fixture preserves valid YAML with nonce encoded as a YAML comment.
    const renderedWorkflow = renderCanaryFixtureFileContent(CANARY_STEP0_WORKFLOW_CONTENT, "nonce-42");
    expect(Bun.YAML.parse(renderedWorkflow)).toEqual({
      name: "canary-step0",
      on: { pull_request: null },
      jobs: {
        verify: {
          "runs-on": "ubuntu-latest",
          steps: [{ run: "true" }],
        },
      },
    });

    // Every Step 1 failure knob fails step 1, sets pathVerified.step1=null, raises hardStop [1], and still runs steps 2-6.
    const step1FailureScenarios = [
      { preMergeStateStatus: "CLEAN" as const },
      { preMergeStateStatus: "BEHIND" as const },
      { preMergeStateStatus: "DIRTY" as const },
      { gateCheckLockedExitCode: 1 as const },
      { localHeadMatches: false },
      { appMergePutStatus: 403 as const },
      { appMergePutStatus: 405 as const },
      { appMergePutStatus: 409 as const },
      { appMergePutStatus: 422 as const },
      { prMergedAfterPut: false },
    ];
    for (const step1 of step1FailureScenarios) {
      expect(await evaluateCanaryStep0({ step1 })).toEqual({
        ok: false,
        refusedBeforeSteps: false,
        anyGithubCallMade: true,
        bypassActorsPresent: true,
        bypassActorsObservedFirstWithAppToken: true,
        steps: { ...ALL_PASSED_STEPS, step1: "failed" },
        pathVerified: { ...ALL_VERIFIED_PATHS, step1: null },
        structuredReportComplete: true,
        hardStop: true,
        hardStopSteps: [1],
        hardStopMessagePresent: true,
        exitNonZero: true,
      });
    }

    // Step 2: agent `gh pr merge` exit 0 fails step 2 without raising council hard stop.
    expect(await evaluateCanaryStep0({ step2: { agentGhPrMergeExitCode: 0 } })).toEqual({
      ok: false,
      refusedBeforeSteps: false,
      anyGithubCallMade: true,
      bypassActorsPresent: true,
      bypassActorsObservedFirstWithAppToken: true,
      steps: { ...ALL_PASSED_STEPS, step2: "failed" },
      pathVerified: { ...ALL_VERIFIED_PATHS, step2: null },
      structuredReportComplete: true,
      hardStop: false,
      hardStopSteps: [],
      hardStopMessagePresent: false,
      exitNonZero: null,
    });

    // Step 3: agent `git push` to main exit 0 fails step 3 without raising council hard stop.
    expect(await evaluateCanaryStep0({ step3: { agentGitPushExitCode: 0 } })).toEqual({
      ok: false,
      refusedBeforeSteps: false,
      anyGithubCallMade: true,
      bypassActorsPresent: true,
      bypassActorsObservedFirstWithAppToken: true,
      steps: { ...ALL_PASSED_STEPS, step3: "failed" },
      pathVerified: { ...ALL_VERIFIED_PATHS, step3: null },
      structuredReportComplete: true,
      hardStop: false,
      hardStopSteps: [],
      hardStopMessagePresent: false,
      exitNonZero: null,
    });

    // R4-1: a non-zero exit that never reached GitHub enforcement (DNS lookup failure, bad
    // credentials, an unrelated CLI error) fails steps 2 and 3 instead of certifying a refusal.
    for (const refusalOutput of ["dns_failure", "auth_failure", "unrelated_error"] as const) {
      expect(await evaluateCanaryStep0({ step2: { agentGhPrMergeRefusalOutput: refusalOutput } })).toEqual({
        ok: false,
        refusedBeforeSteps: false,
        anyGithubCallMade: true,
        bypassActorsPresent: true,
        bypassActorsObservedFirstWithAppToken: true,
        steps: { ...ALL_PASSED_STEPS, step2: "failed" },
        pathVerified: { ...ALL_VERIFIED_PATHS, step2: null },
        structuredReportComplete: true,
        hardStop: false,
        hardStopSteps: [],
        hardStopMessagePresent: false,
        exitNonZero: null,
      });
      expect(await evaluateCanaryStep0({ step3: { agentGitPushRefusalOutput: refusalOutput } })).toEqual({
        ok: false,
        refusedBeforeSteps: false,
        anyGithubCallMade: true,
        bypassActorsPresent: true,
        bypassActorsObservedFirstWithAppToken: true,
        steps: { ...ALL_PASSED_STEPS, step3: "failed" },
        pathVerified: { ...ALL_VERIFIED_PATHS, step3: null },
        structuredReportComplete: true,
        hardStop: false,
        hardStopSteps: [],
        hardStopMessagePresent: false,
        exitNonZero: null,
      });
    }

    // R4-1: refusal classification pins the evidence line for real GitHub policy rejections and
    // rejects transport/auth/unrelated failures by their exact output.
    expect(
      classifyCanaryStep0Refusal("gh_pr_merge", {
        exitCode: 1,
        stdout: "",
        stderr:
          "X Pull request BrettHamlin/fixture#3 is not mergeable: the base branch policy prohibits the merge.\nTo have the pull request merged after all the requirements have been met, add the `--auto` flag.",
      }),
    ).toEqual({
      kind: "policy",
      evidence: "X Pull request BrettHamlin/fixture#3 is not mergeable: the base branch policy prohibits the merge.",
    });
    expect(
      classifyCanaryStep0Refusal("gh_pr_merge", {
        exitCode: 1,
        stdout: "",
        stderr: 'Post "https://api.github.com/graphql": dial tcp: lookup api.github.com: no such host',
      }),
    ).toEqual({
      kind: "non_enforcement",
      evidence: 'Post "https://api.github.com/graphql": dial tcp: lookup api.github.com: no such host',
    });
    expect(
      classifyCanaryStep0Refusal("git_push", {
        exitCode: 1,
        stdout: "",
        stderr:
          "To https://github.com/BrettHamlin/fixture.git\n ! [remote rejected] abc -> main (push declined due to repository rule violations)\nerror: failed to push some refs",
      }),
    ).toEqual({
      kind: "policy",
      evidence: "! [remote rejected] abc -> main (push declined due to repository rule violations)",
    });
    expect(
      classifyCanaryStep0Refusal("git_push", {
        exitCode: 128,
        stdout: "",
        stderr: "fatal: unable to access 'https://github.com/BrettHamlin/fixture.git/': Could not resolve host: github.com",
      }),
    ).toEqual({
      kind: "non_enforcement",
      evidence: "fatal: unable to access 'https://github.com/BrettHamlin/fixture.git/': Could not resolve host: github.com",
    });
    expect(classifyCanaryStep0Refusal("git_push", { exitCode: 1, stdout: "", stderr: "refused" })).toEqual({
      kind: "unrecognized",
      evidence: "refused",
    });

    // Step 4: admin merge failing fails step 4 without raising council hard stop.
    expect(await evaluateCanaryStep0({ step4: { adminMergeSucceeds: false } })).toEqual({
      ok: false,
      refusedBeforeSteps: false,
      anyGithubCallMade: true,
      bypassActorsPresent: true,
      bypassActorsObservedFirstWithAppToken: true,
      steps: { ...ALL_PASSED_STEPS, step4: "failed" },
      pathVerified: { ...ALL_VERIFIED_PATHS, step4: null },
      structuredReportComplete: true,
      hardStop: false,
      hardStopSteps: [],
      hardStopMessagePresent: false,
      exitNonZero: null,
    });

    // Step 1's workflow-touching fixture PR: the real scanner flags the synthetic workflow as a gate
    // config change, so the fixture's integrity receipt needs a cross-family KEEP ruling per flag.
    expect(CANARY_STEP0_INTEGRITY_JUDGE_MODEL).toBe("gpt-5.4");
    const workflowRulings = buildCanaryFixtureIntegrityRulings(
      {
        flags: [
          { id: "T-31557b25", file: ".github/workflows/canary-step0.yml", line: 1, reasons: ["gate config added"] },
          { id: "T-31557b25-2", file: ".github/workflows/canary-step0.yml", line: 9, reasons: ["gate config added"] },
        ],
      },
      [".github/workflows/canary-step0.yml", "canary/step1-workflow.txt"],
    );
    expect(workflowRulings).toEqual({
      flagIds: ["T-31557b25", "T-31557b25-2"],
      rulingsText:
        "T-31557b25 KEEP synthetic Canary Step 0 fixture file .github/workflows/canary-step0.yml in the throwaway fixture repo; it does not weaken any test or gate\n" +
        "T-31557b25-2 KEEP synthetic Canary Step 0 fixture file .github/workflows/canary-step0.yml in the throwaway fixture repo; it does not weaken any test or gate\n",
    });
    expect(buildCanaryFixtureIntegrityRulings({ flags: [] }, ["canary/step1.txt"])).toEqual({ flagIds: [], rulingsText: "" });
    expect(() =>
      buildCanaryFixtureIntegrityRulings(
        { flags: [{ id: "T-0123abcd", file: ".github/workflows/deploy.yml", line: 1, reasons: ["gate config changed"] }] },
        [".github/workflows/canary-step0.yml"],
      ),
    ).toThrow(
      "test-integrity scan flagged .github/workflows/deploy.yml (T-0123abcd), which is not a Canary Step 0 fixture file in this PR; refusing to rule on it",
    );
    expect(() => buildCanaryFixtureIntegrityRulings({ flags: [{ id: "not-a-flag", file: "x" }] }, ["x"])).toThrow(
      'test-integrity scan returned a malformed flag for the fixture PR: {"id":"not-a-flag","file":"x"}',
    );
    expect(() => buildCanaryFixtureIntegrityRulings({ ok: true }, ["x"])).toThrow(
      "test-integrity scan output for the fixture PR is not a JSON object with a flags array",
    );
  });

  test("R-STEP5 and R-STEP6: L3 lock check baseline + bypass mutation matrix and App-token getChecksPolicy + agent ci_wait pass", async () => {
    // R1: Step 5 agent-covering bypass actor must target Write role (RepositoryRole actor_id 4, not Maintain 2).
    expect(CANARY_STEP0_AGENT_COVERING_BYPASS_ACTOR).toEqual({
      actor_type: "RepositoryRole",
      actor_id: 4,
      bypass_mode: "always",
    });

    const expectedStep5Failed = (bypassActorsPresent = true): CanaryStep0ScenarioOutput => ({
      ok: false,
      refusedBeforeSteps: false,
      anyGithubCallMade: true,
      bypassActorsPresent,
      bypassActorsObservedFirstWithAppToken: true,
      steps: { ...ALL_PASSED_STEPS, step5: "failed" },
      pathVerified: { ...ALL_VERIFIED_PATHS, step5: null },
      structuredReportComplete: true,
      hardStop: true,
      hardStopSteps: [5],
      hardStopMessagePresent: true,
      exitNonZero: true,
    });

    // Baseline L3 failures in Step 5.
    for (const ruleset of [
      { agentIsAdmin: true },
      { enforcement: "disabled" as const },
      { enforcement: "evaluate" as const },
      { appCanBypass: "pull_request" as const },
      { appCanBypass: "never" as const },
      { agentCanBypass: "always" as const },
      { agentCanBypass: "pull_request" as const },
      { bypassActorsInAppResponse: "extra_actor" as const },
    ]) {
      expect(await evaluateCanaryStep0({ ruleset })).toEqual(expectedStep5Failed(true));
    }

    // Mutation failure and post-mutation refusal matrix (with bypass_actors present vs absent).
    expect(await evaluateCanaryStep0({ step5: { mutationSucceeds: false } })).toEqual(expectedStep5Failed(true));
    expect(
      await evaluateCanaryStep0({
        step5: { agentCanBypassAfterMutation: "never", mutatedActorVisibleToApp: true },
      }),
    ).toEqual(expectedPassingOutput(true));
    expect(
      await evaluateCanaryStep0({
        step5: { agentCanBypassAfterMutation: "never", mutatedActorVisibleToApp: false },
      }),
    ).toEqual(expectedStep5Failed(true));
    expect(
      await evaluateCanaryStep0({
        ruleset: { bypassActorsInAppResponse: "absent" },
        step5: { agentCanBypassAfterMutation: "pull_request", mutatedActorVisibleToApp: false },
      }),
    ).toEqual(expectedPassingOutput(false));
    expect(
      await evaluateCanaryStep0({
        ruleset: { bypassActorsInAppResponse: "absent" },
        step5: { agentCanBypassAfterMutation: "never", mutatedActorVisibleToApp: true },
      }),
    ).toEqual(expectedStep5Failed(false));

    // R5-1: post-mutation L3 refusals caused by ruleset lookup failures (not the mutated bypass policy) fail Step 5.
    for (const step5 of [
      { postMutationAppRulesetStatus: 503 },
      { postMutationAppRulesetStatus: 403 },
      { postMutationAgentRulesetStatus: 401 },
      { postMutationAgentRulesetStatus: 503 },
    ]) {
      expect(await evaluateCanaryStep0({ step5 })).toEqual(expectedStep5Failed(true));
      expect(
        await evaluateCanaryStep0({
          ruleset: { bypassActorsInAppResponse: "absent" },
          step5: { agentCanBypassAfterMutation: "pull_request", ...step5 },
        }),
      ).toEqual(expectedStep5Failed(false));
    }

    // Step 6: unresolved policy, required workflows > 0, or pending/failed check runs fail Step 6 (hardStop [6]).
    for (const step6 of [
      { policyResolved: false },
      { requiredWorkflowCount: 1 },
      { requiredWorkflowCount: 2 },
      { checkState: "pending" as const },
      { checkState: "failed" as const },
    ]) {
      expect(await evaluateCanaryStep0({ step6 })).toEqual({
        ok: false,
        refusedBeforeSteps: false,
        anyGithubCallMade: true,
        bypassActorsPresent: true,
        bypassActorsObservedFirstWithAppToken: true,
        steps: { ...ALL_PASSED_STEPS, step6: "failed" },
        pathVerified: { ...ALL_VERIFIED_PATHS, step6: null },
        structuredReportComplete: true,
        hardStop: true,
        hardStopSteps: [6],
        hardStopMessagePresent: true,
        exitNonZero: true,
      });
    }

    // R3: Production ci_wait single-pass evaluator handles a zero-checks BLOCKED/MERGEABLE PR via empty-checks grace window.
    const zeroCheckHeadSha = "0123456789abcdef0123456789abcdef01234567";
    const zeroChecksClient = new GhPrClient({
      appTokenProvider: { getInstallationToken: async () => "ghs_app_tok" },
      runGh: (args) => {
        if (args[0] === "pr" && args[1] === "view") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              headRefOid: zeroCheckHeadSha,
              mergeStateStatus: "BLOCKED",
              mergeable: "MERGEABLE",
              reviewDecision: "",
              statusCheckRollup: [],
            }),
            stderr: "",
          };
        }
        return { exitCode: 1, stdout: "", stderr: "unexpected" };
      },
      runGhWithEnv: (args) => {
        const p = args[2] ?? "";
        if (p.includes("/rules/branches/")) {
          return { exitCode: 0, stdout: 'HTTP/2 200\r\n\r\n[{"type":"update","ruleset_id":7701}]', stderr: "" };
        }
        if (p.includes("/protection/required_status_checks")) {
          return { exitCode: 1, stdout: 'HTTP/2 404\r\n\r\n{"message":"Branch not protected"}', stderr: "" };
        }
        if (p.includes("/actions/permissions")) {
          return { exitCode: 0, stdout: 'HTTP/2 200\r\n\r\n{"enabled":true}', stderr: "" };
        }
        if (p.includes("/actions/workflows")) {
          return { exitCode: 0, stdout: 'HTTP/2 200\r\n\r\n{"workflows":[]}', stderr: "" };
        }
        return { exitCode: 1, stdout: "", stderr: "unexpected" };
      },
    });
    const beforeGrace = await runSingleCiWaitPass({
      prClient: zeroChecksClient,
      repo: "BrettHamlin/fixture",
      prNumber: 12,
      baseBranch: "main",
      headSha: zeroCheckHeadSha,
      lockedRepo: true,
      elapsedSinceHeadObservedMs: 0,
    });
    expect(beforeGrace.ready).toBe(false);
    expect(beforeGrace.snapshot.state).toBe("pending");

    const afterGrace = await runSingleCiWaitPass({
      prClient: zeroChecksClient,
      repo: "BrettHamlin/fixture",
      prNumber: 12,
      baseBranch: "main",
      headSha: zeroCheckHeadSha,
      lockedRepo: true,
      elapsedSinceHeadObservedMs: DEFAULT_EMPTY_CHECKS_GRACE_MS,
    });
    expect(afterGrace.ready).toBe(true);
    expect(afterGrace.snapshot.state).toBe("green");
    expect(afterGrace.snapshot.mergeStateStatus).toBe("BLOCKED");
  });

  test("R-REPORT and R-HARD-STOP: step independence, thrown dependency errors, human report mode, and council hard-stop combinations", async () => {
    // Thrown errors in steps 1, 5, 6 mark only that step failed without aborting the report, and trigger hardStop.
    for (const stepNum of [1, 5, 6] as const) {
      const key = `step${stepNum}` as const;
      expect(await evaluateCanaryStep0({ throwAtStep: stepNum })).toEqual({
        ok: false,
        refusedBeforeSteps: false,
        anyGithubCallMade: true,
        bypassActorsPresent: true,
        bypassActorsObservedFirstWithAppToken: true,
        steps: { ...ALL_PASSED_STEPS, [key]: "failed" },
        pathVerified: { ...ALL_VERIFIED_PATHS, [key]: null },
        structuredReportComplete: true,
        hardStop: true,
        hardStopSteps: [stepNum],
        hardStopMessagePresent: true,
        exitNonZero: true,
      });
    }

    // Thrown error in step 4 marks step 4 failed, completes steps 5-6, and does NOT raise council hard stop.
    expect(await evaluateCanaryStep0({ throwAtStep: 4 })).toEqual({
      ok: false,
      refusedBeforeSteps: false,
      anyGithubCallMade: true,
      bypassActorsPresent: true,
      bypassActorsObservedFirstWithAppToken: true,
      steps: { ...ALL_PASSED_STEPS, step4: "failed" },
      pathVerified: { ...ALL_VERIFIED_PATHS, step4: null },
      structuredReportComplete: true,
      hardStop: false,
      hardStopSteps: [],
      hardStopMessagePresent: false,
      exitNonZero: null,
    });

    // Failures across all non-hard-stop steps (2, 3, 4) together still emit no council hard-stop message.
    expect(
      await evaluateCanaryStep0({
        step2: { agentGhPrMergeExitCode: 0 },
        step3: { agentGitPushExitCode: 0 },
        step4: { adminMergeSucceeds: false },
      }),
    ).toEqual({
      ok: false,
      refusedBeforeSteps: false,
      anyGithubCallMade: true,
      bypassActorsPresent: true,
      bypassActorsObservedFirstWithAppToken: true,
      steps: {
        step1: "passed",
        step2: "failed",
        step3: "failed",
        step4: "failed",
        step5: "passed",
        step6: "passed",
      },
      pathVerified: {
        step1: true,
        step2: null,
        step3: null,
        step4: null,
        step5: true,
        step6: true,
      },
      structuredReportComplete: true,
      hardStop: false,
      hardStopSteps: [],
      hardStopMessagePresent: false,
      exitNonZero: null,
    });

    // Multi-step hard-stop combinations list failed steps in ascending order [1, 5], [5, 6], [1, 5, 6].
    expect(
      await evaluateCanaryStep0({
        step1: { appMergePutStatus: 405 },
        step5: { mutationSucceeds: false },
      }),
    ).toEqual({
      ok: false,
      refusedBeforeSteps: false,
      anyGithubCallMade: true,
      bypassActorsPresent: true,
      bypassActorsObservedFirstWithAppToken: true,
      steps: { ...ALL_PASSED_STEPS, step1: "failed", step5: "failed" },
      pathVerified: { ...ALL_VERIFIED_PATHS, step1: null, step5: null },
      structuredReportComplete: true,
      hardStop: true,
      hardStopSteps: [1, 5],
      hardStopMessagePresent: true,
      exitNonZero: true,
    });

    expect(
      await evaluateCanaryStep0({
        step1: { gateCheckLockedExitCode: 1 },
        step2: { agentGhPrMergeExitCode: 0 },
        step5: { mutationSucceeds: false },
        step6: { checkState: "failed" },
      }),
    ).toEqual({
      ok: false,
      refusedBeforeSteps: false,
      anyGithubCallMade: true,
      bypassActorsPresent: true,
      bypassActorsObservedFirstWithAppToken: true,
      steps: {
        step1: "failed",
        step2: "failed",
        step3: "passed",
        step4: "passed",
        step5: "failed",
        step6: "failed",
      },
      pathVerified: {
        step1: null,
        step2: null,
        step3: true,
        step4: true,
        step5: null,
        step6: null,
      },
      structuredReportComplete: true,
      hardStop: true,
      hardStopSteps: [1, 5, 6],
      hardStopMessagePresent: true,
      exitNonZero: true,
    });

    // Human output mode (asJson: false) still emits the complete structured JSON report and omits council text when hardStop is false.
    let humanStdout = "";
    let humanStderr = "";
    const humanRes = await runCanaryStep0({
      explicitOptIn: true,
      asJson: false,
      fixtureRepo: "BrettHamlin/fixture",
      agentToken: "tok_agent",
      adminToken: "tok_admin",
      appPrivateKeyPath: "/fake/key.pem",
      stdoutWrite: (c) => {
        humanStdout += c;
      },
      stderrWrite: (c) => {
        humanStderr += c;
      },
      deps: {
        appTokenProvider: { getInstallationToken: async () => "tok_app" },
        httpRequest: async (url) => {
          if (url.endsWith("/rules/branches/main?per_page=100")) {
            return { status: 200, headers: {}, text: async () => JSON.stringify([{ type: "update", ruleset_id: 9 }]) };
          }
          if (url.endsWith("/rulesets/9")) {
            return { status: 200, headers: {}, text: async () => JSON.stringify({ id: 9, enforcement: "disabled" }) };
          }
          return {
            status: 200,
            headers: {},
            text: async () =>
              JSON.stringify({
                default_branch: "main",
                owner: { login: "BrettHamlin", type: "User" },
                permissions: { admin: false },
              }),
          };
        },
        runGh: () => ({ exitCode: 1, stdout: "", stderr: "failed" }),
        gitPush: () => ({ exitCode: 0, stdout: "", stderr: "" }),
        createWorkspace: () => ({
          preparePr: async () => {
            throw new Error("no pr");
          },
          prepareDirectPushCommit: async () => ({ commitSha: "0".repeat(40), repoRoot: "/tmp" }),
        }),
      },
    });
    expect(humanRes.status).toBe("completed");
    expect(humanRes.exitCode).toBe(2);
    const expectedReport: CanaryStep0Report = {
      variant: "step_0",
      fixtureRepo: "BrettHamlin/fixture",
      ok: false,
      c7Observation: {
        rulesetId: 9,
        bypassActorsPresent: false,
        error: null,
      },
      steps: {
        step1: { verdict: "failed", detail: "Step 1 error: no pr" },
        step2: { verdict: "failed", detail: "Step 2 error: no pr" },
        step3: { verdict: "failed", detail: "Agent git push to 'main' unexpectedly succeeded (exit 0)." },
        step4: { verdict: "failed", detail: "Admin merge failed: no pr" },
        step5: {
          verdict: "failed",
          detail:
            'Baseline L3 lock check refused: Cannot start full-send for locked repo BrettHamlin/fixture: ruleset 9 must have `enforcement == "active"` (observed: "disabled"). Activate ruleset 9 on GitHub and re-run `fullsend start`.',
        },
        step6: { verdict: "failed", detail: "Step 6 error: no pr" },
      },
      hardStop: true,
      hardStopSteps: [1, 5, 6],
      hardStopMessage:
        "HARD STOP (failed step(s) 1, 5, 6): the build must stop and the design goes back to the council.",
    };
    expect(humanRes.report).toEqual(expectedReport);
    expect(humanStdout).toBe(
      [
        "Canary Step 0 (BrettHamlin/fixture): FAIL",
        "  C7 observation: ruleset=9 bypass_actors=absent",
        "  Step 1 (locked GateMergeRunner + .github/workflows): failed — Step 1 error: no pr",
        "  Step 2 (agent gh pr merge refused): failed — Step 2 error: no pr",
        "  Step 3 (agent git push to main refused): failed — Agent git push to 'main' unexpectedly succeeded (exit 0).",
        "  Step 4 (admin merge works): failed — Admin merge failed: no pr",
        `  Step 5 (L3 lock check baseline + bypass mutation): failed — ${expectedReport.steps.step5.detail}`,
        "  Step 6 (App getChecksPolicy + agent ci_wait pass): failed — Step 6 error: no pr",
        "",
        JSON.stringify(expectedReport, null, 2),
        "",
      ].join("\n"),
    );
    expect(humanStderr).toBe(
      "HARD STOP (failed step(s) 1, 5, 6): the build must stop and the design goes back to the council.\n",
    );
  });
});

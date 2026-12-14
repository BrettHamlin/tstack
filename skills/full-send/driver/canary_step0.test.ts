import { describe, expect, test } from "bun:test";
import { type CanaryStep0Report, runCanaryStep0 } from "./canary_step0.ts";
import { type CanaryStep0ScenarioOutput, evaluateCanaryStep0 } from "./canary_step0_contract.ts";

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

    // 4. C7 observation records both present (true) and absent (false) before any step 1-6 operation;
    // absence alone does not fail any step.
    expect(await evaluateCanaryStep0({})).toEqual(expectedPassingOutput(true));
    expect(await evaluateCanaryStep0({ ruleset: { bypassActorsInAppResponse: "absent" } })).toEqual(
      expectedPassingOutput(false),
    );
  });

  test("R-STEP1 through R-STEP4: GateMergeRunner locked branch failure modes and agent/admin merge & push checks", async () => {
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
  });

  test("R-STEP5 and R-STEP6: L3 lock check baseline + bypass mutation matrix and App-token getChecksPolicy + agent ci_wait pass", async () => {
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

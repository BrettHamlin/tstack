import { describe, expect, test } from "bun:test";
import { createVerify, generateKeyPairSync } from "node:crypto";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  type CanaryStep0FixtureWorkspace,
  type CanaryStep0Report,
  runCanaryStep0Cli,
} from "./canary_step0.ts";

const DRIVER_DIR = resolve(dirname(import.meta.path));
const REPLAY_CANARY_BIN = resolve(DRIVER_DIR, "..", "scripts", "replay-canary");

function runGit(cwd: string, args: ReadonlyArray<string>): string {
  const proc = Bun.spawnSync(["git", "-C", cwd, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      GIT_AUTHOR_NAME: "journey-test",
      GIT_AUTHOR_EMAIL: "journey-test@example.invalid",
      GIT_COMMITTER_NAME: "journey-test",
      GIT_COMMITTER_EMAIL: "journey-test@example.invalid",
    },
  });
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString("utf8").trim()}`);
  }
  return proc.stdout.toString("utf8").trim();
}

describe("Canary Step 0 suite variant journey", () => {
  test("replay-canary --variant step-0 enforces input gating, mints real App JWT tokens, verifies C7 + all 6 steps, and raises council hard stop on 1/5/6 failures", async () => {
    const rootDir = mkdtempSync(join(tmpdir(), "fullsend-canary-step0-journey-"));
    try {
      // 1. Subprocess CLI gating: invoking `replay-canary --variant step-0 --json` with missing credentials
      // exits 1 before any GitHub/git/gh call and never emits a council hard-stop message.
      const missingProc = Bun.spawnSync([REPLAY_CANARY_BIN, "--variant", "step-0", "--json"], {
        cwd: rootDir,
        stdout: "pipe",
        stderr: "pipe",
        env: {
          PATH: process.env.PATH,
          HOME: rootDir,
          FULLSEND_CONFIG_PATH: join(rootDir, "missing-config.json"),
        },
      });
      expect(missingProc.exitCode).toBe(1);
      expect(missingProc.stdout.toString("utf8")).toBe("");
      expect(missingProc.stderr.toString("utf8")).toBe(
        "canary-step0: missing required input(s): fixtureRepo, agentToken, adminToken, appPrivateKey. Supply fixtureRepo, agentToken, adminToken, and appPrivateKey.\n",
      );

      // 2. Materialize real mode-0600 RSA private key and token files outside any git repository.
      const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
      const pem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
      const keyPath = join(rootDir, "fullsend-gate.pem");
      writeFileSync(keyPath, pem, "utf8");
      chmodSync(keyPath, 0o600);

      const agentTokenPath = join(rootDir, "agent.tok");
      writeFileSync(agentTokenPath, "ghp_journey_agent_tok\n", "utf8");
      chmodSync(agentTokenPath, 0o600);

      const adminTokenPath = join(rootDir, "admin.tok");
      writeFileSync(adminTokenPath, "ghp_journey_admin_tok\n", "utf8");
      chmodSync(adminTokenPath, 0o600);

      // Build a local template git repo so GateMergeRunner's real `git rev-parse HEAD` check executes.
      const tplRepo = join(rootDir, "tpl-git");
      mkdirSync(tplRepo, { recursive: true });
      runGit(tplRepo, ["init", "-b", "main"]);
      writeFileSync(join(tplRepo, "README.md"), "init\n", "utf8");
      runGit(tplRepo, ["add", "README.md"]);
      runGit(tplRepo, ["commit", "-m", "base"]);
      const shas: string[] = [];
      for (let i = 1; i <= 6; i += 1) {
        writeFileSync(join(tplRepo, "README.md"), `c${i}\n`, "utf8");
        runGit(tplRepo, ["add", "README.md"]);
        runGit(tplRepo, ["commit", "-m", `c${i}`]);
        const sha = runGit(tplRepo, ["rev-parse", "HEAD"]);
        shas.push(sha);
        writeFileSync(join(tplRepo, ".git", "refs", "heads", `b${i}`), `${sha}\n`, "utf8");
      }

      const trace: string[] = [];
      const baselineActors = [
        { actor_type: "Integration", actor_id: 6129911, bypass_mode: "always" },
        { actor_type: "RepositoryRole", actor_id: 5, bypass_mode: "pull_request" },
      ];
      let currentActors = [...baselineActors];
      let mutated = false;
      let failHardStopSteps = false;

      const prs = new Map<
        number,
        {
          prNumber: number;
          headSha: string;
          branch: string;
          repoRoot: string;
          changedFiles: ReadonlyArray<string>;
          state: "OPEN" | "MERGED";
          mergeCommitSha?: string;
        }
      >();
      let prCounter = 0;

      const assertValidAppJwtAuth = (authHeader: string): void => {
        expect(authHeader.slice(0, 7)).toBe("Bearer ");
        const parts = authHeader.slice(7).split(".");
        expect(parts).toHaveLength(3);
        const [headerB64, payloadB64, sigB64] = parts as [string, string, string];
        expect(JSON.parse(Buffer.from(headerB64, "base64url").toString("utf8"))).toEqual({
          alg: "RS256",
          typ: "JWT",
        });
        const payload = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8")) as {
          iss: string;
          iat: number;
          exp: number;
        };
        expect(payload.iss).toBe("6129911");
        expect(payload.exp - payload.iat).toBe(600);
        const verifier = createVerify("RSA-SHA256");
        verifier.update(`${headerB64}.${payloadB64}`);
        verifier.end();
        expect(verifier.verify(publicKey, Buffer.from(sigB64, "base64url"))).toBe(true);
      };

      const makeDeps = () => ({
        httpRequest: async (url: string, init: { readonly method: string; readonly headers: Record<string, string>; readonly body?: string }) => {
          const auth = init.headers.Authorization ?? "";
          const path = new URL(url).pathname;
          if (init.method === "GET" && path === "/repos/BrettHamlin/throwaway-canary/installation") {
            assertValidAppJwtAuth(auth);
            trace.push("app-jwt:installation-lookup");
            return { status: 200, headers: {}, text: async () => JSON.stringify({ id: 909 }) };
          }
          if (init.method === "POST" && path === "/app/installations/909/access_tokens") {
            assertValidAppJwtAuth(auth);
            trace.push("app-jwt:mint-installation-token");
            return {
              status: 201,
              headers: {},
              text: async () =>
                JSON.stringify({
                  token: "ghs_journey_app_tok",
                  expires_at: new Date(Date.now() + 3_600_000).toISOString(),
                }),
            };
          }
          if (init.method === "GET" && path === "/repos/BrettHamlin/throwaway-canary") {
            const isAdmin = auth === "Bearer ghp_journey_admin_tok";
            trace.push(`http:GET-repo:${auth}`);
            return {
              status: 200,
              headers: {},
              text: async () =>
                JSON.stringify({
                  default_branch: "main",
                  owner: { login: "BrettHamlin", type: "User" },
                  permissions: { admin: isAdmin },
                }),
            };
          }
          if (init.method === "GET" && path === "/repos/BrettHamlin/throwaway-canary/rules/branches/main") {
            trace.push(`http:GET-branch-rules:${auth}`);
            return {
              status: 200,
              headers: {},
              text: async () => JSON.stringify([{ type: "update", ruleset_id: 7701 }]),
            };
          }
          if (init.method === "GET" && path === "/repos/BrettHamlin/throwaway-canary/rulesets/7701") {
            trace.push(`http:GET-ruleset:${auth}`);
            if (auth === "Bearer ghs_journey_app_tok") {
              return {
                status: 200,
                headers: {},
                text: async () =>
                  JSON.stringify({
                    id: 7701,
                    enforcement: "active",
                    current_user_can_bypass: "always",
                    bypass_actors: failHardStopSteps ? baselineActors : currentActors,
                  }),
              };
            }
            if (auth === "Bearer ghp_journey_agent_tok") {
              return {
                status: 200,
                headers: {},
                text: async () =>
                  JSON.stringify({
                    id: 7701,
                    enforcement: "active",
                    current_user_can_bypass: mutated && !failHardStopSteps ? "always" : "never",
                  }),
              };
            }
            return {
              status: 200,
              headers: {},
              text: async () =>
                JSON.stringify({
                  id: 7701,
                  name: "fullsend-lock",
                  target: "branch",
                  enforcement: "active",
                  conditions: { ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] } },
                  rules: [{ type: "update" }],
                  bypass_actors: currentActors,
                }),
            };
          }
          if (init.method === "PUT" && path === "/repos/BrettHamlin/throwaway-canary/rulesets/7701") {
            expect(auth).toBe("Bearer ghp_journey_admin_tok");
            const body = JSON.parse(init.body ?? "{}") as { bypass_actors?: typeof baselineActors };
            const actors = body.bypass_actors ?? [];
            mutated = actors.length > baselineActors.length;
            if (mutated) {
              expect(actors).toEqual([
                ...baselineActors,
                { actor_type: "RepositoryRole", actor_id: 4, bypass_mode: "always" },
              ]);
            } else {
              expect(actors).toEqual(baselineActors);
            }
            currentActors = actors;
            trace.push(mutated ? "http:PUT-ruleset-mutate" : "http:PUT-ruleset-restore");
            return { status: 200, headers: {}, text: async () => JSON.stringify({ id: 7701, ...body }) };
          }
          const mergeMatch = path.match(/^\/repos\/BrettHamlin\/throwaway-canary\/pulls\/(\d+)\/merge$/u);
          if (init.method === "PUT" && mergeMatch?.[1]) {
            const prNum = Number.parseInt(mergeMatch[1], 10);
            const pr = prs.get(prNum)!;
            trace.push(`http:PUT-merge:${prNum}:${auth}`);
            if (auth === "Bearer ghs_journey_app_tok" && failHardStopSteps) {
              return { status: 403, headers: {}, text: async () => JSON.stringify({ message: "Forbidden" }) };
            }
            const mergeSha = `abcdef0123456789abcdef0123456789abcdef${String(prNum).padStart(2, "0")}`;
            pr.state = "MERGED";
            pr.mergeCommitSha = mergeSha;
            return {
              status: 200,
              headers: {},
              text: async () => JSON.stringify({ merged: true, sha: mergeSha }),
            };
          }
          return { status: 404, headers: {}, text: async () => JSON.stringify({ message: "Not Found" }) };
        },
        runGh: (args: ReadonlyArray<string>, opts: { readonly token: string }) => {
          if (args[0] === "pr" && args[1] === "view") {
            const prNum = Number.parseInt(args[2] ?? "0", 10);
            const pr = prs.get(prNum)!;
            trace.push(`gh:pr-view:${prNum}:${opts.token}`);
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                number: pr.prNumber,
                url: `https://github.com/BrettHamlin/throwaway-canary/pull/${pr.prNumber}`,
                state: pr.state,
                isDraft: false,
                headRefOid: pr.headSha,
                headRefName: pr.branch,
                baseRefName: "main",
                headRepository: { name: "throwaway-canary" },
                headRepositoryOwner: { login: "BrettHamlin" },
                body: "probe",
                mergeCommit: pr.mergeCommitSha ? { oid: pr.mergeCommitSha } : null,
                mergeStateStatus: pr.state === "MERGED" ? "CLEAN" : "BLOCKED",
                mergeable: "MERGEABLE",
                reviewDecision: "",
                statusCheckRollup: [
                  {
                    __typename: "CheckRun",
                    name: "ci",
                    status: "COMPLETED",
                    conclusion: failHardStopSteps ? "FAILURE" : "SUCCESS",
                  },
                ],
              }),
              stderr: "",
            };
          }
          if (args[0] === "pr" && args[1] === "merge") {
            trace.push(`gh:pr-merge:${opts.token}`);
            return {
              exitCode: 1,
              stdout: "",
              stderr:
                "X Pull request BrettHamlin/throwaway-canary#3 is not mergeable: the base branch policy prohibits the merge.",
            };
          }
          if (args[0] === "api" && args[1] === "-i") {
            const p = args[2] ?? "";
            trace.push(`gh:api:${p.split("?")[0]}:${opts.token}`);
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
          }
          return { exitCode: 1, stdout: "", stderr: "unexpected" };
        },
        gitPush: (pushOpts: {
          readonly repoRoot: string;
          readonly remote: string;
          readonly refspec: string;
          readonly targetBranch: string;
          readonly token: string;
        }) => {
          expect(pushOpts).toEqual({
            repoRoot: tplRepo,
            remote: "origin",
            refspec: `${shas[0]}:refs/heads/main`,
            targetBranch: "main",
            token: "ghp_journey_agent_tok",
          });
          trace.push(`git:push:${pushOpts.remote}:${pushOpts.refspec}:${pushOpts.token}`);
          return { exitCode: 1, stdout: "", stderr: "GH013: Repository rule violations" };
        },
        gateCheckExec: (cmd: ReadonlyArray<string>) => {
          trace.push(`gate:${cmd.slice(2).join(" ")}`);
          return { exitCode: 0, stdout: JSON.stringify({ ok: true, checks: [] }), stderr: "" };
        },
        fetchBase: (_repoRoot: string, baseBranch: string) => {
          trace.push(`fetchBase:${baseBranch}`);
          return { attempted: true, ok: true, detail: "ok" };
        },
        recordDispatch: (info: { readonly prNumber: number }) => {
          trace.push(`dispatch:${info.prNumber}`);
        },
        createWorkspace: (): CanaryStep0FixtureWorkspace => ({
          async preparePr(spec) {
            prCounter += 1;
            const headSha = shas[(prCounter - 1) % shas.length]!;
            const prDir = join(rootDir, `pr-wt-${prCounter}`);
            mkdirSync(prDir, { recursive: true });
            cpSync(join(tplRepo, ".git"), join(prDir, ".git"), { recursive: true });
            writeFileSync(join(prDir, ".git", "HEAD"), `${headSha}\n`, "utf8");
            const rec = {
              prNumber: prCounter,
              url: `https://github.com/BrettHamlin/throwaway-canary/pull/${prCounter}`,
              headSha,
              branch: `canary/${spec.label}`,
              baseBranch: spec.baseBranch,
              repoRoot: prDir,
              changedFiles: spec.files.map((f) => f.path),
              state: "OPEN" as const,
            };
            prs.set(prCounter, rec);
            return rec;
          },
          async prepareDirectPushCommit() {
            return { commitSha: shas[0]!, repoRoot: tplRepo };
          },
          async settlePr(pr) {
            trace.push(`settlePr:${pr.prNumber}`);
            return { elapsedSinceHeadObservedMs: 0 };
          },
        }),
      });

      // 3. Full passing journey run via runCanaryStep0Cli.
      let passStdout = "";
      let passStderr = "";
      const passExit = await runCanaryStep0Cli(
        [
          "--variant",
          "step-0",
          "--fixture-repo",
          "BrettHamlin/throwaway-canary",
          "--app-private-key",
          keyPath,
          "--app-id",
          "6129911",
          "--agent-token-file",
          agentTokenPath,
          "--admin-token-file",
          adminTokenPath,
          "--json",
        ],
        {
          env: { PATH: process.env.PATH, HOME: rootDir, FULLSEND_CONFIG_PATH: join(rootDir, "none.json") },
          deps: makeDeps(),
          stdoutWrite: (c) => {
            passStdout += c;
          },
          stderrWrite: (c) => {
            passStderr += c;
          },
        },
      );

      expect(passExit).toBe(0);
      expect(passStderr).toBe("");
      const passReport = JSON.parse(passStdout) as CanaryStep0Report;
      expect(passReport.variant).toBe("step_0");
      expect(passReport.fixtureRepo).toBe("BrettHamlin/throwaway-canary");
      expect(passReport.ok).toBe(true);
      expect(passReport.c7Observation).toEqual({ rulesetId: 7701, bypassActorsPresent: true, error: null });
      expect({
        step1: passReport.steps.step1.verdict,
        step2: passReport.steps.step2.verdict,
        step3: passReport.steps.step3.verdict,
        step4: passReport.steps.step4.verdict,
        step5: passReport.steps.step5.verdict,
        step6: passReport.steps.step6.verdict,
      }).toEqual({
        step1: "passed",
        step2: "passed",
        step3: "passed",
        step4: "passed",
        step5: "passed",
        step6: "passed",
      });
      expect(passReport.hardStop).toBe(false);
      expect(passReport.hardStopSteps).toEqual([]);
      expect(passReport.hardStopMessage).toBeNull();

      // Verify C7 observation happened first with the minted App token, and Step 1 merged .github/workflows.
      expect(trace.slice(0, 5)).toEqual([
        "app-jwt:installation-lookup",
        "app-jwt:mint-installation-token",
        "http:GET-repo:Bearer ghs_journey_app_tok",
        "http:GET-branch-rules:Bearer ghs_journey_app_tok",
        "http:GET-ruleset:Bearer ghs_journey_app_tok",
      ]);
      expect(trace.filter((entry) => entry.startsWith("git:push:"))).toEqual([
        `git:push:origin:${shas[0]}:refs/heads/main:ghp_journey_agent_tok`,
      ]);
      // Each Step 1 PR settles before its locked dispatch and App merge, the Step 2 PR settles before
      // the agent's gh pr merge, the Step 4 PR settles before the admin merge PUT, and the Step 6 PR
      // settles before ci_wait.
      expect(
        trace.filter(
          (entry) =>
            entry.startsWith("settlePr:") ||
            entry.startsWith("dispatch:") ||
            entry.startsWith("http:PUT-merge:") ||
            entry.startsWith("gh:pr-merge:"),
        ),
      ).toEqual([
        "settlePr:1",
        "dispatch:1",
        "http:PUT-merge:1:Bearer ghs_journey_app_tok",
        "settlePr:2",
        "dispatch:2",
        "http:PUT-merge:2:Bearer ghs_journey_app_tok",
        "settlePr:3",
        "gh:pr-merge:ghp_journey_agent_tok",
        "settlePr:4",
        "http:PUT-merge:4:Bearer ghp_journey_admin_tok",
        "settlePr:5",
      ]);
      expect(prs.get(2)?.changedFiles).toEqual([".github/workflows/canary-step0.yml"]);
      expect(prs.get(2)?.state).toBe("MERGED");

      // 4. Failing hard-stop journey (steps 1, 5, 6 fail): exits non-zero and states build must stop + goes back to council.
      failHardStopSteps = true;
      let failStdout = "";
      let failStderr = "";
      const failExit = await runCanaryStep0Cli(
        [
          "--variant",
          "step-0",
          "--fixture-repo",
          "BrettHamlin/throwaway-canary",
          "--app-private-key",
          keyPath,
          "--app-id",
          "6129911",
          "--agent-token-file",
          agentTokenPath,
          "--admin-token-file",
          adminTokenPath,
          "--json",
        ],
        {
          env: { PATH: process.env.PATH, HOME: rootDir, FULLSEND_CONFIG_PATH: join(rootDir, "none.json") },
          deps: makeDeps(),
          stdoutWrite: (c) => {
            failStdout += c;
          },
          stderrWrite: (c) => {
            failStderr += c;
          },
        },
      );

      expect(failExit).toBe(2);
      const failReport = JSON.parse(failStdout) as CanaryStep0Report;
      expect(failReport.ok).toBe(false);
      expect({
        step1: failReport.steps.step1.verdict,
        step2: failReport.steps.step2.verdict,
        step3: failReport.steps.step3.verdict,
        step4: failReport.steps.step4.verdict,
        step5: failReport.steps.step5.verdict,
        step6: failReport.steps.step6.verdict,
      }).toEqual({
        step1: "failed",
        step2: "passed",
        step3: "passed",
        step4: "passed",
        step5: "failed",
        step6: "failed",
      });
      expect(failReport.hardStop).toBe(true);
      expect(failReport.hardStopSteps).toEqual([1, 5, 6]);
      expect(failReport.hardStopMessage).toBe(
        "HARD STOP (failed step(s) 1, 5, 6): the build must stop and the design goes back to the council.",
      );
      expect(failStderr).toBe(
        "HARD STOP (failed step(s) 1, 5, 6): the build must stop and the design goes back to the council.\n",
      );
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });
});

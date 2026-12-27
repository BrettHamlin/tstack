import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "./fullsend.ts";
import { GitHubAppAuthError, type GitHubAppTokenProvider } from "./github_app.ts";
import { createMockGitHubHttp, type L3StartLockCheckHttpMock } from "./l3_start_lock_check.ts";
import { runStartLockCheck } from "./lock_check.ts";
import type { ReplayedRunState } from "./journal.ts";
import type { McpToolCaller } from "./t3.ts";
import { startFakeGitHubServer } from "./test_helpers/fake_github.ts";

const EXPECTED_UNLOCKED_PHRASE = "this repo is locked on GitHub; add it to `lockedRepos`";

function withTempWorkDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "fullsend-l3-test-"));
  return fn(dir).finally(() => {
    rmSync(dir, { recursive: true, force: true });
  });
}

function initGitRepo(dir: string, originUrl: string): void {
  mkdirSync(dir, { recursive: true });
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    GIT_AUTHOR_NAME: "l3-unit",
    GIT_AUTHOR_EMAIL: "l3-unit@example.invalid",
    GIT_COMMITTER_NAME: "l3-unit",
    GIT_COMMITTER_EMAIL: "l3-unit@example.invalid",
  };
  for (const args of [
    ["init", "-b", "main"],
    ["remote", "add", "origin", originUrl],
  ]) {
    const proc = Bun.spawnSync(["git", "-C", dir, ...args], { env, stdout: "pipe", stderr: "pipe" });
    if (proc.exitCode !== 0) throw new Error(proc.stderr.toString("utf8"));
  }
  writeFileSync(join(dir, "README.md"), "# test\n", "utf8");
  for (const args of [
    ["add", "README.md"],
    ["commit", "-m", "init"],
  ]) {
    const proc = Bun.spawnSync(["git", "-C", dir, ...args], { env, stdout: "pipe", stderr: "pipe" });
    if (proc.exitCode !== 0) throw new Error(proc.stderr.toString("utf8"));
  }
}

function repoMock(repo: string, token: string, body: Record<string, unknown>, base = "https://api.github.com"): L3StartLockCheckHttpMock {
  return {
    url: `${base}/repos/${repo}`,
    token,
    outcome: "response",
    status: 200,
    headers: {},
    body: JSON.stringify(body),
  };
}

function rulesMock(
  repo: string,
  branch: string,
  token: string,
  rules: ReadonlyArray<Record<string, unknown>>,
  opts?: { readonly query?: string; readonly headers?: Record<string, string>; readonly base?: string },
): L3StartLockCheckHttpMock {
  const base = opts?.base ?? "https://api.github.com";
  const query = opts?.query ? `?${opts.query}` : "";
  return {
    url: `${base}/repos/${repo}/rules/branches/${branch}${query}`,
    token,
    outcome: "response",
    status: 200,
    headers: opts?.headers ?? {},
    body: JSON.stringify(rules),
  };
}

function rulesetMock(
  repo: string,
  id: number,
  token: string,
  body: Record<string, unknown>,
  base = "https://api.github.com",
): L3StartLockCheckHttpMock {
  return {
    url: `${base}/repos/${repo}/rulesets/${id}`,
    token,
    outcome: "response",
    status: 200,
    headers: {},
    body: JSON.stringify(body),
  };
}

describe("L3 lock check on fullsend start", () => {
  test("admin check, repo/token precedence, rules paging + loop guard, and unlocked repo update-rule refusal", async () => {
    await withTempWorkDir(async (dir) => {
      const repoDir = join(dir, "repo");
      initGitRepo(repoDir, "git@github.com:Owner/FromGit.git");
      const unlockedCfg = join(dir, "unlocked.json");
      writeFileSync(unlockedCfg, JSON.stringify({ lockedRepos: [] }), "utf8");

      let appProviderCalls = 0;
      const neverCalledAppProvider: GitHubAppTokenProvider = {
        async getInstallationToken(): Promise<string> {
          appProviderCalls += 1;
          throw new GitHubAppAuthError("App credentials must not be consulted for unlocked repos.");
        },
      };

      // 1. Unlocked repo passes with admin=false across multi-page rules with no update rules; App token never consulted.
      const passRes = await runStartLockCheck({
        repoRoot: repoDir,
        env: { FULLSEND_CONFIG_PATH: unlockedCfg, GH_TOKEN: "tok_gh", GITHUB_TOKEN: "tok_ignored" },
        ghAuthToken: () => "tok_from_gh",
        appTokenProvider: neverCalledAppProvider,
        httpRequest: createMockGitHubHttp([
          repoMock("Owner/FromGit", "tok_gh", { default_branch: "trunk", permissions: { admin: false, push: true } }),
          rulesMock("Owner/FromGit", "trunk", "tok_gh", [{ type: "deletion", ruleset_id: 1 }], {
            headers: { Link: '<https://api.github.com/repos/Owner/FromGit/rules/branches/trunk?page=2>; rel="next"' },
          }),
          rulesMock("Owner/FromGit", "trunk", "tok_gh", [{ type: "non_fast_forward", ruleset_id: 2 }], {
            query: "page=2",
          }),
        ]),
      });
      expect(passRes).toEqual({
        ok: true,
        repoSlug: "Owner/FromGit",
        locked: false,
        defaultBranch: "trunk",
      });
      expect(appProviderCalls).toBe(0);

      // 2. Token precedence: GITHUB_TOKEN used when GH_TOKEN absent; ghAuthToken used when both absent.
      const githubTokRes = await runStartLockCheck({
        cliRepo: "Owner/CliWins",
        repoRoot: repoDir,
        env: { FULLSEND_CONFIG_PATH: unlockedCfg, FULLSEND_REPO: "Owner/EnvLoses", GITHUB_TOKEN: "tok_github" },
        ghAuthToken: () => "tok_from_gh",
        appTokenProvider: neverCalledAppProvider,
        httpRequest: createMockGitHubHttp([
          repoMock("Owner/CliWins", "tok_github", { default_branch: "main", permissions: { admin: false } }),
          rulesMock("Owner/CliWins", "main", "tok_github", []),
        ]),
      });
      expect(githubTokRes).toEqual({ ok: true, repoSlug: "Owner/CliWins", locked: false, defaultBranch: "main" });

      const ghAuthRes = await runStartLockCheck({
        repoRoot: repoDir,
        env: { FULLSEND_CONFIG_PATH: unlockedCfg, FULLSEND_REPO: "Owner/EnvWins" },
        ghAuthToken: () => "tok_from_gh",
        appTokenProvider: neverCalledAppProvider,
        httpRequest: createMockGitHubHttp([
          repoMock("Owner/EnvWins", "tok_from_gh", { default_branch: "main", permissions: { admin: false } }),
          rulesMock("Owner/EnvWins", "main", "tok_from_gh", []),
        ]),
      });
      expect(ghAuthRes).toEqual({ ok: true, repoSlug: "Owner/EnvWins", locked: false, defaultBranch: "main" });

      // 3. permissions.admin === true and missing permissions.admin both refuse on unlocked and locked repos.
      const lockedCfg = join(dir, "locked.json");
      writeFileSync(
        lockedCfg,
        JSON.stringify({
          lockedRepos: ["Owner/Locked"],
          githubApp: { appId: "6129911", installationId: "99", privateKeyPath: "/tmp/unused.pem" },
        }),
        "utf8",
      );
      for (const [cfgPath, repoSlug, permissions, observed] of [
        [unlockedCfg, "Owner/Unlocked", { admin: true, push: true }, "true"],
        [unlockedCfg, "Owner/Unlocked", { push: true }, "missing"],
        [unlockedCfg, "Owner/Unlocked", undefined, "missing"],
        [lockedCfg, "Owner/Locked", { admin: true }, "true"],
        [lockedCfg, "Owner/Locked", {}, "missing"],
      ] as const) {
        const repoBody: Record<string, unknown> = { default_branch: "main" };
        if (permissions !== undefined) repoBody.permissions = permissions;
        const res = await runStartLockCheck({
          cliRepo: repoSlug,
          env: { FULLSEND_CONFIG_PATH: cfgPath, GH_TOKEN: "tok_agent" },
          httpRequest: createMockGitHubHttp([repoMock(repoSlug, "tok_agent", repoBody)]),
        });
        expect(res.ok).toBe(false);
        if (!res.ok) {
          expect(res.question).toBe(
            `Cannot start full-send for ${repoSlug}: the agent GitHub token must have \`permissions.admin == false\` (observed: ${observed}). Switch to the non-admin agent token and re-run \`fullsend start\`.`,
          );
          expect(res.question).not.toContain(EXPECTED_UNLOCKED_PHRASE);
        }
      }

      // 4. Unlocked repo with an update rule on page 2 refuses with the verbatim lockedRepos phrase.
      const unlockedWithRule = await runStartLockCheck({
        cliRepo: "Owner/Drifted",
        env: { FULLSEND_CONFIG_PATH: unlockedCfg, GH_TOKEN: "tok_agent" },
        appTokenProvider: neverCalledAppProvider,
        httpRequest: createMockGitHubHttp([
          repoMock("Owner/Drifted", "tok_agent", { default_branch: "main", permissions: { admin: false } }),
          rulesMock("Owner/Drifted", "main", "tok_agent", [{ type: "deletion", ruleset_id: 1 }], {
            headers: { link: '<https://api.github.com/repos/Owner/Drifted/rules/branches/main?page=2>; rel="next"' },
          }),
          rulesMock("Owner/Drifted", "main", "tok_agent", [{ type: "update", ruleset_id: 77 }], {
            query: "page=2",
          }),
        ]),
      });
      expect(unlockedWithRule.ok).toBe(false);
      if (!unlockedWithRule.ok) {
        expect(unlockedWithRule.question).toContain(EXPECTED_UNLOCKED_PHRASE);
        expect(unlockedWithRule.question).toContain("Owner/Drifted");
        expect(unlockedWithRule.question).toContain(unlockedCfg);
      }
      expect(appProviderCalls).toBe(0);

      // 5. Paging loop on rules/branches/{default} refuses closed.
      const loopRes = await runStartLockCheck({
        cliRepo: "Owner/Loop",
        env: { FULLSEND_CONFIG_PATH: unlockedCfg, GH_TOKEN: "tok_agent" },
        httpRequest: createMockGitHubHttp([
          repoMock("Owner/Loop", "tok_agent", { default_branch: "main", permissions: { admin: false } }),
          rulesMock("Owner/Loop", "main", "tok_agent", [], {
            headers: { Link: '<https://api.github.com/repos/Owner/Loop/rules/branches/main?page=2>; rel="next"' },
          }),
          rulesMock("Owner/Loop", "main", "tok_agent", [], {
            query: "page=2",
            headers: { Link: '<https://api.github.com/repos/Owner/Loop/rules/branches/main>; rel="next"' },
          }),
        ]),
      });
      expect(loopRes.ok).toBe(false);
      if (!loopRes.ok) {
        expect(loopRes.question).toBe(
          "Cannot start full-send for Owner/Loop: detected a pagination loop while reading branch rules for 'main' at 'https://api.github.com/repos/Owner/Loop/rules/branches/main?page=2'. Verify the GitHub API endpoint and re-run `fullsend start`.",
        );
        expect(loopRes.question).not.toContain(EXPECTED_UNLOCKED_PHRASE);
      }
    });
  });

  test("locked repo checks: update rules across pages, enforcement, current_user_can_bypass, bypass_actors (present/wrong/omitted), and non-numeric appId", async () => {
    await withTempWorkDir(async (dir) => {
      const cfgPath = join(dir, "locked.json");
      writeFileSync(
        cfgPath,
        JSON.stringify({
          lockedRepos: ["Owner/Locked"],
          githubApp: { appId: "6129911", installationId: "555", privateKeyPath: "/tmp/unused.pem" },
        }),
        "utf8",
      );
      const okAppProvider: GitHubAppTokenProvider = {
        getInstallationToken: async () => "ghs_app_tok",
      };
      const baseEnv = { FULLSEND_CONFIG_PATH: cfgPath, GH_TOKEN: "ghp_agent_tok" };

      // 1. Valid locked repo with 2 update rulesets across 2 pages:
      //    ruleset 10 has bypass_actors in [admin, app] order; ruleset 20 omits bypass_actors (C7 allows omission).
      const validLocked = await runStartLockCheck({
        cliRepo: "owner/locked",
        env: baseEnv,
        appTokenProvider: okAppProvider,
        httpRequest: createMockGitHubHttp([
          repoMock("owner/locked", "ghp_agent_tok", { default_branch: "main", permissions: { admin: false } }),
          rulesMock("owner/locked", "main", "ghp_agent_tok", [{ type: "update", ruleset_id: 10 }], {
            headers: { Link: '<https://api.github.com/repos/owner/locked/rules/branches/main?page=2>; rel="next"' },
          }),
          rulesMock("owner/locked", "main", "ghp_agent_tok", [{ type: "update", ruleset_id: 20 }], {
            query: "page=2",
          }),
          rulesetMock("owner/locked", 10, "ghs_app_tok", {
            enforcement: "active",
            current_user_can_bypass: "always",
            bypass_actors: [
              { actor_type: "RepositoryRole", actor_id: 5, bypass_mode: "pull_request" },
              { actor_type: "Integration", actor_id: 6129911, bypass_mode: "always" },
            ],
          }),
          rulesetMock("owner/locked", 10, "ghp_agent_tok", {
            enforcement: "active",
            current_user_can_bypass: "never",
          }),
          rulesetMock("owner/locked", 20, "ghs_app_tok", {
            enforcement: "active",
            current_user_can_bypass: "always",
          }),
          rulesetMock("owner/locked", 20, "ghp_agent_tok", {
            enforcement: "active",
            current_user_can_bypass: "never",
          }),
        ]),
      });
      expect(validLocked).toEqual({
        ok: true,
        repoSlug: "owner/locked",
        locked: true,
        defaultBranch: "main",
      });

      // 2. No update rule on locked repo refuses.
      const noUpdate = await runStartLockCheck({
        cliRepo: "Owner/Locked",
        env: baseEnv,
        appTokenProvider: okAppProvider,
        httpRequest: createMockGitHubHttp([
          repoMock("Owner/Locked", "ghp_agent_tok", { default_branch: "main", permissions: { admin: false } }),
          rulesMock("Owner/Locked", "main", "ghp_agent_tok", [{ type: "deletion", ruleset_id: 1 }]),
        ]),
      });
      expect(noUpdate.ok).toBe(false);

      // 3. Two update rulesets where the second fails (enforcement, App bypass, agent bypass, extra bypass actor).
      const failingSecondRulesetVariants: ReadonlyArray<{
        readonly label: string;
        readonly appBody: Record<string, unknown>;
        readonly agentBody: Record<string, unknown>;
      }> = [
        {
          label: "enforcement not active",
          appBody: { enforcement: "evaluate", current_user_can_bypass: "always" },
          agentBody: { enforcement: "evaluate", current_user_can_bypass: "never" },
        },
        {
          label: "app cannot always bypass",
          appBody: { enforcement: "active", current_user_can_bypass: "pull_request" },
          agentBody: { enforcement: "active", current_user_can_bypass: "never" },
        },
        {
          label: "agent can bypass",
          appBody: { enforcement: "active", current_user_can_bypass: "always" },
          agentBody: { enforcement: "active", current_user_can_bypass: "always" },
        },
        {
          label: "agent current_user_can_bypass missing",
          appBody: { enforcement: "active", current_user_can_bypass: "always" },
          agentBody: { enforcement: "active" },
        },
        {
          label: "bypass_actors has extra actor",
          appBody: {
            enforcement: "active",
            current_user_can_bypass: "always",
            bypass_actors: [
              { actor_type: "Integration", actor_id: 6129911, bypass_mode: "always" },
              { actor_type: "RepositoryRole", actor_id: 5, bypass_mode: "pull_request" },
              { actor_type: "Team", actor_id: 99, bypass_mode: "always" },
            ],
          },
          agentBody: { enforcement: "active", current_user_can_bypass: "never" },
        },
        {
          label: "bypass_actors wrong admin bypass_mode",
          appBody: {
            enforcement: "active",
            current_user_can_bypass: "always",
            bypass_actors: [
              { actor_type: "Integration", actor_id: 6129911, bypass_mode: "always" },
              { actor_type: "RepositoryRole", actor_id: 5, bypass_mode: "always" },
            ],
          },
          agentBody: { enforcement: "active", current_user_can_bypass: "never" },
        },
      ];

      for (const variant of failingSecondRulesetVariants) {
        const res = await runStartLockCheck({
          cliRepo: "Owner/Locked",
          env: baseEnv,
          appTokenProvider: okAppProvider,
          httpRequest: createMockGitHubHttp([
            repoMock("Owner/Locked", "ghp_agent_tok", { default_branch: "main", permissions: { admin: false } }),
            rulesMock("Owner/Locked", "main", "ghp_agent_tok", [
              { type: "update", ruleset_id: 10 },
              { type: "update", ruleset_id: 20 },
            ]),
            rulesetMock("Owner/Locked", 10, "ghs_app_tok", {
              enforcement: "active",
              current_user_can_bypass: "always",
              bypass_actors: [
                { actor_type: "Integration", actor_id: 6129911, bypass_mode: "always" },
                { actor_type: "RepositoryRole", actor_id: 5, bypass_mode: "pull_request" },
              ],
            }),
            rulesetMock("Owner/Locked", 10, "ghp_agent_tok", {
              enforcement: "active",
              current_user_can_bypass: "never",
            }),
            rulesetMock("Owner/Locked", 20, "ghs_app_tok", variant.appBody),
            rulesetMock("Owner/Locked", 20, "ghp_agent_tok", variant.agentBody),
          ]),
        });
        expect(res.ok, variant.label).toBe(false);
        if (!res.ok) {
          expect(res.question, variant.label).not.toContain(EXPECTED_UNLOCKED_PHRASE);
        }
      }

      // 4. Non-numeric appId refuses when bypass_actors is present, and passes when bypass_actors is omitted.
      const nonNumericPresent = await runStartLockCheck({
        cliRepo: "Owner/Locked",
        env: { ...baseEnv, FULLSEND_GITHUB_APP_ID: "not-a-number" },
        appTokenProvider: okAppProvider,
        httpRequest: createMockGitHubHttp([
          repoMock("Owner/Locked", "ghp_agent_tok", { default_branch: "main", permissions: { admin: false } }),
          rulesMock("Owner/Locked", "main", "ghp_agent_tok", [{ type: "update", ruleset_id: 10 }]),
          rulesetMock("Owner/Locked", 10, "ghs_app_tok", {
            enforcement: "active",
            current_user_can_bypass: "always",
            bypass_actors: [
              { actor_type: "Integration", actor_id: 6129911, bypass_mode: "always" },
              { actor_type: "RepositoryRole", actor_id: 5, bypass_mode: "pull_request" },
            ],
          }),
          rulesetMock("Owner/Locked", 10, "ghp_agent_tok", {
            enforcement: "active",
            current_user_can_bypass: "never",
          }),
        ]),
      });
      expect(nonNumericPresent.ok).toBe(false);
    });
  });

  test("fail-closed config, agent token, App credential, HTTP, network, unparseable JSON, and FULLSEND_GITHUB_API_URL loopback", async () => {
    await withTempWorkDir(async (dir) => {
      // 1. Invalid JSON and invalid shape driver configs refuse.
      const badJsonCfg = join(dir, "bad.json");
      writeFileSync(badJsonCfg, "{broken", "utf8");
      const badJsonRes = await runStartLockCheck({
        cliRepo: "Owner/Repo",
        env: { FULLSEND_CONFIG_PATH: badJsonCfg, GH_TOKEN: "tok" },
      });
      expect(badJsonRes.ok).toBe(false);

      const badShapeCfg = join(dir, "bad-shape.json");
      writeFileSync(badShapeCfg, JSON.stringify({ lockedRepos: "Owner/Repo" }), "utf8");
      const badShapeRes = await runStartLockCheck({
        cliRepo: "Owner/Repo",
        env: { FULLSEND_CONFIG_PATH: badShapeCfg, GH_TOKEN: "tok" },
      });
      expect(badShapeRes.ok).toBe(false);

      // 2. Missing agent token refuses.
      const unlockedCfg = join(dir, "unlocked.json");
      writeFileSync(unlockedCfg, JSON.stringify({ lockedRepos: [] }), "utf8");
      const noTokenRes = await runStartLockCheck({
        cliRepo: "Owner/Repo",
        env: { FULLSEND_CONFIG_PATH: unlockedCfg },
        ghAuthToken: () => null,
      });
      expect(noTokenRes.ok).toBe(false);

      // 3. Locked repo with missing or invalid App credentials refuses.
      const lockedNoAppCfg = join(dir, "locked-no-app.json");
      writeFileSync(lockedNoAppCfg, JSON.stringify({ lockedRepos: ["Owner/Locked"] }), "utf8");
      const lockedMocks = createMockGitHubHttp([
        repoMock("Owner/Locked", "tok", { default_branch: "main", permissions: { admin: false } }),
        rulesMock("Owner/Locked", "main", "tok", [{ type: "update", ruleset_id: 10 }]),
      ]);
      const missingAppRes = await runStartLockCheck({
        cliRepo: "Owner/Locked",
        env: { FULLSEND_CONFIG_PATH: lockedNoAppCfg, GH_TOKEN: "tok" },
        httpRequest: lockedMocks,
      });
      expect(missingAppRes.ok).toBe(false);

      const invalidAppRes = await runStartLockCheck({
        cliRepo: "Owner/Locked",
        env: { FULLSEND_CONFIG_PATH: lockedNoAppCfg, GH_TOKEN: "tok" },
        httpRequest: lockedMocks,
        appTokenProvider: {
          getInstallationToken: async () => {
            throw new GitHubAppAuthError("Invalid key");
          },
        },
      });
      expect(invalidAppRes.ok).toBe(false);

      // 4. HTTP 500, network error, and unparseable JSON all fail closed.
      const http500Res = await runStartLockCheck({
        cliRepo: "Owner/Repo",
        env: { FULLSEND_CONFIG_PATH: unlockedCfg, GH_TOKEN: "tok" },
        httpRequest: createMockGitHubHttp([
          { url: "https://api.github.com/repos/Owner/Repo", token: "tok", outcome: "response", status: 500, body: "err" },
        ]),
      });
      expect(http500Res.ok).toBe(false);

      const netErrRes = await runStartLockCheck({
        cliRepo: "Owner/Repo",
        env: { FULLSEND_CONFIG_PATH: unlockedCfg, GH_TOKEN: "tok" },
        httpRequest: createMockGitHubHttp([
          { url: "https://api.github.com/repos/Owner/Repo", token: "tok", outcome: "network_error" },
        ]),
      });
      expect(netErrRes.ok).toBe(false);

      const badBodyRes = await runStartLockCheck({
        cliRepo: "Owner/Repo",
        env: { FULLSEND_CONFIG_PATH: unlockedCfg, GH_TOKEN: "tok" },
        httpRequest: createMockGitHubHttp([
          { url: "https://api.github.com/repos/Owner/Repo", token: "tok", outcome: "response", status: 200, body: "{not json" },
        ]),
      });
      expect(badBodyRes.ok).toBe(false);

      // 5. FULLSEND_GITHUB_API_URL routes real defaultHttpRequest to a local loopback server with no external network.
      const fakeServer = startFakeGitHubServer({ defaultBranch: "main", admin: false, branchRules: [] });
      try {
        const loopbackRes = await runStartLockCheck({
          cliRepo: "Owner/Loopback",
          env: {
            FULLSEND_CONFIG_PATH: unlockedCfg,
            FULLSEND_GITHUB_API_URL: fakeServer.apiBaseUrl,
            GH_TOKEN: "tok_loopback",
          },
        });
        expect(loopbackRes).toEqual({
          ok: true,
          repoSlug: "Owner/Loopback",
          locked: false,
          defaultBranch: "main",
        });
      } finally {
        fakeServer.stop();
      }
    });
  });

  test("fullsend start refusal runs before initializeRun in both detach and foreground, emits exit 1, --json/stderr output, and T3 refused reports", async () => {
    await withTempWorkDir(async (dir) => {
      const repoDir = join(dir, "repo");
      initGitRepo(repoDir, "https://github.com/Owner/RefusedRepo.git");
      const cfgPath = join(dir, "unlocked.json");
      writeFileSync(cfgPath, JSON.stringify({ lockedRepos: [] }), "utf8");

      const refusingHttp = createMockGitHubHttp([
        repoMock("Owner/RefusedRepo", "tok_agent", { default_branch: "main", permissions: { admin: false } }),
        rulesMock("Owner/RefusedRepo", "main", "tok_agent", [{ type: "update", ruleset_id: 9 }]),
      ]);

      // 1. --detach without --json, with T3CODE_THREAD_ID set (ok report): exit 1, question on stderr, empty stdout, no run dir/worker/started.
      const stateDir1 = join(dir, "state-1");
      const reports1: Array<Record<string, unknown>> = [];
      let workerSpawned1 = false;
      let stdout1 = "";
      let stderr1 = "";
      const code1 = await runCli(
        ["start", "Ship change", "--detach", "--repo-root", repoDir, "--state-dir", stateDir1],
        {
          httpRequest: refusingHttp,
          agentTokenResolver: () => "tok_agent",
          spawnWorker: () => {
            workerSpawned1 = true;
            return { pid: 1 };
          },
          stdoutWrite: (s) => {
            stdout1 += s;
          },
          stderrWrite: (s) => {
            stderr1 += s;
          },
          pipeline: {
            env: { PATH: process.env.PATH, FULLSEND_CONFIG_PATH: cfgPath, T3CODE_THREAD_ID: "thread-l3-1" },
            reportOpenClient: async () => ({
              client: {
                async callTool<T = Record<string, unknown>>(_name: string, args: Record<string, unknown> = {}) {
                  reports1.push(args);
                  return {} as T;
                },
              } as McpToolCaller,
            }),
          },
        },
      );
      expect(code1).toBe(1);
      expect(workerSpawned1).toBe(false);
      expect(existsSync(join(stateDir1, "runs")) ? readdirSync(join(stateDir1, "runs")) : []).toEqual([]);
      expect(stdout1).toBe("");
      expect(stderr1.trim()).toContain(EXPECTED_UNLOCKED_PHRASE);
      expect(reports1).toEqual([
        {
          status: "refused",
          originThreadId: "thread-l3-1",
          question: stderr1.trim(),
        },
      ]);
      expect("runId" in reports1[0]!).toBe(false);

      // 2. --foreground with --json, T3CODE_THREAD_ID set, report fails -> exit 1, valid refused JSON on stdout, warning on stderr, no run dir.
      const stateDir2 = join(dir, "state-2");
      const reports2: Array<Record<string, unknown>> = [];
      let executeRunCalled = false;
      let stdout2 = "";
      let stderr2 = "";
      const code2 = await runCli(
        ["start", "Ship change", "--foreground", "--json", "--repo-root", repoDir, "--state-dir", stateDir2],
        {
          httpRequest: refusingHttp,
          agentTokenResolver: () => "tok_agent",
          executeRun: async (runId) => {
            executeRunCalled = true;
            return { runId, status: "completed", currentStage: "report" } as unknown as ReplayedRunState;
          },
          stdoutWrite: (s) => {
            stdout2 += s;
          },
          stderrWrite: (s) => {
            stderr2 += s;
          },
          pipeline: {
            env: { PATH: process.env.PATH, FULLSEND_CONFIG_PATH: cfgPath, T3CODE_THREAD_ID: "thread-l3-2" },
            reportOpenClient: async () => ({
              client: {
                async callTool<T = Record<string, unknown>>(_name: string, args: Record<string, unknown> = {}) {
                  reports2.push(args);
                  throw new Error("T3 unreachable: ECONNREFUSED");
                },
              } as McpToolCaller,
            }),
          },
        },
      );
      expect(code2).toBe(1);
      expect(executeRunCalled).toBe(false);
      expect(existsSync(join(stateDir2, "runs")) ? readdirSync(join(stateDir2, "runs")) : []).toEqual([]);
      const parsed2 = JSON.parse(stdout2) as { status: string; question: string };
      expect(parsed2.status).toBe("refused");
      expect(parsed2.question).toContain(EXPECTED_UNLOCKED_PHRASE);
      expect(stderr2).toBe("warning: fullsend_run_report(refused) failed (unreachable): T3 unreachable: ECONNREFUSED\n");
      expect(reports2).toEqual([
        {
          status: "refused",
          originThreadId: "thread-l3-2",
          question: parsed2.question,
        },
      ]);

      // 3. Without T3CODE_THREAD_ID: no report connection opened, exit 1, --json output intact.
      const stateDir3 = join(dir, "state-3");
      let reportOpenAttempts3 = 0;
      let stdout3 = "";
      let stderr3 = "";
      const code3 = await runCli(
        ["start", "Ship change", "--detach", "--json", "--repo-root", repoDir, "--state-dir", stateDir3],
        {
          httpRequest: refusingHttp,
          agentTokenResolver: () => "tok_agent",
          stdoutWrite: (s) => {
            stdout3 += s;
          },
          stderrWrite: (s) => {
            stderr3 += s;
          },
          pipeline: {
            env: { PATH: process.env.PATH, FULLSEND_CONFIG_PATH: cfgPath },
            reportOpenClient: async () => {
              reportOpenAttempts3 += 1;
              throw new Error("should not open MCP client without T3CODE_THREAD_ID");
            },
          },
        },
      );
      expect(code3).toBe(1);
      expect(reportOpenAttempts3).toBe(0);
      expect(stderr3).toBe("");
      const parsed3 = JSON.parse(stdout3) as { status: string; question: string };
      expect(parsed3.status).toBe("refused");
      expect(parsed3.question).toContain(EXPECTED_UNLOCKED_PHRASE);
      expect(existsSync(join(stateDir3, "runs")) ? readdirSync(join(stateDir3, "runs")) : []).toEqual([]);
    });
  });
});

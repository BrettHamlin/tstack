import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "./fullsend.ts";
import type { HttpRequestFn } from "./github_app.ts";

interface RecordedHttpCall {
  readonly method: string;
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body?: string;
}

interface MockRoute {
  readonly method: "GET" | "POST";
  readonly url: string;
  readonly token: string;
  readonly status?: number;
  readonly headers?: Record<string, string>;
  readonly json?: unknown;
  readonly networkError?: boolean;
}

function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "fullsend-lock-repo-test-"));
  return fn(dir).finally(() => {
    rmSync(dir, { recursive: true, force: true });
  });
}

function expectedRuleset(appId: number) {
  return {
    name: "fullsend-lock",
    target: "branch",
    enforcement: "active",
    conditions: {
      ref_name: {
        include: ["~DEFAULT_BRANCH"],
        exclude: [],
      },
    },
    rules: [{ type: "update" }],
    bypass_actors: [
      { actor_type: "Integration", actor_id: appId, bypass_mode: "always" },
      { actor_type: "RepositoryRole", actor_id: 5, bypass_mode: "pull_request" },
    ],
  };
}

function expectedNonAdminStdout(repoSlug: string, appId: number, configPath: string): string {
  return [
    `Token does not have admin permission on ${repoSlug}; nothing was changed on GitHub or in '${configPath}'.`,
    "",
    "L1 ruleset JSON:",
    JSON.stringify(expectedRuleset(appId), null, 2),
    "",
    "Manual steps:",
    `1. Using a GitHub admin credential (e.g. an admin GH_TOKEN), create the branch ruleset above on ${repoSlug} (POST /repos/${repoSlug}/rulesets).`,
    `2. Add "${repoSlug}" to \`lockedRepos\` in '${configPath}'.`,
    "",
  ].join("\n");
}

function makeFakeHttp(routes: ReadonlyArray<MockRoute>): {
  readonly httpRequest: HttpRequestFn;
  readonly calls: RecordedHttpCall[];
} {
  const calls: RecordedHttpCall[] = [];
  const httpRequest: HttpRequestFn = async (url, init) => {
    const method = init.method.toUpperCase();
    calls.push({ method, url, headers: { ...init.headers }, body: init.body });

    const auth = Object.entries(init.headers).find(([k]) => k.toLowerCase() === "authorization")?.[1] ?? "";
    const token = auth.replace(/^bearer\s+/iu, "").trim();

    let route = routes.find((r) => r.method === method && r.url === url && r.token === token);
    if (!route && method === "GET") {
      const parsed = new URL(url);
      if (parsed.searchParams.has("per_page") && !parsed.searchParams.has("page")) {
        parsed.searchParams.delete("per_page");
        const withoutPerPage = parsed.toString();
        route = routes.find((r) => r.method === "GET" && r.url === withoutPerPage && r.token === token);
      }
    }

    if (!route) {
      return {
        status: 404,
        headers: {},
        text: async () => JSON.stringify({ message: "Not Found" }),
      };
    }
    if (route.networkError) {
      throw new Error(`Simulated network failure for ${method} ${url}`);
    }
    return {
      status: route.status ?? 200,
      headers: route.headers ?? {},
      text: async () => (route.json === undefined ? "" : JSON.stringify(route.json)),
    };
  };
  return { httpRequest, calls };
}

describe("fullsend lock-repo", () => {
  test("admin token creates L1 ruleset once, creates/updates config preserving fields and deduping case-insensitively, and skips POST on existing update rule", async () => {
    await withTempDir(async (dir) => {
      // 1. Missing config + missing parent directories; FULLSEND_GITHUB_APP_ID + FULLSEND_GITHUB_API_URL.
      const missingConfigPath = join(dir, "a", "b", "config.json");
      const fake1 = makeFakeHttp([
        {
          method: "GET",
          url: "http://127.0.0.1:19001/repos/fixture-org/widget",
          token: "tok_admin_1",
          json: { default_branch: "main", permissions: { admin: true } },
        },
        {
          method: "GET",
          url: "http://127.0.0.1:19001/repos/fixture-org/widget/rules/branches/main",
          token: "tok_admin_1",
          json: [],
        },
        {
          method: "POST",
          url: "http://127.0.0.1:19001/repos/fixture-org/widget/rulesets",
          token: "tok_admin_1",
          status: 201,
          json: { id: 777001, name: "fullsend-lock" },
        },
      ]);
      let out1 = "";
      let err1 = "";
      const code1 = await runCli(["lock-repo", "fixture-org/widget"], {
        env: {
          PATH: process.env.PATH,
          HOME: dir,
          FULLSEND_CONFIG_PATH: missingConfigPath,
          GH_TOKEN: "tok_admin_1",
          FULLSEND_GITHUB_APP_ID: "6129911",
          FULLSEND_GITHUB_API_URL: "http://127.0.0.1:19001/",
        },
        httpRequest: fake1.httpRequest,
        ghAuthToken: () => null,
        stdoutWrite: (s) => {
          out1 += s;
        },
        stderrWrite: (s) => {
          err1 += s;
        },
      });
      expect(code1).toBe(0);
      expect(err1).toBe("");
      expect(out1).toBe(
        `Created ruleset 'fullsend-lock' (id 777001) on fixture-org/widget.\nAdded 'fixture-org/widget' to \`lockedRepos\` in '${missingConfigPath}'.\n`,
      );
      const posts1 = fake1.calls.filter((c) => c.method === "POST");
      expect(posts1).toHaveLength(1);
      expect(posts1[0]!.url).toBe("http://127.0.0.1:19001/repos/fixture-org/widget/rulesets");
      expect(posts1[0]!.headers.Authorization).toBe("Bearer tok_admin_1");
      expect(JSON.parse(posts1[0]!.body!)).toEqual(expectedRuleset(6129911));
      expect(existsSync(missingConfigPath)).toBe(true);
      expect(JSON.parse(readFileSync(missingConfigPath, "utf8"))).toEqual({
        lockedRepos: ["fixture-org/widget"],
      });

      // 2. Existing config with githubApp (only appId, no installationId/privateKeyPath) + extra field: preserves fields and appends in order.
      const existingConfigPath = join(dir, "existing.json");
      writeFileSync(
        existingConfigPath,
        JSON.stringify(
          {
            lockedRepos: ["fixture-org/first"],
            githubApp: { appId: "900123" },
            customFlag: { enabled: true },
          },
          null,
          2,
        ),
        "utf8",
      );
      const fake2 = makeFakeHttp([
        {
          method: "GET",
          url: "https://api.github.com/repos/fixture-org/second",
          token: "tok_admin_2",
          json: { default_branch: "main", permissions: { admin: true } },
        },
        {
          method: "GET",
          url: "https://api.github.com/repos/fixture-org/second/rules/branches/main",
          token: "tok_admin_2",
          json: [{ type: "deletion", ruleset_id: 101 }],
        },
        {
          method: "POST",
          url: "https://api.github.com/repos/fixture-org/second/rulesets",
          token: "tok_admin_2",
          status: 201,
          json: { id: 777002 },
        },
      ]);
      let out2 = "";
      let err2 = "";
      const code2 = await runCli(["lock-repo", "fixture-org/second"], {
        env: {
          PATH: process.env.PATH,
          HOME: dir,
          FULLSEND_CONFIG_PATH: existingConfigPath,
          GH_TOKEN: "tok_admin_2",
        },
        httpRequest: fake2.httpRequest,
        ghAuthToken: () => null,
        stdoutWrite: (s) => {
          out2 += s;
        },
        stderrWrite: (s) => {
          err2 += s;
        },
      });
      expect(code2).toBe(0);
      expect(err2).toBe("");
      expect(out2).toBe(
        `Created ruleset 'fullsend-lock' (id 777002) on fixture-org/second.\nAdded 'fixture-org/second' to \`lockedRepos\` in '${existingConfigPath}'.\n`,
      );
      const posts2 = fake2.calls.filter((c) => c.method === "POST");
      expect(posts2).toHaveLength(1);
      expect(JSON.parse(posts2[0]!.body!)).toEqual(expectedRuleset(900123));
      expect(JSON.parse(readFileSync(existingConfigPath, "utf8"))).toEqual({
        lockedRepos: ["fixture-org/first", "fixture-org/second"],
        githubApp: { appId: "900123" },
        customFlag: { enabled: true },
      });

      // 3. Existing update rule on page 2 (Link rel="next"): zero POSTs, reports ruleset id, adds new repo, and case-insensitive dedup skips duplicates.
      const fake3 = makeFakeHttp([
        {
          method: "GET",
          url: "https://api.github.com/repos/fixture-org/third",
          token: "tok_admin_3",
          json: { default_branch: "trunk", permissions: { admin: true } },
        },
        {
          method: "GET",
          url: "https://api.github.com/repos/fixture-org/third/rules/branches/trunk",
          token: "tok_admin_3",
          headers: { Link: '<https://api.github.com/repos/fixture-org/third/rules/branches/trunk?page=2>; rel="next"' },
          json: [{ type: "deletion", ruleset_id: 1100 }],
        },
        {
          method: "GET",
          url: "https://api.github.com/repos/fixture-org/third/rules/branches/trunk?page=2",
          token: "tok_admin_3",
          json: [{ type: "update", ruleset_id: 4242 }],
        },
      ]);
      let out3 = "";
      let err3 = "";
      const code3 = await runCli(["lock-repo", "fixture-org/third"], {
        env: {
          PATH: process.env.PATH,
          HOME: dir,
          FULLSEND_CONFIG_PATH: existingConfigPath,
          GH_TOKEN: "tok_admin_3",
        },
        httpRequest: fake3.httpRequest,
        ghAuthToken: () => null,
        stdoutWrite: (s) => {
          out3 += s;
        },
        stderrWrite: (s) => {
          err3 += s;
        },
      });
      expect(code3).toBe(0);
      expect(err3).toBe("");
      expect(fake3.calls.filter((c) => c.method !== "GET")).toHaveLength(0);
      expect(out3).toBe(
        `Default branch 'trunk' on fixture-org/third already has an update rule (ruleset id 4242); skipped creating a second ruleset.\nAdded 'fixture-org/third' to \`lockedRepos\` in '${existingConfigPath}'.\n`,
      );
      expect(JSON.parse(readFileSync(existingConfigPath, "utf8"))).toEqual({
        lockedRepos: ["fixture-org/first", "fixture-org/second", "fixture-org/third"],
        githubApp: { appId: "900123" },
        customFlag: { enabled: true },
      });

      // Re-run with different casing of an already-locked repo: no duplicate added, zero POSTs.
      const fakeDedup = makeFakeHttp([
        {
          method: "GET",
          url: "https://api.github.com/repos/FIXTURE-ORG/THIRD",
          token: "tok_admin_3",
          json: { default_branch: "trunk", permissions: { admin: true } },
        },
        {
          method: "GET",
          url: "https://api.github.com/repos/FIXTURE-ORG/THIRD/rules/branches/trunk",
          token: "tok_admin_3",
          json: [{ type: "update", ruleset_id: 4242 }],
        },
      ]);
      let outDedup = "";
      let errDedup = "";
      const codeDedup = await runCli(["lock-repo", "FIXTURE-ORG/THIRD"], {
        env: {
          PATH: process.env.PATH,
          HOME: dir,
          FULLSEND_CONFIG_PATH: existingConfigPath,
          GH_TOKEN: "tok_admin_3",
        },
        httpRequest: fakeDedup.httpRequest,
        ghAuthToken: () => null,
        stdoutWrite: (s) => {
          outDedup += s;
        },
        stderrWrite: (s) => {
          errDedup += s;
        },
      });
      expect(codeDedup).toBe(0);
      expect(errDedup).toBe("");
      expect(outDedup).toBe(
        `Default branch 'trunk' on FIXTURE-ORG/THIRD already has an update rule (ruleset id 4242); skipped creating a second ruleset.\n'FIXTURE-ORG/THIRD' is already in \`lockedRepos\` in '${existingConfigPath}'.\n`,
      );
      expect(fakeDedup.calls.filter((c) => c.method !== "GET")).toHaveLength(0);
      expect(JSON.parse(readFileSync(existingConfigPath, "utf8"))).toEqual({
        lockedRepos: ["fixture-org/first", "fixture-org/second", "fixture-org/third"],
        githubApp: { appId: "900123" },
        customFlag: { enabled: true },
      });
    });
  });

  test("non-admin token prints exact ruleset JSON and manual steps with zero writes and byte-identical config, and honors token precedence", async () => {
    await withTempDir(async (dir) => {
      const configPath = join(dir, "config.json");
      const originalBytes = '{"lockedRepos":["fixture-other/repo"],"custom":1}\n';
      writeFileSync(configPath, originalBytes, "utf8");

      // 1. permissions.admin === false via GITHUB_TOKEN (GH_TOKEN whitespace-only ignored).
      const fake1 = makeFakeHttp([
        {
          method: "GET",
          url: "https://api.github.com/repos/fixture-org/widget",
          token: "tok_github_env",
          json: { default_branch: "main", permissions: { admin: false, push: true } },
        },
      ]);
      let out1 = "";
      let err1 = "";
      const code1 = await runCli(["lock-repo", "fixture-org/widget"], {
        env: {
          PATH: process.env.PATH,
          HOME: dir,
          FULLSEND_CONFIG_PATH: configPath,
          GH_TOKEN: "   ",
          GITHUB_TOKEN: "  tok_github_env  ",
          FULLSEND_GITHUB_APP_ID: "6129911",
        },
        httpRequest: fake1.httpRequest,
        ghAuthToken: () => "tok_from_gh",
        stdoutWrite: (s) => {
          out1 += s;
        },
        stderrWrite: (s) => {
          err1 += s;
        },
      });
      expect(code1).toBe(0);
      expect(err1).toBe("");
      expect(fake1.calls).toHaveLength(1);
      expect(fake1.calls[0]!.headers.Authorization).toBe("Bearer tok_github_env");
      expect(fake1.calls.filter((c) => c.method !== "GET")).toHaveLength(0);
      expect(readFileSync(configPath, "utf8")).toBe(originalBytes);
      expect(out1).toBe(expectedNonAdminStdout("fixture-org/widget", 6129911, configPath));

      // 2. Missing permissions object with token from `<gh> auth token` fallback and missing config stays absent.
      const absentConfigPath = join(dir, "absent.json");
      const fake2 = makeFakeHttp([
        {
          method: "GET",
          url: "https://api.github.com/repos/fixture-org/widget",
          token: "tok_from_gh",
          json: { default_branch: "main" },
        },
      ]);
      let out2 = "";
      let err2 = "";
      const code2 = await runCli(["lock-repo", "fixture-org/widget"], {
        env: {
          PATH: process.env.PATH,
          HOME: dir,
          FULLSEND_CONFIG_PATH: absentConfigPath,
          FULLSEND_GITHUB_APP_ID: "424242",
        },
        httpRequest: fake2.httpRequest,
        ghAuthToken: () => " tok_from_gh\n",
        stdoutWrite: (s) => {
          out2 += s;
        },
        stderrWrite: (s) => {
          err2 += s;
        },
      });
      expect(code2).toBe(0);
      expect(err2).toBe("");
      expect(fake2.calls).toHaveLength(1);
      expect(fake2.calls[0]!.headers.Authorization).toBe("Bearer tok_from_gh");
      expect(existsSync(absentConfigPath)).toBe(false);
      expect(out2).toBe(expectedNonAdminStdout("fixture-org/widget", 424242, absentConfigPath));

      // 3. Valid GitHub repo names with leading punctuation (e.g. owner/.github) are accepted.
      const fake3 = makeFakeHttp([
        {
          method: "GET",
          url: "https://api.github.com/repos/fixture-org/.github",
          token: "tok_github_env",
          json: { default_branch: "main", permissions: { admin: false } },
        },
      ]);
      let out3 = "";
      let err3 = "";
      const code3 = await runCli(["lock-repo", "fixture-org/.github"], {
        env: {
          PATH: process.env.PATH,
          HOME: dir,
          FULLSEND_CONFIG_PATH: absentConfigPath,
          GH_TOKEN: "tok_github_env",
          FULLSEND_GITHUB_APP_ID: "424242",
        },
        httpRequest: fake3.httpRequest,
        ghAuthToken: () => null,
        stdoutWrite: (s) => {
          out3 += s;
        },
        stderrWrite: (s) => {
          err3 += s;
        },
      });
      expect(code3).toBe(0);
      expect(err3).toBe("");
      expect(fake3.calls).toHaveLength(1);
      expect(fake3.calls[0]!.url).toBe("https://api.github.com/repos/fixture-org/.github");
      expect(fake3.calls[0]!.headers.Authorization).toBe("Bearer tok_github_env");
      expect(existsSync(absentConfigPath)).toBe(false);
      expect(out3).toBe(expectedNonAdminStdout("fixture-org/.github", 424242, absentConfigPath));
    });
  });

  test("help, usage errors, invalid slug, missing token, missing/non-numeric appId, and invalid existing config fail cleanly with zero writes", async () => {
    await withTempDir(async (dir) => {
      const configPath = join(dir, "config.json");
      let httpCallCount = 0;
      const countingHttp: HttpRequestFn = async () => {
        httpCallCount += 1;
        throw new Error("HTTP must not be called for help or precondition failures.");
      };

      // 1. --help variants exit 0 and print exact usage text including lock-repo without calling HTTP or creating config.
      const expectedUsageText = [
        "Usage:",
        '  fullsend start ["<request>" | --request-file <path>] [--base-branch <branch>] [--base-sha <sha>] [--proof-cmd <cmd>...] [--sweep-dir <dir> --sweep-new-cmd <cmd>] [--detach | --foreground] [--state-dir <dir>] [--repo <owner/repo>] [--repo-root <dir>] [--lock <path>] [--mcp-url <url>] [--project-id <id>] [--json]',
        "  fullsend status <run-id> [--state-dir <dir>] [--json]",
        "  fullsend resume <run-id> [--answer <text> | --answer-file <path>] [--extend-limit <N>] [--proof-cmd <cmd>...] [--sweep-dir <dir> --sweep-new-cmd <cmd>] [--detach | --foreground] [--allow-issue-retry] [--state-dir <dir>] [--lock <path>] [--mcp-url <url>] [--project-id <id>] [--json]",
        "  fullsend report <run-id> [--state-dir <dir>] [--json]",
        "  fullsend preflight [--lock <path>] [--state-dir <dir>] [--mcp-url <url>] [--json]",
        "  fullsend lock-repo <owner/repo>",
        "",
        "Notes:",
        "  - --base-sha defaults to local git HEAD; when starting from a feature checkout away from the PR merge base, pass --base-sha <merge-base-sha>.",
        "  - Stops exit 2; every Stop is resumable via `fullsend resume <run-id>` (transient stops bare; ambiguity/owner stops with --answer/--answer-file; limit stops with --extend-limit <N> or --answer; missing-config stops with --proof-cmd / --sweep-*).",
        "",
      ].join("\n");
      for (const helpArgv of [
        ["--help"],
        ["lock-repo", "--help"],
        ["lock-repo", "fixture-org/widget", "--help"],
      ]) {
        let out = "";
        let err = "";
        const code = await runCli(helpArgv, {
          env: { PATH: process.env.PATH, HOME: dir, FULLSEND_CONFIG_PATH: configPath },
          httpRequest: countingHttp,
          ghAuthToken: () => null,
          stdoutWrite: (s) => {
            out += s;
          },
          stderrWrite: (s) => {
            err += s;
          },
        });
        expect(code).toBe(0);
        expect(err).toBe("");
        expect(out).toBe(expectedUsageText);
      }
      expect(httpCallCount).toBe(0);
      expect(existsSync(configPath)).toBe(false);

      // 2. Missing arg, extra arg, and invalid slugs exit 1 with exact stderr diagnostics.
      for (const [badArgv, expectedStderr] of [
        [["lock-repo"], "fullsend: lock-repo requires <owner/repo>.\n"],
        [
          ["lock-repo", "fixture-org/a", "fixture-org/b"],
          "fullsend: lock-repo takes exactly one <owner/repo> argument; unexpected: fixture-org/b\n",
        ],
        [["lock-repo", "noslash"], "fullsend lock-repo: invalid repository slug 'noslash'; expected '<owner/repo>'.\n"],
        [["lock-repo", "a/b/c"], "fullsend lock-repo: invalid repository slug 'a/b/c'; expected '<owner/repo>'.\n"],
        [["lock-repo", "/widget"], "fullsend lock-repo: invalid repository slug '/widget'; expected '<owner/repo>'.\n"],
        [
          ["lock-repo", "fixture-org/"],
          "fullsend lock-repo: invalid repository slug 'fixture-org/'; expected '<owner/repo>'.\n",
        ],
        [
          ["lock-repo", "fixture-org/."],
          "fullsend lock-repo: invalid repository slug 'fixture-org/.'; expected '<owner/repo>'.\n",
        ],
        [
          ["lock-repo", "fixture-org/.."],
          "fullsend lock-repo: invalid repository slug 'fixture-org/..'; expected '<owner/repo>'.\n",
        ],
      ] as const) {
        let out = "";
        let err = "";
        const code = await runCli(badArgv, {
          env: {
            PATH: process.env.PATH,
            HOME: dir,
            FULLSEND_CONFIG_PATH: configPath,
            GH_TOKEN: "tok_admin",
            FULLSEND_GITHUB_APP_ID: "6129911",
          },
          httpRequest: countingHttp,
          ghAuthToken: () => null,
          stdoutWrite: (s) => {
            out += s;
          },
          stderrWrite: (s) => {
            err += s;
          },
        });
        expect(code).toBe(1);
        expect(out).toBe("");
        expect(err).toBe(expectedStderr);
      }

      // 3. Missing token exits 1 with exact stderr diagnostic.
      let outNoToken = "";
      let errNoToken = "";
      const codeNoToken = await runCli(["lock-repo", "fixture-org/widget"], {
        env: {
          PATH: process.env.PATH,
          HOME: dir,
          FULLSEND_CONFIG_PATH: configPath,
          FULLSEND_GITHUB_APP_ID: "6129911",
        },
        httpRequest: countingHttp,
        ghAuthToken: () => null,
        stdoutWrite: (s) => {
          outNoToken += s;
        },
        stderrWrite: (s) => {
          errNoToken += s;
        },
      });
      expect(codeNoToken).toBe(1);
      expect(outNoToken).toBe("");
      expect(errNoToken).toBe(
        "fullsend lock-repo: no GitHub token available (checked GH_TOKEN, GITHUB_TOKEN, and `gh auth token`).\n",
      );

      // 4. Missing or non-numeric appId exits 1 with exact stderr diagnostics.
      for (const [appIdVal, expectedObserved] of [
        [undefined, "null"],
        ["", "null"],
        ["   ", "null"],
        ["abc123", '"abc123"'],
        ["0", '"0"'],
        ["0123", '"0123"'],
      ] as const) {
        let out = "";
        let err = "";
        const code = await runCli(["lock-repo", "fixture-org/widget"], {
          env: {
            PATH: process.env.PATH,
            HOME: dir,
            FULLSEND_CONFIG_PATH: configPath,
            GH_TOKEN: "tok_admin",
            ...(appIdVal !== undefined ? { FULLSEND_GITHUB_APP_ID: appIdVal } : {}),
          },
          httpRequest: countingHttp,
          ghAuthToken: () => null,
          stdoutWrite: (s) => {
            out += s;
          },
          stderrWrite: (s) => {
            err += s;
          },
        });
        expect(code).toBe(1);
        expect(out).toBe("");
        expect(err).toBe(
          `fullsend lock-repo: GitHub App ID must be a positive numeric integer (set \`githubApp.appId\` in '${configPath}' or \`FULLSEND_GITHUB_APP_ID\`; observed: ${expectedObserved}).\n`,
        );
      }

      // 5. Invalid JSON and wrong shape existing config files exit 1 with exact diagnostics and stay byte-identical.
      const badPath = join(dir, "bad-config.json");
      let expectedJsonParseErr = "";
      try {
        JSON.parse("{not-json\n");
      } catch (e) {
        expectedJsonParseErr = e instanceof Error ? e.message : String(e);
      }
      for (const [badContent, expectedStderr] of [
        [
          "{not-json\n",
          `fullsend lock-repo: Invalid JSON in driver config at '${badPath}': ${expectedJsonParseErr}\n`,
        ],
        [
          '{"lockedRepos":"fixture-org/widget"}\n',
          `fullsend lock-repo: Invalid driver config at '${badPath}': 'lockedRepos' must be an array of "owner/repo" strings.\n`,
        ],
        [
          '{"githubApp":{"appId":123}}\n',
          `fullsend lock-repo: Invalid driver config at '${badPath}': githubApp.appId must be a non-empty string.\n`,
        ],
      ] as const) {
        writeFileSync(badPath, badContent, "utf8");
        let out = "";
        let err = "";
        const code = await runCli(["lock-repo", "fixture-org/widget"], {
          env: {
            PATH: process.env.PATH,
            HOME: dir,
            FULLSEND_CONFIG_PATH: badPath,
            GH_TOKEN: "tok_admin",
            FULLSEND_GITHUB_APP_ID: "6129911",
          },
          httpRequest: countingHttp,
          ghAuthToken: () => null,
          stdoutWrite: (s) => {
            out += s;
          },
          stderrWrite: (s) => {
            err += s;
          },
        });
        expect(code).toBe(1);
        expect(out).toBe("");
        expect(err).toBe(expectedStderr);
        expect(readFileSync(badPath, "utf8")).toBe(badContent);
      }

      expect(httpCallCount).toBe(0);
      expect(existsSync(configPath)).toBe(false);
    });
  });

  test("failure ordering: POST failure leaves config untouched; config write failure after successful POST exits 1 and reports created ruleset", async () => {
    await withTempDir(async (dir) => {
      // 1. POST 422 leaves existing config byte-identical and exits 1 with exact diagnostic.
      const configPath = join(dir, "config.json");
      const original = '{"lockedRepos":["fixture-other/repo"],"custom":true}\n';
      writeFileSync(configPath, original, "utf8");

      const fakePostFail = makeFakeHttp([
        {
          method: "GET",
          url: "https://api.github.com/repos/fixture-org/widget",
          token: "tok_admin",
          json: { default_branch: "main", permissions: { admin: true } },
        },
        {
          method: "GET",
          url: "https://api.github.com/repos/fixture-org/widget/rules/branches/main",
          token: "tok_admin",
          json: [],
        },
        {
          method: "POST",
          url: "https://api.github.com/repos/fixture-org/widget/rulesets",
          token: "tok_admin",
          status: 422,
          json: { message: "Validation Failed" },
        },
      ]);
      let outFail = "";
      let errFail = "";
      const codeFail = await runCli(["lock-repo", "fixture-org/widget"], {
        env: {
          PATH: process.env.PATH,
          HOME: dir,
          FULLSEND_CONFIG_PATH: configPath,
          GH_TOKEN: "tok_admin",
          FULLSEND_GITHUB_APP_ID: "6129911",
        },
        httpRequest: fakePostFail.httpRequest,
        ghAuthToken: () => null,
        stdoutWrite: (s) => {
          outFail += s;
        },
        stderrWrite: (s) => {
          errFail += s;
        },
      });
      expect(codeFail).toBe(1);
      expect(outFail).toBe("");
      expect(errFail).toBe(
        `fullsend lock-repo: failed to create ruleset 'fullsend-lock' on fixture-org/widget (GitHub REST POST https://api.github.com/repos/fixture-org/widget/rulesets returned HTTP 422: Validation Failed); driver config at '${configPath}' was left untouched.\n`,
      );
      expect(fakePostFail.calls.filter((c) => c.method === "POST")).toHaveLength(1);
      expect(readFileSync(configPath, "utf8")).toBe(original);

      // 2. Config write fails after POST 201 (parent path is a regular file): exits 1 and reports exact created ruleset + manual lockedRepos add instruction.
      const blockedParent = join(dir, "blocked");
      writeFileSync(blockedParent, "not-a-dir\n", "utf8");
      const unwritableConfigPath = join(blockedParent, "config.json");

      let expectedMkdirErr = "";
      try {
        mkdirSync(blockedParent, { recursive: true });
      } catch (e) {
        expectedMkdirErr = e instanceof Error ? e.message : String(e);
      }

      const fakeWriteFail = makeFakeHttp([
        {
          method: "GET",
          url: "https://api.github.com/repos/fixture-org/widget",
          token: "tok_admin",
          json: { default_branch: "main", permissions: { admin: true } },
        },
        {
          method: "GET",
          url: "https://api.github.com/repos/fixture-org/widget/rules/branches/main",
          token: "tok_admin",
          json: [],
        },
        {
          method: "POST",
          url: "https://api.github.com/repos/fixture-org/widget/rulesets",
          token: "tok_admin",
          status: 201,
          json: { id: 888001, name: "fullsend-lock" },
        },
      ]);
      let outWriteFail = "";
      let errWriteFail = "";
      const codeWriteFail = await runCli(["lock-repo", "fixture-org/widget"], {
        env: {
          PATH: process.env.PATH,
          HOME: dir,
          FULLSEND_CONFIG_PATH: unwritableConfigPath,
          GH_TOKEN: "tok_admin",
          FULLSEND_GITHUB_APP_ID: "6129911",
        },
        httpRequest: fakeWriteFail.httpRequest,
        ghAuthToken: () => null,
        stdoutWrite: (s) => {
          outWriteFail += s;
        },
        stderrWrite: (s) => {
          errWriteFail += s;
        },
      });
      expect(codeWriteFail).toBe(1);
      expect(fakeWriteFail.calls.filter((c) => c.method === "POST")).toHaveLength(1);
      expect(existsSync(unwritableConfigPath)).toBe(false);
      expect(outWriteFail).toBe("");
      expect(errWriteFail).toBe(
        `fullsend lock-repo: ruleset 'fullsend-lock' (id 888001) was created on fixture-org/widget, but failed to write '${unwritableConfigPath}' (Unable to create parent directory for driver config at '${unwritableConfigPath}': ${expectedMkdirErr}). Add 'fixture-org/widget' to \`lockedRepos\` in '${unwritableConfigPath}' manually.\n`,
      );
    });
  });
});

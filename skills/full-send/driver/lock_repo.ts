import { addLockedRepoToDriverConfig, loadDriverConfig } from "./config.ts";
import {
  type AgentTokenResolver,
  buildL1RulesetPayload,
  type GhAuthTokenFn,
  GitHubRestError,
  githubRestJsonRequest,
  getResponseHeader,
  type HttpRequestFn,
  L1_RULESET_NAME,
  parseNextLinkUrl,
  parseNumericAppId,
  resolveAgentGitHubToken,
  resolveGitHubApiBaseUrl,
} from "./github_rest.ts";

const MAX_RULES_PAGES = 100;
const OWNER_SLUG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;
const REPO_NAME_PATTERN = /^[A-Za-z0-9._-]+$/u;

export interface LockRepoOptions {
  readonly repoSlug: string;
  readonly env?: Record<string, string | undefined>;
  readonly httpRequest?: HttpRequestFn;
  readonly agentTokenResolver?: AgentTokenResolver;
  readonly ghAuthToken?: GhAuthTokenFn;
  readonly stdoutWrite?: (chunk: string) => void;
  readonly stderrWrite?: (chunk: string) => void;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function formatErrorDetail(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function parseLockRepoSlug(repoSlug: string): { readonly owner: string; readonly repo: string } | null {
  const slashIndex = repoSlug.indexOf("/");
  if (slashIndex <= 0 || slashIndex !== repoSlug.lastIndexOf("/")) return null;
  const owner = repoSlug.slice(0, slashIndex);
  const repo = repoSlug.slice(slashIndex + 1);
  if (!OWNER_SLUG_PATTERN.test(owner) || !REPO_NAME_PATTERN.test(repo)) return null;
  if (repo === "." || repo === "..") return null;
  return { owner, repo };
}

export async function runLockRepo(opts: LockRepoOptions): Promise<number> {
  const env = opts.env ?? process.env;
  const stdoutWrite = opts.stdoutWrite ?? ((chunk: string) => process.stdout.write(chunk));
  const stderrWrite = opts.stderrWrite ?? ((chunk: string) => process.stderr.write(chunk));
  const repoSlug = opts.repoSlug;

  // 1. Validate positional <owner/repo> slug.
  const parsedSlug = parseLockRepoSlug(repoSlug);
  if (!parsedSlug) {
    stderrWrite(`fullsend lock-repo: invalid repository slug '${repoSlug}'; expected '<owner/repo>'.\n`);
    return 1;
  }

  // 2. Load and validate driver config before any GitHub request.
  let driverConfig;
  try {
    driverConfig = loadDriverConfig(env);
  } catch (err) {
    stderrWrite(`fullsend lock-repo: ${formatErrorDetail(err)}\n`);
    return 1;
  }

  // 3. Resolve GitHub token (GH_TOKEN -> GITHUB_TOKEN -> <gh> auth token).
  let token: string | null;
  try {
    const resolved = opts.agentTokenResolver
      ? await opts.agentTokenResolver(env)
      : resolveAgentGitHubToken(env, opts.ghAuthToken);
    token = resolved?.trim() || null;
  } catch (err) {
    stderrWrite(`fullsend lock-repo: failed to resolve GitHub token: ${formatErrorDetail(err)}\n`);
    return 1;
  }
  if (!token) {
    stderrWrite(
      "fullsend lock-repo: no GitHub token available (checked GH_TOKEN, GITHUB_TOKEN, and `gh auth token`).\n",
    );
    return 1;
  }

  // 4. Validate effective GitHub App ID (FULLSEND_GITHUB_APP_ID overrides githubApp.appId).
  const numericAppId = parseNumericAppId(driverConfig.githubApp?.appId);
  if (numericAppId === null) {
    stderrWrite(
      `fullsend lock-repo: GitHub App ID must be a positive numeric integer (set \`githubApp.appId\` in '${driverConfig.configPath}' or \`FULLSEND_GITHUB_APP_ID\`; observed: ${JSON.stringify(driverConfig.githubApp?.appId ?? null)}).\n`,
    );
    return 1;
  }

  // 5. Resolve and validate GitHub API base URL.
  const apiBaseUrl = resolveGitHubApiBaseUrl(env);
  let apiOrigin: string;
  try {
    apiOrigin = new URL(apiBaseUrl).origin;
  } catch {
    stderrWrite(`fullsend lock-repo: FULLSEND_GITHUB_API_URL ('${apiBaseUrl}') is not a valid URL.\n`);
    return 1;
  }

  const rulesetPayload = buildL1RulesetPayload(numericAppId);
  const encodedRepoPath = `${encodeURIComponent(parsedSlug.owner)}/${encodeURIComponent(parsedSlug.repo)}`;

  // 6. Read GET /repos/{o}/{r} before any write.
  const repoUrl = `${apiBaseUrl}/repos/${encodedRepoPath}`;
  let repoData: unknown;
  try {
    const res = await githubRestJsonRequest({
      url: repoUrl,
      token,
      httpRequest: opts.httpRequest,
    });
    repoData = res.data;
  } catch (err) {
    const detail = err instanceof GitHubRestError ? err.message : formatErrorDetail(err);
    stderrWrite(`fullsend lock-repo: failed to read repository ${repoSlug} (${detail}).\n`);
    return 1;
  }

  if (!isPlainObject(repoData)) {
    stderrWrite(`fullsend lock-repo: GitHub repository response for ${repoSlug} was not a JSON object.\n`);
    return 1;
  }

  const isAdmin = isPlainObject(repoData.permissions) && repoData.permissions.admin === true;

  // 7. Non-admin path (print-only): zero writes, config untouched, exit 0.
  if (!isAdmin) {
    const prettyRuleset = JSON.stringify(rulesetPayload, null, 2);
    stdoutWrite(
      [
        `Token does not have admin permission on ${repoSlug}; nothing was changed on GitHub or in '${driverConfig.configPath}'.`,
        "",
        "L1 ruleset JSON:",
        prettyRuleset,
        "",
        "Manual steps:",
        `1. Using a GitHub admin credential (e.g. an admin GH_TOKEN), create the branch ruleset above on ${repoSlug} (POST /repos/${repoSlug}/rulesets).`,
        `2. Add "${repoSlug}" to \`lockedRepos\` in '${driverConfig.configPath}'.`,
        "",
      ].join("\n"),
    );
    return 0;
  }

  // 8. Admin path: validate default_branch and read all pages of branch rules.
  const rawDefaultBranch = repoData.default_branch;
  if (typeof rawDefaultBranch !== "string" || !rawDefaultBranch.trim()) {
    stderrWrite(`fullsend lock-repo: GitHub repository metadata for ${repoSlug} did not include a valid \`default_branch\`.\n`);
    return 1;
  }
  const defaultBranch = rawDefaultBranch.trim();

  let hasUpdateRule = false;
  const updateRulesetIds = new Set<number>();
  const visitedUrls = new Set<string>();
  let nextRulesUrl: string | null = `${apiBaseUrl}/repos/${encodedRepoPath}/rules/branches/${encodeURIComponent(defaultBranch)}?per_page=100`;

  while (nextRulesUrl !== null) {
    if (visitedUrls.has(nextRulesUrl) || visitedUrls.size >= MAX_RULES_PAGES) {
      stderrWrite(
        `fullsend lock-repo: detected a pagination loop while reading branch rules for '${defaultBranch}' on ${repoSlug} at '${nextRulesUrl}'.\n`,
      );
      return 1;
    }
    visitedUrls.add(nextRulesUrl);

    let rulesRes;
    try {
      rulesRes = await githubRestJsonRequest({
        url: nextRulesUrl,
        token,
        httpRequest: opts.httpRequest,
      });
    } catch (err) {
      const detail = err instanceof GitHubRestError ? err.message : formatErrorDetail(err);
      stderrWrite(`fullsend lock-repo: failed to read branch rules for '${defaultBranch}' on ${repoSlug} (${detail}).\n`);
      return 1;
    }

    if (!Array.isArray(rulesRes.data)) {
      stderrWrite(
        `fullsend lock-repo: GitHub branch rules response for '${defaultBranch}' on ${repoSlug} was not a JSON array.\n`,
      );
      return 1;
    }

    for (const rule of rulesRes.data) {
      if (!isPlainObject(rule) || rule.type !== "update") continue;
      hasUpdateRule = true;
      if (typeof rule.ruleset_id === "number" && Number.isInteger(rule.ruleset_id) && rule.ruleset_id > 0) {
        updateRulesetIds.add(rule.ruleset_id);
      }
    }

    const linkHeader = getResponseHeader(rulesRes.headers, "link");
    const parsedNext = parseNextLinkUrl(linkHeader, nextRulesUrl);
    if (parsedNext !== null) {
      let parsedNextOrigin: string;
      try {
        parsedNextOrigin = new URL(parsedNext).origin;
      } catch {
        stderrWrite(
          `fullsend lock-repo: GitHub returned an invalid Link rel="next" URL ('${parsedNext}') while paging branch rules for ${repoSlug}.\n`,
        );
        return 1;
      }
      if (parsedNextOrigin !== apiOrigin) {
        stderrWrite(
          `fullsend lock-repo: GitHub returned a cross-origin Link rel="next" URL ('${parsedNext}') while paging branch rules for ${repoSlug}.\n`,
        );
        return 1;
      }
    }
    nextRulesUrl = parsedNext;
  }

  // 9a. Existing update rule: skip POST, report ruleset id(s), then update lockedRepos.
  if (hasUpdateRule) {
    const existingIds = [...updateRulesetIds];
    const idSummary =
      existingIds.length > 0 ? `ruleset id ${existingIds.join(", ")}` : "an existing ruleset (unknown id)";

    let configResult;
    try {
      configResult = addLockedRepoToDriverConfig(repoSlug, env);
    } catch (err) {
      stderrWrite(
        `fullsend lock-repo: default branch '${defaultBranch}' on ${repoSlug} already has an update rule (${idSummary}; no new ruleset created), but failed to update \`lockedRepos\` in '${driverConfig.configPath}': ${formatErrorDetail(err)}. Add '${repoSlug}' to \`lockedRepos\` manually.\n`,
      );
      return 1;
    }

    const configLine = configResult.added
      ? `Added '${repoSlug}' to \`lockedRepos\` in '${configResult.configPath}'.`
      : `'${repoSlug}' is already in \`lockedRepos\` in '${configResult.configPath}'.`;
    stdoutWrite(
      `Default branch '${defaultBranch}' on ${repoSlug} already has an update rule (${idSummary}); skipped creating a second ruleset.\n${configLine}\n`,
    );
    return 0;
  }

  // 9b. No existing update rule: create ruleset first, then update lockedRepos.
  const rulesetsUrl = `${apiBaseUrl}/repos/${encodedRepoPath}/rulesets`;
  let createdRulesetId: number | null = null;
  try {
    const postRes = await githubRestJsonRequest({
      url: rulesetsUrl,
      method: "POST",
      token,
      body: rulesetPayload,
      httpRequest: opts.httpRequest,
    });
    if (isPlainObject(postRes.data) && typeof postRes.data.id === "number" && Number.isInteger(postRes.data.id)) {
      createdRulesetId = postRes.data.id;
    }
  } catch (err) {
    const detail = err instanceof GitHubRestError ? err.message : formatErrorDetail(err);
    stderrWrite(
      `fullsend lock-repo: failed to create ruleset '${L1_RULESET_NAME}' on ${repoSlug} (${detail}); driver config at '${driverConfig.configPath}' was left untouched.\n`,
    );
    return 1;
  }

  const createdIdText = createdRulesetId !== null ? ` (id ${createdRulesetId})` : "";
  let configResult;
  try {
    configResult = addLockedRepoToDriverConfig(repoSlug, env);
  } catch (err) {
    stderrWrite(
      `fullsend lock-repo: ruleset '${L1_RULESET_NAME}'${createdIdText} was created on ${repoSlug}, but failed to write '${driverConfig.configPath}' (${formatErrorDetail(err)}). Add '${repoSlug}' to \`lockedRepos\` in '${driverConfig.configPath}' manually.\n`,
    );
    return 1;
  }

  const configLine = configResult.added
    ? `Added '${repoSlug}' to \`lockedRepos\` in '${configResult.configPath}'.`
    : `'${repoSlug}' is already in \`lockedRepos\` in '${configResult.configPath}'.`;
  stdoutWrite(`Created ruleset '${L1_RULESET_NAME}'${createdIdText} on ${repoSlug}.\n${configLine}\n`);
  return 0;
}

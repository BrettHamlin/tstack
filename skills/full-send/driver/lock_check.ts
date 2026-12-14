import { isRepoLocked, loadDriverConfig } from "./config.ts";
import { DriverGitHubAppTokenProvider, GitHubAppAuthError, type GitHubAppTokenProvider } from "./github_app.ts";
import {
  type AgentTokenResolver,
  type GhAuthTokenFn,
  GitHubRestError,
  githubRestJsonRequest,
  getResponseHeader,
  type HttpRequestFn,
  L1_ADMIN_BYPASS_ACTOR,
  L1_APP_BYPASS_ACTOR_TYPE,
  L1_APP_BYPASS_MODE,
  matchesL1BypassActorsAllowlist,
  parseNextLinkUrl,
  parseNumericAppId,
  resolveAgentGitHubToken,
  resolveGitHubApiBaseUrl,
} from "./github_rest.ts";
import { resolveRepoSlugFromGit } from "./issue.ts";
import { resolveGitTopLevel } from "./journal.ts";

export const UNLOCKED_REPO_LOCKED_PHRASE = "this repo is locked on GitHub; add it to `lockedRepos`";

const MAX_RULES_PAGES = 100;

export interface StartLockCheckOptions {
  readonly cliRepo?: string;
  readonly repoRoot?: string;
  readonly env?: Record<string, string | undefined>;
  readonly httpRequest?: HttpRequestFn;
  readonly agentTokenResolver?: AgentTokenResolver;
  readonly ghAuthToken?: GhAuthTokenFn;
  readonly appTokenProvider?: GitHubAppTokenProvider;
}

/**
 * Set on an L3 refusal only when the ruleset was read successfully with both tokens and the refusal is
 * caused by its bypass policy (agent can bypass, or the C7 `bypass_actors` allowlist does not match).
 * Lookup, authentication, and transport failures never carry it.
 */
export interface StartLockCheckBypassPolicyRefusal {
  readonly kind: "agent_can_bypass" | "bypass_actors_mismatch";
  readonly rulesetId: number;
}

export type StartLockCheckResult =
  | {
      readonly ok: true;
      readonly repoSlug: string;
      readonly locked: boolean;
      readonly defaultBranch: string;
    }
  | {
      readonly ok: false;
      readonly question: string;
      readonly bypassPolicyRefusal?: StartLockCheckBypassPolicyRefusal;
    };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function resolveTargetRepoSlug(opts: {
  readonly cliRepo?: string;
  readonly repoRoot?: string;
  readonly env?: Record<string, string | undefined>;
}): string {
  const env = opts.env ?? process.env;
  const fromCli = opts.cliRepo?.trim();
  if (fromCli) return fromCli;
  const fromEnv = env.FULLSEND_REPO?.trim();
  if (fromEnv) return fromEnv;
  const repoRoot = resolveGitTopLevel(opts.repoRoot?.trim() || process.cwd());
  return resolveRepoSlugFromGit(repoRoot);
}

function splitRepoSlug(repoSlug: string): { readonly owner: string; readonly repo: string } | null {
  const parts = repoSlug.split("/");
  if (parts.length !== 2) return null;
  const [owner, repo] = parts as [string, string];
  if (!owner || !repo || /\s/u.test(owner) || /\s/u.test(repo)) return null;
  return { owner, repo };
}

function formatErrorDetail(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export async function runStartLockCheck(opts: StartLockCheckOptions): Promise<StartLockCheckResult> {
  const env = opts.env ?? process.env;

  // 1. Validate driver config first (fail closed on invalid JSON or invalid shape).
  let driverConfig;
  try {
    driverConfig = loadDriverConfig(env);
  } catch (err) {
    return {
      ok: false,
      question: `Cannot start full-send because the driver config is invalid: ${formatErrorDetail(err)} Fix the driver config file and re-run \`fullsend start\`.`,
    };
  }

  // 2. Resolve target repo using the same precedence as initializeRun (--repo, FULLSEND_REPO, git origin).
  let repoSlug: string;
  try {
    repoSlug = resolveTargetRepoSlug({
      cliRepo: opts.cliRepo,
      repoRoot: opts.repoRoot,
      env,
    });
  } catch (err) {
    return {
      ok: false,
      question: `Cannot start full-send because the target GitHub repository could not be resolved: ${formatErrorDetail(err)} Pass \`--repo <owner/repo>\` or configure the git \`origin\` remote, then re-run \`fullsend start\`.`,
    };
  }

  const parsedSlug = splitRepoSlug(repoSlug);
  if (!parsedSlug) {
    return {
      ok: false,
      question: `Cannot start full-send because target repo '${repoSlug}' is not a valid 'owner/repo' slug. Pass \`--repo <owner/repo>\` and re-run \`fullsend start\`.`,
    };
  }

  // 3. Resolve agent GitHub token (GH_TOKEN -> GITHUB_TOKEN -> <gh> auth token; injectable).
  let agentToken: string | null;
  try {
    const resolved = opts.agentTokenResolver
      ? await opts.agentTokenResolver(env)
      : resolveAgentGitHubToken(env, opts.ghAuthToken);
    agentToken = resolved?.trim() || null;
  } catch (err) {
    return {
      ok: false,
      question: `Cannot start full-send for ${repoSlug} because resolving the agent GitHub token failed: ${formatErrorDetail(err)} Authenticate \`gh\` or set \`GH_TOKEN\` and re-run \`fullsend start\`.`,
    };
  }
  if (!agentToken) {
    return {
      ok: false,
      question: `Cannot start full-send for ${repoSlug}: no agent GitHub token is available (checked \`GH_TOKEN\`, \`GITHUB_TOKEN\`, and \`gh auth token\`). Authenticate the non-admin agent GitHub account and re-run \`fullsend start\`.`,
    };
  }

  // 4. Resolve API base URL.
  const apiBaseUrl = resolveGitHubApiBaseUrl(env);
  let apiOrigin: string;
  try {
    apiOrigin = new URL(apiBaseUrl).origin;
  } catch {
    return {
      ok: false,
      question: `Cannot start full-send for ${repoSlug}: FULLSEND_GITHUB_API_URL ('${apiBaseUrl}') is not a valid URL. Fix FULLSEND_GITHUB_API_URL and re-run \`fullsend start\`.`,
    };
  }

  const encodedRepoPath = `${encodeURIComponent(parsedSlug.owner)}/${encodeURIComponent(parsedSlug.repo)}`;

  // 5. Every repo (locked or not): GET /repos/{o}/{r} with agent token; permissions.admin must be strictly false.
  const repoUrl = `${apiBaseUrl}/repos/${encodedRepoPath}`;
  let repoData: unknown;
  try {
    const res = await githubRestJsonRequest({
      url: repoUrl,
      token: agentToken,
      httpRequest: opts.httpRequest,
    });
    repoData = res.data;
  } catch (err) {
    const detail = err instanceof GitHubRestError ? err.message : formatErrorDetail(err);
    return {
      ok: false,
      question: `Cannot start full-send for ${repoSlug}: failed to inspect repository permissions via GitHub API (${detail}). Verify GitHub connectivity and token access, then re-run \`fullsend start\`.`,
    };
  }

  if (!isPlainObject(repoData)) {
    return {
      ok: false,
      question: `Cannot start full-send for ${repoSlug}: GitHub repository metadata response was not a JSON object. Verify GitHub API configuration and re-run \`fullsend start\`.`,
    };
  }

  const permissions = repoData.permissions;
  if (!isPlainObject(permissions) || permissions.admin !== false) {
    const observed = isPlainObject(permissions) && "admin" in permissions ? JSON.stringify(permissions.admin) : "missing";
    return {
      ok: false,
      question: `Cannot start full-send for ${repoSlug}: the agent GitHub token must have \`permissions.admin == false\` (observed: ${observed}). Switch to the non-admin agent token and re-run \`fullsend start\`.`,
    };
  }

  const rawDefaultBranch = repoData.default_branch;
  if (typeof rawDefaultBranch !== "string" || !rawDefaultBranch.trim()) {
    return {
      ok: false,
      question: `Cannot start full-send for ${repoSlug}: GitHub repository metadata did not include a valid \`default_branch\`. Verify repository settings and re-run \`fullsend start\`.`,
    };
  }
  const defaultBranch = rawDefaultBranch.trim();

  // 6. Every repo: GET /repos/{o}/{r}/rules/branches/{default} with agent token, following Link rel="next" pages.
  let hasUpdateRule = false;
  let hasInvalidUpdateRulesetId = false;
  const updateRulesetIds = new Set<number>();
  const visitedUrls = new Set<string>();
  let nextRulesUrl: string | null = `${apiBaseUrl}/repos/${encodedRepoPath}/rules/branches/${encodeURIComponent(defaultBranch)}?per_page=100`;

  while (nextRulesUrl !== null) {
    if (visitedUrls.has(nextRulesUrl) || visitedUrls.size >= MAX_RULES_PAGES) {
      return {
        ok: false,
        question: `Cannot start full-send for ${repoSlug}: detected a pagination loop while reading branch rules for '${defaultBranch}' at '${nextRulesUrl}'. Verify the GitHub API endpoint and re-run \`fullsend start\`.`,
      };
    }
    visitedUrls.add(nextRulesUrl);

    let rulesRes;
    try {
      rulesRes = await githubRestJsonRequest({
        url: nextRulesUrl,
        token: agentToken,
        httpRequest: opts.httpRequest,
      });
    } catch (err) {
      const detail = err instanceof GitHubRestError ? err.message : formatErrorDetail(err);
      return {
        ok: false,
        question: `Cannot start full-send for ${repoSlug}: failed to read branch rules for '${defaultBranch}' (${detail}). Verify GitHub API access and re-run \`fullsend start\`.`,
      };
    }

    if (!Array.isArray(rulesRes.data)) {
      return {
        ok: false,
        question: `Cannot start full-send for ${repoSlug}: GitHub branch rules response for '${defaultBranch}' was not a JSON array. Verify GitHub API responses and re-run \`fullsend start\`.`,
      };
    }

    for (const rule of rulesRes.data) {
      if (!isPlainObject(rule) || rule.type !== "update") continue;
      hasUpdateRule = true;
      if (typeof rule.ruleset_id === "number" && Number.isInteger(rule.ruleset_id) && rule.ruleset_id > 0) {
        updateRulesetIds.add(rule.ruleset_id);
      } else {
        hasInvalidUpdateRulesetId = true;
      }
    }

    const linkHeader = getResponseHeader(rulesRes.headers, "link");
    const parsedNext = parseNextLinkUrl(linkHeader, nextRulesUrl);
    if (parsedNext !== null) {
      let parsedNextOrigin: string;
      try {
        parsedNextOrigin = new URL(parsedNext).origin;
      } catch {
        return {
          ok: false,
          question: `Cannot start full-send for ${repoSlug}: GitHub returned an invalid Link rel="next" URL ('${parsedNext}') while paging branch rules. Verify the GitHub API endpoint and re-run \`fullsend start\`.`,
        };
      }
      if (parsedNextOrigin !== apiOrigin) {
        return {
          ok: false,
          question: `Cannot start full-send for ${repoSlug}: GitHub returned a cross-origin Link rel="next" URL ('${parsedNext}') while paging branch rules. Verify the GitHub API endpoint and re-run \`fullsend start\`.`,
        };
      }
    }
    nextRulesUrl = parsedNext;
  }

  const locked = isRepoLocked(driverConfig, repoSlug);

  // 7. Repo NOT in lockedRepos: refuse if any update rule exists; otherwise pass without App credentials.
  if (!locked) {
    if (hasUpdateRule) {
      return {
        ok: false,
        question: `Cannot start full-send for ${repoSlug}: ${UNLOCKED_REPO_LOCKED_PHRASE} in '${driverConfig.configPath}' (and ensure \`githubApp\` credentials are configured), then re-run \`fullsend start\`.`,
      };
    }
    return {
      ok: true,
      repoSlug,
      locked: false,
      defaultBranch,
    };
  }

  // 8. Repo IN lockedRepos (C1 as amended by C7):
  if (!hasUpdateRule || updateRulesetIds.size === 0) {
    return {
      ok: false,
      question: `Cannot start full-send for locked repo ${repoSlug}: default branch '${defaultBranch}' has no \`update\` rule on GitHub. Create and activate the L1 update ruleset for '${defaultBranch}' (or remove '${repoSlug}' from \`lockedRepos\` in '${driverConfig.configPath}') and re-run \`fullsend start\`.`,
    };
  }

  if (hasInvalidUpdateRulesetId) {
    return {
      ok: false,
      question: `Cannot start full-send for locked repo ${repoSlug}: GitHub returned an \`update\` rule on '${defaultBranch}' without a valid numeric \`ruleset_id\`. Verify the repository's branch rulesets on GitHub and re-run \`fullsend start\`.`,
    };
  }

  // Obtain GitHub App installation token.
  let appToken: string;
  try {
    const provider =
      opts.appTokenProvider ??
      new DriverGitHubAppTokenProvider({
        app: driverConfig.githubApp,
        apiBaseUrl,
        httpRequest: opts.httpRequest,
      });
    const minted = (await provider.getInstallationToken()).trim();
    if (!minted) {
      throw new GitHubAppAuthError("GitHub App installation token provider returned an empty token.");
    }
    appToken = minted;
  } catch (err) {
    return {
      ok: false,
      question: `Cannot start full-send for locked repo ${repoSlug}: ${formatErrorDetail(err)} Configure valid GitHub App credentials in '${driverConfig.configPath}' (or \`FULLSEND_GITHUB_APP_*\` environment variables) and re-run \`fullsend start\`.`,
    };
  }

  // Verify every unique update ruleset with both the App token and the agent token.
  for (const rulesetId of updateRulesetIds) {
    const rulesetUrl = `${apiBaseUrl}/repos/${encodedRepoPath}/rulesets/${rulesetId}`;

    let appRulesetData: unknown;
    try {
      const res = await githubRestJsonRequest({
        url: rulesetUrl,
        token: appToken,
        httpRequest: opts.httpRequest,
      });
      appRulesetData = res.data;
    } catch (err) {
      const detail = err instanceof GitHubRestError ? err.message : formatErrorDetail(err);
      return {
        ok: false,
        question: `Cannot start full-send for locked repo ${repoSlug}: failed to read ruleset ${rulesetId} with the GitHub App token (${detail}). Ensure the App is installed with \`administration: read\` and re-run \`fullsend start\`.`,
      };
    }

    if (!isPlainObject(appRulesetData)) {
      return {
        ok: false,
        question: `Cannot start full-send for locked repo ${repoSlug}: App-token response for ruleset ${rulesetId} was not a JSON object. Verify GitHub API configuration and re-run \`fullsend start\`.`,
      };
    }

    let agentRulesetData: unknown;
    try {
      const res = await githubRestJsonRequest({
        url: rulesetUrl,
        token: agentToken,
        httpRequest: opts.httpRequest,
      });
      agentRulesetData = res.data;
    } catch (err) {
      const detail = err instanceof GitHubRestError ? err.message : formatErrorDetail(err);
      return {
        ok: false,
        question: `Cannot start full-send for locked repo ${repoSlug}: failed to read ruleset ${rulesetId} with the agent GitHub token (${detail}). Verify agent token access to repository rulesets and re-run \`fullsend start\`.`,
      };
    }

    if (!isPlainObject(agentRulesetData)) {
      return {
        ok: false,
        question: `Cannot start full-send for locked repo ${repoSlug}: agent-token response for ruleset ${rulesetId} was not a JSON object. Verify GitHub API configuration and re-run \`fullsend start\`.`,
      };
    }

    if (appRulesetData.enforcement !== "active") {
      const observed = "enforcement" in appRulesetData ? JSON.stringify(appRulesetData.enforcement) : "missing";
      return {
        ok: false,
        question: `Cannot start full-send for locked repo ${repoSlug}: ruleset ${rulesetId} must have \`enforcement == "active"\` (observed: ${observed}). Activate ruleset ${rulesetId} on GitHub and re-run \`fullsend start\`.`,
      };
    }

    if (appRulesetData.current_user_can_bypass !== "always") {
      const observed =
        "current_user_can_bypass" in appRulesetData ? JSON.stringify(appRulesetData.current_user_can_bypass) : "missing";
      return {
        ok: false,
        question: `Cannot start full-send for locked repo ${repoSlug}: GitHub App token must have \`current_user_can_bypass == "always"\` on ruleset ${rulesetId} (observed: ${observed}). Add the configured GitHub App as an \`always\` bypass actor on ruleset ${rulesetId} and re-run \`fullsend start\`.`,
      };
    }

    if (agentRulesetData.current_user_can_bypass !== "never") {
      const observed =
        "current_user_can_bypass" in agentRulesetData ? JSON.stringify(agentRulesetData.current_user_can_bypass) : "missing";
      return {
        ok: false,
        question: `Cannot start full-send for locked repo ${repoSlug}: agent GitHub token must have \`current_user_can_bypass == "never"\` on ruleset ${rulesetId} (observed: ${observed}). Remove bypass permissions covering the agent account from ruleset ${rulesetId} and re-run \`fullsend start\`.`,
        bypassPolicyRefusal: { kind: "agent_can_bypass", rulesetId },
      };
    }

    // C7: Run the bypass_actors allowlist check only when the field is present in the App-token response.
    if ("bypass_actors" in appRulesetData && appRulesetData.bypass_actors !== undefined) {
      const numericAppId = parseNumericAppId(driverConfig.githubApp?.appId);
      if (numericAppId === null) {
        return {
          ok: false,
          question: `Cannot start full-send for locked repo ${repoSlug}: \`githubApp.appId\` must be a positive integer to verify \`bypass_actors\` on ruleset ${rulesetId} (observed: ${JSON.stringify(driverConfig.githubApp?.appId ?? null)}). Set a numeric \`githubApp.appId\` in '${driverConfig.configPath}' (or \`FULLSEND_GITHUB_APP_ID\`) and re-run \`fullsend start\`.`,
        };
      }
      if (!matchesL1BypassActorsAllowlist(appRulesetData.bypass_actors, numericAppId)) {
        return {
          ok: false,
          question: `Cannot start full-send for locked repo ${repoSlug}: ruleset ${rulesetId} \`bypass_actors\` must contain exactly the configured App (${L1_APP_BYPASS_ACTOR_TYPE} id=${numericAppId}, mode=${L1_APP_BYPASS_MODE}) and Repository admin (${L1_ADMIN_BYPASS_ACTOR.actor_type} id=${L1_ADMIN_BYPASS_ACTOR.actor_id}, mode=${L1_ADMIN_BYPASS_ACTOR.bypass_mode}) with no extras. Update ruleset ${rulesetId} on GitHub and re-run \`fullsend start\`.`,
          bypassPolicyRefusal: { kind: "bypass_actors_mismatch", rulesetId },
        };
      }
    }
  }

  return {
    ok: true,
    repoSlug,
    locked: true,
    defaultBranch,
  };
}

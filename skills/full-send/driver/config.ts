import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { type StopOutcome, TO_STOP_OUTCOME } from "./stop.ts";

export interface GitHubAppConfig {
  readonly appId?: string;
  readonly installationId?: string;
  readonly privateKeyPath?: string;
}

export interface DriverConfig {
  readonly configPath: string;
  readonly lockedRepos: ReadonlyArray<string>;
  readonly githubApp?: GitHubAppConfig;
}

export class DriverConfigError extends Error {
  readonly configPath: string;
  constructor(message: string, configPath: string) {
    super(message);
    this.name = "DriverConfigError";
    this.configPath = configPath;
  }

  [TO_STOP_OUTCOME](stage: Parameters<NonNullable<StopOutcome["stage"] extends never ? never : (s: any) => StopOutcome>>[0]): StopOutcome {
    return {
      stage,
      stopReason: "locked_app_config_invalid",
      question: `${this.message} Fix the driver config and run \`fullsend resume <run-id>\`.`,
    };
  }
}

export function resolveDriverConfigPath(env: Record<string, string | undefined> = process.env): string {
  const override = env.FULLSEND_CONFIG_PATH?.trim();
  if (override) return override;
  const home = env.HOME?.trim() || homedir();
  return join(home, ".config", "tstack-fullsend", "config.json");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseOptionalStringField(
  obj: Record<string, unknown>,
  field: string,
  configPath: string,
): string | undefined {
  if (!(field in obj) || obj[field] === undefined) return undefined;
  const val = obj[field];
  if (typeof val !== "string" || !val.trim()) {
    throw new DriverConfigError(
      `Invalid driver config at '${configPath}': githubApp.${field} must be a non-empty string.`,
      configPath,
    );
  }
  return val.trim();
}

interface ParsedDriverConfigFile {
  readonly rawObj: Record<string, unknown>;
  readonly rawLockedRepos: string[];
  readonly lockedRepos: string[];
  readonly fileApp?: GitHubAppConfig;
}

function readAndValidateDriverConfigFile(configPath: string): ParsedDriverConfigFile {
  let rawText: string;
  try {
    rawText = readFileSync(configPath, "utf8");
  } catch (err) {
    throw new DriverConfigError(
      `Unable to read driver config at '${configPath}': ${err instanceof Error ? err.message : String(err)}`,
      configPath,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new DriverConfigError(
      `Invalid JSON in driver config at '${configPath}': ${err instanceof Error ? err.message : String(err)}`,
      configPath,
    );
  }

  if (!isPlainObject(parsed)) {
    throw new DriverConfigError(
      `Invalid driver config at '${configPath}': root value must be a JSON object.`,
      configPath,
    );
  }

  const rawLockedRepos: string[] = [];
  const lockedRepos: string[] = [];
  if ("lockedRepos" in parsed && parsed.lockedRepos !== undefined) {
    if (!Array.isArray(parsed.lockedRepos)) {
      throw new DriverConfigError(
        `Invalid driver config at '${configPath}': 'lockedRepos' must be an array of "owner/repo" strings.`,
        configPath,
      );
    }
    for (const entry of parsed.lockedRepos) {
      if (typeof entry !== "string" || !entry.trim()) {
        throw new DriverConfigError(
          `Invalid driver config at '${configPath}': every entry in 'lockedRepos' must be a non-empty string.`,
          configPath,
        );
      }
      rawLockedRepos.push(entry);
      lockedRepos.push(entry.trim());
    }
  }

  let fileApp: GitHubAppConfig | undefined;
  if ("githubApp" in parsed && parsed.githubApp !== undefined) {
    if (!isPlainObject(parsed.githubApp)) {
      throw new DriverConfigError(
        `Invalid driver config at '${configPath}': 'githubApp' must be a JSON object.`,
        configPath,
      );
    }
    const appId = parseOptionalStringField(parsed.githubApp, "appId", configPath);
    const installationId = parseOptionalStringField(parsed.githubApp, "installationId", configPath);
    const privateKeyPath = parseOptionalStringField(parsed.githubApp, "privateKeyPath", configPath);
    if (appId !== undefined || installationId !== undefined || privateKeyPath !== undefined) {
      fileApp = {
        ...(appId !== undefined ? { appId } : {}),
        ...(installationId !== undefined ? { installationId } : {}),
        ...(privateKeyPath !== undefined ? { privateKeyPath } : {}),
      };
    }
  }

  return {
    rawObj: parsed,
    rawLockedRepos,
    lockedRepos,
    ...(fileApp ? { fileApp } : {}),
  };
}

export function loadDriverConfig(env: Record<string, string | undefined> = process.env): DriverConfig {
  const configPath = resolveDriverConfigPath(env);
  let lockedRepos: string[] = [];
  let fileApp: GitHubAppConfig | undefined;

  if (existsSync(configPath)) {
    const parsed = readAndValidateDriverConfigFile(configPath);
    lockedRepos = parsed.lockedRepos;
    fileApp = parsed.fileApp;
  }

  const envAppId = env.FULLSEND_GITHUB_APP_ID?.trim() || undefined;
  const envInstallationId = env.FULLSEND_GITHUB_APP_INSTALLATION_ID?.trim() || undefined;
  const envPrivateKeyPath = env.FULLSEND_GITHUB_APP_PRIVATE_KEY_PATH?.trim() || undefined;

  const mergedAppId = envAppId ?? fileApp?.appId;
  const mergedInstallationId = envInstallationId ?? fileApp?.installationId;
  const mergedPrivateKeyPath = envPrivateKeyPath ?? fileApp?.privateKeyPath;

  const githubApp: GitHubAppConfig | undefined =
    mergedAppId !== undefined || mergedInstallationId !== undefined || mergedPrivateKeyPath !== undefined
      ? {
          ...(mergedAppId !== undefined ? { appId: mergedAppId } : {}),
          ...(mergedInstallationId !== undefined ? { installationId: mergedInstallationId } : {}),
          ...(mergedPrivateKeyPath !== undefined ? { privateKeyPath: mergedPrivateKeyPath } : {}),
        }
      : undefined;

  return {
    configPath,
    lockedRepos,
    ...(githubApp ? { githubApp } : {}),
  };
}

export interface AddLockedRepoResult {
  readonly configPath: string;
  readonly added: boolean;
  readonly lockedRepos: ReadonlyArray<string>;
}

export function addLockedRepoToDriverConfig(
  repoSlug: string,
  env: Record<string, string | undefined> = process.env,
): AddLockedRepoResult {
  const configPath = resolveDriverConfigPath(env);
  const normalizedTarget = repoSlug.trim().toLowerCase();
  if (!normalizedTarget) {
    throw new DriverConfigError("Cannot add an empty repository slug to 'lockedRepos'.", configPath);
  }

  let baseObj: Record<string, unknown> = {};
  let existingEntries: string[] = [];
  const fileExists = existsSync(configPath);
  if (fileExists) {
    const parsed = readAndValidateDriverConfigFile(configPath);
    baseObj = parsed.rawObj;
    existingEntries = parsed.rawLockedRepos;
  }

  const alreadyPresent = existingEntries.some((entry) => entry.trim().toLowerCase() === normalizedTarget);
  if (alreadyPresent && fileExists) {
    return {
      configPath,
      added: false,
      lockedRepos: existingEntries,
    };
  }

  const nextLockedRepos = alreadyPresent ? existingEntries : [...existingEntries, repoSlug];
  const updatedObj: Record<string, unknown> = {
    ...baseObj,
    lockedRepos: nextLockedRepos,
  };

  const parentDir = dirname(configPath);
  try {
    mkdirSync(parentDir, { recursive: true });
  } catch (err) {
    throw new DriverConfigError(
      `Unable to create parent directory for driver config at '${configPath}': ${err instanceof Error ? err.message : String(err)}`,
      configPath,
    );
  }

  const serialized = `${JSON.stringify(updatedObj, null, 2)}\n`;
  const tempPath = `${configPath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  try {
    writeFileSync(tempPath, serialized, "utf8");
    renameSync(tempPath, configPath);
  } catch (err) {
    try {
      rmSync(tempPath, { force: true });
    } catch {
      // Ignore cleanup error on failed write.
    }
    throw new DriverConfigError(
      `Unable to write driver config at '${configPath}': ${err instanceof Error ? err.message : String(err)}`,
      configPath,
    );
  }

  return {
    configPath,
    added: !alreadyPresent,
    lockedRepos: nextLockedRepos,
  };
}

export function isRepoLocked(config: DriverConfig, repo: string): boolean {
  const target = repo.trim().toLowerCase();
  if (!target) return false;
  return config.lockedRepos.some((entry) => entry.trim().toLowerCase() === target);
}

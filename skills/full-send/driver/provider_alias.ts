import type { OrchestratorCapabilities } from "./t3.ts";

/**
 * Local provider aliases. When a lock role names a provider that this T3 server has disabled,
 * the driver can run the same model on another provider instance (for example the OpenRouter-backed
 * `antigravity-openrouter` instead of `antigravity`). Configured in the driver config file.
 */
export interface ProviderAlias {
  /** Provider instance to use instead. */
  readonly provider: string;
  /** Model id on the original provider -> model id on the alias provider. Missing ids keep their name. */
  readonly models?: Readonly<Record<string, string>>;
}

export type ProviderAliases = Readonly<Record<string, ProviderAlias>>;

export interface AliasChange {
  readonly role: string;
  readonly from: { readonly provider: string; readonly model: string };
  readonly to: { readonly provider: string; readonly model: string };
}

function providerUsable(capabilities: OrchestratorCapabilities, providerId: string): boolean {
  const provider = capabilities.providers.find((p) => p.providerInstanceId === providerId);
  if (!provider) return false;
  if (provider.canRunChildTask === false) return false;
  return !(provider.constraints ?? []).some((c) => /disabled/iu.test(c));
}

function modelAdvertised(capabilities: OrchestratorCapabilities, providerId: string, modelId: string): boolean {
  const provider = capabilities.providers.find((p) => p.providerInstanceId === providerId);
  const models = provider?.models ?? [];
  // An empty model list means the server did not enumerate models; validateModelSelection decides later.
  return models.length === 0 || models.some((m) => m.id === modelId);
}

/**
 * Rewrites v1 lock roles whose provider is unusable onto a configured alias provider.
 * Applies only when the original provider is disabled or absent and the alias provider is usable.
 * Returns a new parsed object; the input is not changed.
 */
export function applyProviderAliases(
  parsed: unknown,
  aliases: ProviderAliases | undefined,
  capabilities: OrchestratorCapabilities,
): { readonly parsed: unknown; readonly changes: ReadonlyArray<AliasChange> } {
  if (!aliases || Object.keys(aliases).length === 0) return { parsed, changes: [] };
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return { parsed, changes: [] };
  const obj = parsed as Record<string, unknown>;
  if (obj.version !== 1) return { parsed, changes: [] };
  const roles = obj.roles;
  if (typeof roles !== "object" || roles === null || Array.isArray(roles)) return { parsed, changes: [] };

  const changes: AliasChange[] = [];
  const nextRoles: Record<string, unknown> = {};
  for (const [roleName, rawRole] of Object.entries(roles as Record<string, unknown>)) {
    if (typeof rawRole !== "object" || rawRole === null || Array.isArray(rawRole)) {
      nextRoles[roleName] = rawRole;
      continue;
    }
    const role = rawRole as Record<string, unknown>;
    const provider = typeof role.provider === "string" ? role.provider.trim() : "";
    const model = typeof role.model === "string" ? role.model.trim() : "";
    const alias = aliases[provider];
    if (!alias || providerUsable(capabilities, provider) || !providerUsable(capabilities, alias.provider)) {
      nextRoles[roleName] = rawRole;
      continue;
    }
    const aliasModel = alias.models?.[model] ?? model;
    if (!modelAdvertised(capabilities, alias.provider, aliasModel)) {
      nextRoles[roleName] = rawRole;
      continue;
    }
    nextRoles[roleName] = { ...role, provider: alias.provider, model: aliasModel };
    changes.push({ role: roleName, from: { provider, model }, to: { provider: alias.provider, model: aliasModel } });
  }
  if (changes.length === 0) return { parsed, changes };
  return { parsed: { ...obj, roles: nextRoles }, changes };
}

export function parseProviderAliases(raw: unknown, where: string): ProviderAliases {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(`${where}: 'providerAliases' must be an object keyed by provider instance id.`);
  }
  const out: Record<string, ProviderAlias> = {};
  for (const [from, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new Error(`${where}: providerAliases.${from} must be an object.`);
    }
    const v = value as Record<string, unknown>;
    if (typeof v.provider !== "string" || !v.provider.trim()) {
      throw new Error(`${where}: providerAliases.${from}.provider must be a non-empty string.`);
    }
    let models: Record<string, string> | undefined;
    if (v.models !== undefined) {
      if (typeof v.models !== "object" || v.models === null || Array.isArray(v.models)) {
        throw new Error(`${where}: providerAliases.${from}.models must be an object.`);
      }
      models = {};
      for (const [m, target] of Object.entries(v.models as Record<string, unknown>)) {
        if (typeof target !== "string" || !target.trim()) {
          throw new Error(`${where}: providerAliases.${from}.models.${m} must be a non-empty string.`);
        }
        models[m] = target.trim();
      }
    }
    out[from.trim()] = { provider: v.provider.trim(), ...(models ? { models } : {}) };
  }
  return out;
}

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { defaultLockPath, validateLockFile } from "./lock.ts";
import { applyProviderAliases, parseProviderAliases } from "./provider_alias.ts";
import type { OrchestratorCapabilities } from "./t3.ts";

const lockRaw = (): unknown => JSON.parse(readFileSync(defaultLockPath(), "utf8"));
const aliases = parseProviderAliases(
  { antigravity: { provider: "antigravity-openrouter", models: { "gemini-4-neon": "~google/gemini-neon-latest" } } },
  "test",
);

function caps(antigravityEnabled: boolean, aliasModels: string[] = ["~google/gemini-neon-latest"]): OrchestratorCapabilities {
  return {
    providers: [
      { providerInstanceId: "codex", canRunChildTask: true, constraints: [] },
      { providerInstanceId: "claudeAgent", canRunChildTask: true, constraints: [] },
      antigravityEnabled
        ? { providerInstanceId: "antigravity", canRunChildTask: true, constraints: [] }
        : { providerInstanceId: "antigravity", canRunChildTask: false, constraints: ["Provider instance is disabled."] },
      { providerInstanceId: "antigravity-openrouter", canRunChildTask: true, constraints: [], models: aliasModels.map((id) => ({ id })) },
    ],
  };
}

describe("provider aliases", () => {
  test("rewrites only roles on the disabled provider and keeps the result valid", () => {
    const { parsed, changes } = applyProviderAliases(lockRaw(), aliases, caps(false));
    expect(changes.map((c) => c.role).sort()).toEqual(["builder", "key_writer_b"]);
    for (const c of changes) {
      expect(c.to).toEqual({ provider: "antigravity-openrouter", model: "~google/gemini-neon-latest" });
    }
    const checked = validateLockFile(parsed);
    expect(checked.ok).toBe(true);
    const roles = (parsed as { roles: Record<string, { provider: string; family: string }> }).roles;
    expect(roles.builder.family).toBe("google");
    expect(roles.reviewer.provider).toBe("codex");
  });

  test("does nothing when the original provider is enabled", () => {
    const raw = lockRaw();
    const out = applyProviderAliases(raw, aliases, caps(true));
    expect(out.changes).toEqual([]);
    expect(out.parsed).toBe(raw);
  });

  test("does nothing when the alias provider does not offer the model", () => {
    const out = applyProviderAliases(lockRaw(), aliases, caps(false, ["~google/gemini-carbon-latest"]));
    expect(out.changes).toEqual([]);
  });

  test("does nothing without aliases or for v2 locks", () => {
    expect(applyProviderAliases(lockRaw(), undefined, caps(false)).changes).toEqual([]);
    expect(applyProviderAliases({ version: 2, roles: {} }, aliases, caps(false)).changes).toEqual([]);
  });

  test("rejects malformed alias config", () => {
    expect(() => parseProviderAliases({ antigravity: { provider: "" } }, "cfg")).toThrow();
    expect(() => parseProviderAliases([], "cfg")).toThrow();
  });
});

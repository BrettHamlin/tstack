import { readFileSync } from "node:fs";
import { evaluateLockRepo, type LockRepoScenarioInput } from "./lock_repo_contract.ts";

async function main(): Promise<void> {
  const payload = JSON.parse(readFileSync(0, "utf8")) as {
    readonly cases: ReadonlyArray<{ readonly layer: string; readonly input: LockRepoScenarioInput }>;
  };
  const results = [];
  for (const c of payload.cases) {
    const value = await evaluateLockRepo(c.input);
    results.push({ ok: true, value });
  }
  console.log(JSON.stringify({ status: "ok", results }));
}

await main();

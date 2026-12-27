import { readFileSync } from "node:fs";
import { evaluateL3StartLockCheck, type L3StartLockCheckInput } from "./l3_start_lock_check.ts";

async function main(): Promise<void> {
  const payload = JSON.parse(readFileSync(0, "utf8")) as {
    readonly cases: ReadonlyArray<{ readonly layer: string; readonly input: L3StartLockCheckInput }>;
  };
  const results = [];
  for (const c of payload.cases) {
    const value = await evaluateL3StartLockCheck(c.input);
    results.push({ ok: true, value });
  }
  console.log(JSON.stringify({ status: "ok", results }));
}

await main();

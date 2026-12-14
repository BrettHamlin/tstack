import { readFileSync } from "node:fs";
import { type CanaryStep0ScenarioInput, evaluateCanaryStep0 } from "./canary_step0_contract.ts";

async function main(): Promise<void> {
  const payload = JSON.parse(readFileSync(0, "utf8")) as {
    readonly cases: ReadonlyArray<{ readonly layer: string; readonly input: CanaryStep0ScenarioInput }>;
  };
  const results = [];
  for (const c of payload.cases) {
    const value = await evaluateCanaryStep0(c.input);
    results.push({ ok: true, value });
  }
  console.log(JSON.stringify({ status: "ok", results }));
}

await main();

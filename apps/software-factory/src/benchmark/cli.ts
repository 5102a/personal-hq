import { readFileSync } from "node:fs";
import { observationFromTrial } from "./observations.js";
import { evaluateBaseline } from "./baseline.js";

try {
  const args = process.argv.slice(2);
  const trials = args[0] === "--trials";
  if (trials) args.shift();
  if ((trials && !args.length) || (!trials && args.length > 1)) {
    throw new Error("Usage: node dist/src/benchmark/cli.js [observations.json] | --trials result.json [...]");
  }
  const read = (file: string) => JSON.parse(readFileSync(file, "utf8"));
  const rows = trials ? args.flatMap(file => {
    const value = read(file);
    return (Array.isArray(value) ? value : [value]).map(observationFromTrial);
  }) : args.length ? read(args[0]!) : [];
  console.log(JSON.stringify(evaluateBaseline(rows), null, 2));
} catch (error) {
  console.error(error instanceof Error ? error.message : "Baseline evaluation failed");
  process.exitCode = 1;
}

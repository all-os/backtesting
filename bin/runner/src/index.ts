import { runFinishRunner } from "./runner.js";

runFinishRunner().catch((error: unknown) => {
  console.error("Backtest Runner stopped:", error);
  process.exitCode = 1;
});

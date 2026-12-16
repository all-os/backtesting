import { runCursorReplayRunner } from "./replay-runner.js";

runCursorReplayRunner().catch((error: unknown) => {
  console.error("Cursor Replay Runner stopped:", error);
  process.exitCode = 1;
});

import { join } from "node:path";
import { readFile } from "node:fs/promises";

import { calculateIndicatorPreview } from "./indicator-preview.js";
import { loadUserRuntime } from "./runtime.js";

const RESULT_PREFIX = "@@BACKTEST_VALIDATOR_RESULT@@";
const revisionId = process.argv[2];
const mode = process.argv[3] ?? "validate";

interface ValidationResult {
  ok: boolean;
  revision_id: string;
  indicators?: unknown[];
  error?: string;
}

function emit(result: ValidationResult | Record<string, unknown>): void {
  process.stdout.write(`${RESULT_PREFIX}${JSON.stringify(result)}\n`);
}

async function main(): Promise<void> {
  if (
    typeof revisionId !== "string" ||
    (revisionId !== "builtin" && !/^[a-f0-9]{64}$/.test(revisionId))
  ) {
    emit({
      ok: false,
      revision_id: revisionId ?? "",
      error: "Invalid user code revision id",
    });
    process.exitCode = 2;
    return;
  }

  try {
    const runtime = await loadUserRuntime(revisionId);
    if (mode === "preview") {
      if (!runtime) throw new Error("Cannot preview the built-in revision");
      const workspaceDirectory =
        process.env.BACKTEST_WORKSPACE_DIR ?? "../../workspace";
      const input = JSON.parse(
        await readFile(
          join(
            workspaceDirectory,
            "revisions",
            revisionId,
            "preview.json",
          ),
          "utf8",
        ),
      ) as unknown;
      emit({
        ok: true,
        revision_id: revisionId,
        ...calculateIndicatorPreview(runtime, input),
      });
      return;
    }
    if (mode !== "validate") throw new Error("Invalid validator mode");
    emit({
      ok: true,
      revision_id: revisionId,
      indicators: runtime?.indicatorVisuals ?? [],
    });
  } catch (error) {
    emit({
      ok: false,
      revision_id: revisionId,
      error: error instanceof Error ? error.message : "User code validation failed",
    });
    process.exitCode = 1;
  }
}

await main();

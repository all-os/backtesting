import { loadUserRuntime } from "./runtime.js";

const RESULT_PREFIX = "@@BACKTEST_VALIDATOR_RESULT@@";
const revisionId = process.argv[2];

interface ValidationResult {
  ok: boolean;
  revision_id: string;
  indicators?: unknown[];
  error?: string;
}

function emit(result: ValidationResult): void {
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

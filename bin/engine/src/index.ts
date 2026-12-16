import { runJetStreamConsumer } from "./consumer/jetstream-consumer.js";
import { runWorkspaceServer } from "./workspace/server.js";

async function main(): Promise<void> {
  await runWorkspaceServer();
  await runJetStreamConsumer();
}

main().catch((error: unknown) => {
  console.error("Backtest engine failed:", error);
  process.exitCode = 1;
});

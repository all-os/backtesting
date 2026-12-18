import {
  AckPolicy,
  DeliverPolicy,
  jetstream,
  jetstreamManager,
  type JsMsg,
} from "@nats-io/jetstream";
import { connect } from "@nats-io/transport-node";

import { parseCursorEvent } from "../events/cursor-event.js";
import {
  createOnEventHandler,
  type OnEventHandler,
  type OnEventResult,
} from "../pipeline/on-event.js";
import {
  EngineResultTooLargeError,
  publishEngineFailure,
  publishEngineResult,
} from "../publisher/engine-result-publisher.js";
import { fetchMasterRecoveryState } from "../state/engine-state.js";
import { sleep } from "../utils/sleep.js";
import { loadUserRuntime } from "../workspace/runtime.js";

const NATS_URL = process.env.NATS_URL ?? "nats://127.0.0.1:4222";
const MASTER_STREAM = "MASTER_EVENTS";
const MASTER_SUBJECT = "master.events";
const ACK_WAIT_NS = 300_000_000_000;
const ACK_CONFIRMATION_TIMEOUT_MS = 5_000;
const HEARTBEAT_INTERVAL_MS = 60_000;
const INITIAL_RETRY_DELAY_MS = 1_000;
const MAX_RETRY_DELAY_MS = 30_000;
const DEFAULT_DURABLE_NAME = "backtest-engine-v1";

type JetStreamClient = ReturnType<typeof jetstream>;

function consumerConfig(durableName: string) {
  return {
    durable_name: durableName,
    ack_policy: AckPolicy.Explicit,
    deliver_policy: DeliverPolicy.All,
    filter_subject: MASTER_SUBJECT,
    ack_wait: ACK_WAIT_NS,
    max_ack_pending: 1,
    max_deliver: -1,
  };
}

async function consumeEvents(): Promise<void> {
  const recovery = await fetchMasterRecoveryState();
  const revisionId = recovery.engine_state?.revision_id ?? "builtin";
  const onEvent = createOnEventHandler(await loadUserRuntime(revisionId));
  // Cursor operations restore or reset their base state. Defer compatibility
  // checks to that path so an unsupported snapshot is reported as an Engine
  // failure instead of preventing the consumer from starting.
  const runtime = { revisionId, onEvent };

  const nc = await connect({ servers: NATS_URL });
  try {
    await consumeFromStream(nc, runtime);
  } finally {
    await nc.drain();
  }
}

async function consumeFromStream(
  nc: Awaited<ReturnType<typeof connect>>,
  runtime: { revisionId: string; onEvent: OnEventHandler },
): Promise<void> {
  const manager = await jetstreamManager(nc);
  const durableName =
    process.env.NATS_DURABLE?.trim() || DEFAULT_DURABLE_NAME;
  await manager.consumers.addOrUpdate(
    MASTER_STREAM,
    consumerConfig(durableName),
  );

  const js = jetstream(nc);
  const consumer = await js.consumers.get(MASTER_STREAM, durableName);
  const messages = await consumer.consume({ max_messages: 1 });
  console.log(
    `Listening for ${MASTER_SUBJECT} on ${NATS_URL}; durable=${durableName}`,
  );

  for await (const message of messages) {
    await processMessageWithRetry(message, js, runtime);
  }
}

async function processMessageWithRetry(
  message: JsMsg,
  js: JetStreamClient,
  runtime: { revisionId: string; onEvent: OnEventHandler },
): Promise<void> {
  let retryDelay = INITIAL_RETRY_DELAY_MS;

  for (;;) {
    try {
      await processMessage(message, js, runtime);
      return;
    } catch (error) {
      console.error(
        "Could not process cursor event; retrying without ack:",
        error,
      );
      message.working();
      await sleep(retryDelay);
      retryDelay = Math.min(retryDelay * 2, MAX_RETRY_DELAY_MS);
    }
  }
}

async function processMessage(
  message: JsMsg,
  js: JetStreamClient,
  runtime: { revisionId: string; onEvent: OnEventHandler },
): Promise<void> {
  const event = parseCursorEvent(
    message.data,
    message.headers?.get("Master-Op-Seq"),
  );
  const master = await fetchMasterRecoveryState();

  // A new durable starts at DeliverPolicy.All, so old completed operations may
  // still be in the stream. Only Master's pending operation can be processed.
  if (master.pending_event_id !== event.event_id) {
    await acknowledgeMessage(
      message,
      "JetStream did not confirm ack for a stale cursor event",
    );
    return;
  }

  let result: OnEventResult;
  try {
    const revisionId = event.state.revision_id ?? "builtin";
    if (revisionId !== runtime.revisionId) {
      if (event.operation !== "reset") {
        throw new Error("A user code revision can only change on a backtest reset");
      }
      runtime.onEvent = createOnEventHandler(await loadUserRuntime(revisionId));
      runtime.revisionId = revisionId;
    }

    result = await withHeartbeat(message, () => runtime.onEvent(event));
  } catch (error) {
    await publishEngineFailure(js, event, error);
    await acknowledgeMessage(
      message,
      `JetStream did not confirm failed cursor event ${event.event_id}`,
    );
    console.error(
      `Cursor event ${event.event_id} failed; Master will roll back after bounded retries:`,
      error,
    );
    return;
  }
  if (event.op_seq === null) {
    throw new Error("Pending cursor event has no op_seq");
  }

  try {
    await publishEngineResult(js, event.event_id, event.op_seq, result);
  } catch (error) {
    if (!(error instanceof EngineResultTooLargeError)) throw error;
    await publishEngineFailure(js, event, error);
    await acknowledgeMessage(
      message,
      `JetStream did not confirm oversized cursor event ${event.event_id}`,
    );
    console.error(
      `Cursor event ${event.event_id} produced a result larger than NATS permits:`,
      error,
    );
    return;
  }

  // Persist the result before acknowledging the input event.
  await acknowledgeMessage(
    message,
    `JetStream did not confirm ack for cursor event ${event.event_id}`,
  );

  console.info(
    `Processed cursor event ${event.event_id} (op_seq=${event.op_seq}); ` +
      `backtest=${event.state.backtest_id ?? "none"}, ` +
      `index=${event.state.index ?? "before-first"}`,
  );
}

async function withHeartbeat<T>(
  message: JsMsg,
  operation: () => Promise<T>,
): Promise<T> {
  const heartbeat = setInterval(
    () => message.working(),
    HEARTBEAT_INTERVAL_MS,
  );
  heartbeat.unref();
  try {
    return await operation();
  } finally {
    clearInterval(heartbeat);
  }
}

async function acknowledgeMessage(
  message: JsMsg,
  failureMessage: string,
): Promise<void> {
  const acknowledged = await message.ackAck({
    timeout: ACK_CONFIRMATION_TIMEOUT_MS,
  });
  if (!acknowledged) {
    throw new Error(failureMessage);
  }
}

export async function runJetStreamConsumer(): Promise<void> {
  for (;;) {
    try {
      await consumeEvents();
    } catch (error) {
      console.error("JetStream consumer disconnected or failed:", error);
      await sleep(1_000);
    }
  }
}

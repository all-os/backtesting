import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import {
  chmod,
  chown,
  lstat,
  mkdir,
  realpath,
  unlink,
} from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createConnection } from "node:net";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";

const WORKSPACE_DIR = resolve(
  process.env.BACKTEST_WORKSPACE_DIR ??
    fileURLToPath(new URL("../../workspace/", import.meta.url)),
);
const REVISIONS_DIR = join(WORKSPACE_DIR, "revisions");
const VALIDATION_DIR = join(WORKSPACE_DIR, "validation");
const SOCKET_PATH =
  process.env.USER_CODE_VALIDATOR_SOCKET ??
  "/run/backtest-validator/launcher.sock";
const VALIDATOR_IMAGE =
  process.env.USER_CODE_VALIDATOR_IMAGE ?? "backtest-user-code-validator:latest";
const WORKER_UID = parseRequiredId("USER_CODE_VALIDATOR_UID");
const WORKER_GID = parseRequiredId("USER_CODE_VALIDATOR_GID");
const SOCKET_GID = parseRequiredId("USER_CODE_VALIDATOR_SOCKET_GID");
const WORKER_TIMEOUT_MS = 15_000;
const PREVIEW_WORKER_TIMEOUT_MS = 120_000;
const MAX_BODY_BYTES = 4096;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_PREVIEW_OUTPUT_BYTES = 8 * 1024 * 1024;
const RESULT_PREFIX = "@@BACKTEST_VALIDATOR_RESULT@@";

let validationActive = false;

export async function runSandboxLauncher(): Promise<void> {
  await mkdir(dirname(SOCKET_PATH), { recursive: true });
  try {
    const current = await lstat(SOCKET_PATH);
    if (!current.isSocket()) {
      throw new Error(`Refusing to replace non-socket path: ${SOCKET_PATH}`);
    }
    if (await isSocketActive(SOCKET_PATH)) {
      throw new Error(`A validator launcher is already listening on ${SOCKET_PATH}`);
    }
    await unlink(SOCKET_PATH);
  } catch (error) {
    if (!isNodeError(error) || error.code !== "ENOENT") throw error;
  }

  const server = createServer((request, response) => {
    void route(request, response).catch((error: unknown) => {
      sendJson(response, 500, {
        error: error instanceof Error ? error.message : "Validator launcher error",
      });
    });
  });

  await new Promise<void>((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(SOCKET_PATH, resolveListen);
  });
  await chown(SOCKET_PATH, 0, SOCKET_GID);
  await chmod(SOCKET_PATH, 0o660);
  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    server.close(() => {
      void unlink(SOCKET_PATH).catch(() => undefined);
    });
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  console.info(`gVisor validator launcher listening on ${SOCKET_PATH}`);
}

function isSocketActive(path: string): Promise<boolean> {
  return new Promise((resolveSocket, rejectSocket) => {
    const socket = createConnection(path);
    const timeout = setTimeout(() => {
      socket.destroy();
      rejectSocket(new Error(`Timed out checking validator socket: ${path}`));
    }, 1000);
    timeout.unref();
    socket.once("connect", () => {
      clearTimeout(timeout);
      socket.destroy();
      resolveSocket(true);
    });
    socket.once("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timeout);
      if (error.code === "ECONNREFUSED" || error.code === "ENOENT") {
        resolveSocket(false);
      } else {
        rejectSocket(error);
      }
    });
  });
}

async function route(
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const isPreview = request.url === "/preview";
  if (
    request.method !== "POST" ||
    (request.url !== "/validate" && !isPreview)
  ) {
    sendJson(response, 404, { error: "Validator route not found" });
    return;
  }
  let body: Record<string, unknown>;
  try {
    body = await readJsonBody(request);
  } catch (error) {
    sendJson(response, 400, {
      error: error instanceof Error ? error.message : "Invalid request body",
    });
    return;
  }
  const revisionId = body.revision_id;
  if (
    typeof revisionId !== "string" ||
    (revisionId !== "builtin" && !/^[a-f0-9]{64}$/.test(revisionId))
  ) {
    sendJson(response, 400, { error: "Invalid revision_id" });
    return;
  }
  let previewWorkspace: string | undefined;
  if (isPreview) {
    if (typeof body.workspace_dir !== "string") {
      sendJson(response, 400, { error: "Preview workspace is required" });
      return;
    }
    try {
      const validationRoot = await realpath(VALIDATION_DIR);
      previewWorkspace = await realpath(resolve(body.workspace_dir));
      const relativeWorkspace = relative(validationRoot, previewWorkspace);
      if (
        relativeWorkspace === "" ||
        relativeWorkspace === ".." ||
        relativeWorkspace.startsWith(`..${sep}`) ||
        isAbsolute(relativeWorkspace) ||
        !(await lstat(previewWorkspace)).isDirectory()
      ) {
        sendJson(response, 400, {
          error: "Preview workspace path is not allowed",
        });
        return;
      }
    } catch {
      sendJson(response, 400, { error: "Preview workspace path is not allowed" });
      return;
    }
  }
  if (validationActive) {
    sendJson(response, 429, { error: "A validation is already running" });
    return;
  }

  validationActive = true;
  console.info(
    `[validator ${revisionId.slice(0, 12)}] starting${isPreview ? " preview" : ""}`,
  );
  try {
    const result = await runContainerValidation(
      revisionId,
      isPreview
        ? { mode: "preview", workspaceDirectory: previewWorkspace }
        : { mode: "validate" },
    );
    console.info(
      `[validator ${revisionId.slice(0, 12)}] succeeded; indicators=${result.indicators.length}`,
    );
    sendJson(response, 200, result);
  } catch (error) {
    console.error(
      `[validator ${revisionId.slice(0, 12)}] failed: ${
        error instanceof Error ? error.message : "User code validation failed"
      }`,
    );
    sendJson(response, 422, {
      ok: false,
      revision_id: revisionId,
      indicators: [],
      error: error instanceof Error ? error.message : "User code validation failed",
    });
  } finally {
    validationActive = false;
  }
}

async function runContainerValidation(
  revisionId: string,
  options: {
    mode: "validate" | "preview";
    workspaceDirectory?: string;
  },
): Promise<{
  ok: boolean;
  revision_id: string;
  indicators: unknown[];
  points?: unknown[];
  markers?: unknown[];
  bars_processed?: number;
  error?: string;
}> {
  if (revisionId === "builtin" && options.mode === "validate") {
    return { ok: true, revision_id: revisionId, indicators: [] };
  }

  const isPreview = options.mode === "preview";
  const workspaceDirectory = options.workspaceDirectory;
  if (isPreview && !workspaceDirectory) {
    throw new Error("Preview workspace is missing");
  }
  const containerName = `backtest-validator-${process.pid}-${cryptoRandomId()}`;
  const args = [
    "run",
    "--rm",
    "--name",
    containerName,
    "--runtime=runsc",
    "--network=none",
    "--read-only",
    `--user=${WORKER_UID}:${WORKER_GID}`,
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--pids-limit=32",
    "--memory=256m",
    "--cpus=1",
    "--tmpfs",
    "/tmp:rw,noexec,nosuid,size=32m",
    "--mount",
    isPreview
      ? `type=bind,source=${workspaceDirectory},target=/workspace,readonly`
      : `type=bind,source=${REVISIONS_DIR},target=/workspace/revisions,readonly`,
    "--env=BACKTEST_WORKSPACE_DIR=/workspace",
    "--env=HOME=/tmp",
    VALIDATOR_IMAGE,
    "bun",
    "src/workspace/validator-worker.ts",
    revisionId,
    ...(isPreview ? ["preview"] : []),
  ];

  return new Promise((resolveResult, rejectResult) => {
    const child = spawn("docker", args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: process.env.HOME ?? "/root",
      },
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let outputBytes = 0;
    let timedOut = false;
    let settled = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      console.error(`[validator ${revisionId.slice(0, 12)}] timed out`);
      child.kill("SIGTERM");
      void forceRemoveContainer(containerName);
    }, isPreview ? PREVIEW_WORKER_TIMEOUT_MS : WORKER_TIMEOUT_MS);
    timeout.unref();

    const collect = (target: Buffer[]) => (chunk: Buffer) => {
      outputBytes += chunk.length;
      if (outputBytes > (isPreview ? MAX_PREVIEW_OUTPUT_BYTES : MAX_OUTPUT_BYTES)) {
        child.kill("SIGKILL");
        void forceRemoveContainer(containerName);
        return;
      }
      target.push(chunk);
    };
    child.stdout.on("data", collect(stdout));
    child.stderr.on("data", collect(stderr));
    forwardWorkerLogs(child.stdout, revisionId, "stdout");
    forwardWorkerLogs(child.stderr, revisionId, "stderr");
    child.once("error", (error) => {
      finish(() => rejectResult(new Error(`Could not start Docker: ${error.message}`)));
    });
    child.once("close", (code) => {
      if (timedOut) {
        void forceRemoveContainer(containerName);
        finish(() =>
          rejectResult(
            new Error(
              isPreview
                ? "Indicator preview timed out"
                : "User code validation timed out",
            ),
          ),
        );
        return;
      }
      const output = Buffer.concat(stdout).toString("utf8");
      const resultLine = output
        .split(/\r?\n/)
        .reverse()
        .find((line) => line.startsWith(RESULT_PREFIX));
      if (resultLine === undefined) {
        const detail = Buffer.concat(stderr).toString("utf8").trim();
        if (!detail) {
          console.error(
            `[validator ${revisionId.slice(0, 12)}] exited without a result (code ${code})`,
          );
        }
        finish(() =>
          rejectResult(
            new Error(
              detail || `Validator container exited without a result (code ${code})`,
            ),
          ),
        );
        return;
      }
      try {
        const result = JSON.parse(
          resultLine.slice(RESULT_PREFIX.length),
        ) as unknown;
        const validResult = isPreview
          ? isPreviewResult(result)
          : isValidationResult(result);
        const acceptedResult = result as {
          ok: boolean;
          revision_id: string;
          indicators: unknown[];
          points?: unknown[];
          markers?: unknown[];
          bars_processed?: number;
          error?: string;
        };
        const previewUnsupported =
          isPreview &&
          isRecord(result) &&
          result.revision_id === revisionId &&
          result.ok === true &&
          isValidationResult(result) &&
          !isPreviewResult(result);
        if (
          !validResult ||
          acceptedResult.revision_id !== revisionId ||
          code !== 0 ||
          !acceptedResult.ok
        ) {
          const message =
            isRecord(result) && typeof result.error === "string"
              ? result.error
              : previewUnsupported
                ? "The validator image is outdated and does not support indicator previews. Rebuild it from the current Engine sources and restart the launcher."
              : `Validator container failed (code ${code})`;
          console.error(`[validator ${revisionId.slice(0, 12)}] ${message}`);
          finish(() => rejectResult(new Error(message)));
          return;
        }
        finish(() => resolveResult(acceptedResult));
      } catch (error) {
        finish(() =>
          rejectResult(
            new Error(
              error instanceof Error
                ? `Invalid validator result: ${error.message}`
                : "Invalid validator result",
            ),
          ),
        );
      }
    });

    function finish(action: () => void): void {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      action();
    }
  });
}

function forceRemoveContainer(name: string): Promise<void> {
  return new Promise((resolveRemove) => {
    const child = spawn("docker", ["rm", "-f", name], {
      stdio: "ignore",
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: process.env.HOME ?? "/root",
      },
    });
    child.once("error", () => resolveRemove());
    child.once("close", () => resolveRemove());
  });
}

function forwardWorkerLogs(
  stream: Readable,
  revisionId: string,
  channel: "stdout" | "stderr",
): void {
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  lines.on("line", (line) => {
    if (line.startsWith(RESULT_PREFIX) || line.length === 0) return;
    const output = channel === "stderr" ? process.stderr : process.stdout;
    output.write(`[validator ${revisionId.slice(0, 12)} ${channel}] ${line}\n`);
  });
}

async function readJsonBody(
  request: IncomingMessage,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > MAX_BODY_BYTES) throw new Error("Request body exceeds the size limit");
    chunks.push(buffer);
  }
  const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!isRecord(value)) throw new Error("Request body must be a JSON object");
  return value;
}

function sendJson(
  response: ServerResponse,
  statusCode: number,
  value: unknown,
): void {
  response.writeHead(statusCode, { "content-type": "application/json" });
  response.end(JSON.stringify(value));
}

function isValidationResult(
  value: unknown,
): value is {
  ok: boolean;
  revision_id: string;
  indicators: unknown[];
  error?: string;
} {
  return (
    isRecord(value) &&
    typeof value.ok === "boolean" &&
    typeof value.revision_id === "string" &&
    Array.isArray(value.indicators) &&
    (value.error === undefined || typeof value.error === "string")
  );
}

function isPreviewResult(
  value: unknown,
): value is {
  ok: boolean;
  revision_id: string;
  indicators: unknown[];
  points: unknown[];
  markers: unknown[];
  bars_processed: number;
  error?: string;
} {
  return (
    isRecord(value) &&
    typeof value.ok === "boolean" &&
    typeof value.revision_id === "string" &&
    Array.isArray(value.indicators) &&
    Array.isArray(value.points) &&
    Array.isArray(value.markers) &&
    Number.isSafeInteger(value.bars_processed) &&
    (value.error === undefined || typeof value.error === "string")
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseRequiredId(name: string): number {
  const value = Number(process.env[name]);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${name} must be a non-negative integer`);
  }
  return value;
}

function cryptoRandomId(): string {
  return randomUUID().replaceAll("-", "");
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  await runSandboxLauncher();
}

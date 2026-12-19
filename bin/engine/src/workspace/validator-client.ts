import { request } from "node:http";

export interface RevisionValidationResult {
  ok: boolean;
  revision_id: string;
  indicators: unknown[];
  error?: string;
}

const DEFAULT_SOCKET_PATH = "/run/backtest-validator/launcher.sock";
const MAX_RESPONSE_BYTES = 1024 * 1024;
const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
const MIN_REQUEST_TIMEOUT_MS = 10_000;
const MAX_REQUEST_TIMEOUT_MS = 300_000;

export async function validateRevisionInSandbox(
  revisionId: string,
  socketPath = process.env.USER_CODE_VALIDATOR_SOCKET ?? DEFAULT_SOCKET_PATH,
): Promise<RevisionValidationResult> {
  const body = JSON.stringify({ revision_id: revisionId });
  const timeoutMs = requestTimeoutMs();
  return new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath,
        path: "/validate",
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        let responseBytes = 0;
        response.on("data", (chunk: Buffer) => {
          responseBytes += chunk.length;
          if (responseBytes > MAX_RESPONSE_BYTES) {
            req.destroy(new Error("Validator response exceeds the size limit"));
            return;
          }
          chunks.push(chunk);
        });
        response.once("error", reject);
        response.once("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let result: unknown;
          try {
            result = JSON.parse(text);
          } catch {
            reject(new Error("Validator returned invalid JSON"));
            return;
          }
          if (
            response.statusCode !== 200 ||
            !isRevisionValidationResult(result) ||
            result.revision_id !== revisionId
          ) {
            const detail =
              isRecord(result) && typeof result.error === "string"
                ? result.error
                : `Validator returned HTTP ${response.statusCode ?? "unknown"}`;
            reject(new Error(detail));
            return;
          }
          resolve(result);
        });
      },
    );

    req.once("error", (error) => {
      reject(new Error(`Could not reach the isolated code validator: ${error.message}`));
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error("Isolated code validation timed out"));
    });
    req.end(body);
  });
}

function requestTimeoutMs(): number {
  const raw = process.env.USER_CODE_VALIDATOR_TIMEOUT_MS;
  if (raw === undefined) return DEFAULT_REQUEST_TIMEOUT_MS;
  const value = Number(raw);
  if (
    !Number.isSafeInteger(value) ||
    value < MIN_REQUEST_TIMEOUT_MS ||
    value > MAX_REQUEST_TIMEOUT_MS
  ) {
    throw new Error(
      `USER_CODE_VALIDATOR_TIMEOUT_MS must be between ${MIN_REQUEST_TIMEOUT_MS} and ${MAX_REQUEST_TIMEOUT_MS}`,
    );
  }
  return value;
}

function isRevisionValidationResult(
  value: unknown,
): value is RevisionValidationResult {
  return (
    isRecord(value) &&
    typeof value.ok === "boolean" &&
    typeof value.revision_id === "string" &&
    Array.isArray(value.indicators) &&
    (value.error === undefined || typeof value.error === "string")
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

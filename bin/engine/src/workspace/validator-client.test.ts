import assert from "node:assert/strict";
import { createServer, type RequestListener } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  previewRevisionInSandbox,
  validateRevisionInSandbox,
} from "./validator-client.js";

const revisionId = "a".repeat(64);

test("validator client sends the revision over the private socket", async () => {
  const { directory, socketPath, close } = await listenOnSocket((request, response) => {
    assert.equal(request.method, "POST");
    assert.equal(request.url, "/validate");
    assert.equal(request.headers.authorization, undefined);
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => {
      body += chunk;
    });
    request.on("end", () => {
      assert.deepEqual(JSON.parse(body), { revision_id: revisionId });
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          ok: true,
          revision_id: revisionId,
          indicators: [{ name: "test", timeframe: "1m" }],
        }),
      );
    });
  });

  try {
    assert.deepEqual(
      await validateRevisionInSandbox(revisionId, socketPath),
      {
        ok: true,
        revision_id: revisionId,
        indicators: [{ name: "test", timeframe: "1m" }],
      },
    );
  } finally {
    await close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("validator client requests an isolated preview using a temporary workspace", async () => {
  const workspaceDirectory = "/tmp/preview-workspace";
  const { directory, socketPath, close } = await listenOnSocket((request, response) => {
    assert.equal(request.method, "POST");
    assert.equal(request.url, "/preview");
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => {
      body += chunk;
    });
    request.on("end", () => {
      assert.deepEqual(JSON.parse(body), {
        revision_id: revisionId,
        workspace_dir: workspaceDirectory,
      });
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          ok: true,
          revision_id: revisionId,
          indicators: [{ name: "rsi", timeframe: "30m" }],
          points: [],
          markers: [],
          bars_processed: 1,
        }),
      );
    });
  });

  try {
    assert.deepEqual(
      await previewRevisionInSandbox(
        revisionId,
        workspaceDirectory,
        socketPath,
      ),
      {
        ok: true,
        revision_id: revisionId,
        indicators: [{ name: "rsi", timeframe: "30m" }],
        points: [],
        markers: [],
        bars_processed: 1,
      },
    );
  } finally {
    await close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("validator client reports isolated runtime diagnostics", async () => {
  const { directory, socketPath, close } = await listenOnSocket((_request, response) => {
    response.writeHead(422, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        ok: false,
        revision_id: revisionId,
        indicators: [],
        error: "createStrategy() failed",
      }),
    );
  });

  try {
    await assert.rejects(
      validateRevisionInSandbox(revisionId, socketPath),
      /createStrategy\(\) failed/,
    );
  } finally {
    await close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("validator client rejects out-of-range timeout configuration", async () => {
  const previous = process.env.USER_CODE_VALIDATOR_TIMEOUT_MS;
  process.env.USER_CODE_VALIDATOR_TIMEOUT_MS = "999";
  try {
    await assert.rejects(
      validateRevisionInSandbox(revisionId, "/not-used.sock"),
      /USER_CODE_VALIDATOR_TIMEOUT_MS must be between 10000 and 300000/,
    );
  } finally {
    if (previous === undefined) {
      delete process.env.USER_CODE_VALIDATOR_TIMEOUT_MS;
    } else {
      process.env.USER_CODE_VALIDATOR_TIMEOUT_MS = previous;
    }
  }
});

async function listenOnSocket(
  handler: RequestListener,
): Promise<{
  directory: string;
  socketPath: string;
  close: () => Promise<void>;
}> {
  const directory = await mkdtemp(join(tmpdir(), "backtest-validator-client-"));
  const socketPath = join(directory, "validator.sock");
  const server = createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  return {
    directory,
    socketPath,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

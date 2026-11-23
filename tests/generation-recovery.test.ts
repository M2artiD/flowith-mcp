import { afterEach, expect, test } from "bun:test";
import { compactResult, genImage, type GenResult } from "../scripts/lib/generate";
import { CliError, type ApiSession } from "../scripts/lib/http";
import type { FlowNodeRow } from "../scripts/lib/canvas";

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

const session: ApiSession = {
  supabaseUrl: "https://database.invalid",
  supabaseKey: "offline-test-key",
  accessToken: "offline-test-token",
  workerURL: "https://worker.invalid",
};
const convId = "00000000-0000-4000-8000-000000000001";
const models = { "test-image": { media: "image" as const } };
const options = { prompt: "offline image request", model: "test-image", convId };
const runOpts = { wait: false, timeoutMs: 100, questionPos: { x: 0, y: 0 } };

function scenario(config: {
  workerStatus?: number;
  workerBody?: unknown;
  workerError?: Error;
  node?: Partial<FlowNodeRow> | null;
  insertError?: Error;
  readError?: Error;
}) {
  const requests: { method: string; url: string }[] = [];
  let inserted: FlowNodeRow[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    const method = init.method || "GET";
    requests.push({ method, url });
    if (url === "https://database.invalid/rest/v1/flow_node" && method === "POST") {
      if (config.insertError) throw config.insertError;
      inserted = JSON.parse(String(init.body));
      return new Response(null, { status: 204 });
    }
    if (url === "https://worker.invalid/image_gen/async" && method === "POST") {
      if (config.workerError) throw config.workerError;
      return config.workerStatus === 204 || config.workerStatus === undefined
        ? new Response(null, { status: 204 })
        : Response.json(config.workerBody ?? { error: "offline provider failure" }, { status: config.workerStatus });
    }
    if (url.startsWith("https://database.invalid/rest/v1/flow_node?") && method === "GET") {
      if (config.readError) throw config.readError;
      if (config.node === null) return Response.json([]);
      return Response.json([{ ...inserted[1], ...(config.node ?? {}) }]);
    }
    // Every call is intercepted. Any accidental retry/PATCH or unknown endpoint fails.
    throw new Error("Unexpected offline request: " + method + " " + url);
  }) as typeof fetch;
  return { requests, inserted: () => inserted };
}

function checkRecoverable(result: GenResult, state: ReturnType<typeof scenario>) {
  expect(result.convId).toBe(convId);
  expect(result.nodeId).toBe(state.inserted()[1].id);
  expect(result.questionNodeId).toBe(state.inserted()[0].id);
  expect(state.requests.filter(r => r.url.startsWith("https://worker.invalid/"))).toHaveLength(1);
  expect(state.requests.some(r => r.method === "PATCH")).toBe(false);
}

test("lost HTTP acknowledgement cannot overwrite an already completed image", async () => {
  const state = scenario({
    workerStatus: 503,
    node: { data: { status: "finished", value: "https://images.invalid/done.png", resolution: "1024x1024" } },
  });
  const result = await genImage(session, models, options, runOpts);
  expect(result.status).toBe("finished");
  expect(result.url).toBe("https://images.invalid/done.png");
  checkRecoverable(result, state);
});

test("5xx while node is pending is an unknown submission, retains provider error and IDs", async () => {
  const state = scenario({ workerStatus: 503, workerBody: { error: "gateway unavailable", request_id: "offline-503" } });
  const result = await genImage(session, models, options, runOpts);
  expect(result.status).toBe("submission_unknown");
  expect(result.errorCode).toBe("SUBMISSION_UNKNOWN");
  expect(result.cause?.code).toBe("SERVER_ERROR");
  expect(result.cause?.httpStatus).toBe(503);
  expect(result.cause?.data).toEqual({ error: "gateway unavailable", request_id: "offline-503" });
  expect(compactResult(result).cause).toEqual(result.cause);
  checkRecoverable(result, state);
});

test("network timeout with unreadable node preserves IDs and never retries generation", async () => {
  const state = scenario({
    workerError: new DOMException("offline acknowledgement timeout", "TimeoutError"),
    readError: new TypeError("offline read failed"),
  });
  const result = await genImage(session, models, options, runOpts);
  expect(result.status).toBe("submission_unknown");
  expect(result.cause?.code).toBe("TIMEOUT");
  checkRecoverable(result, state);
});

test("explicit 429 rejection retains its original structured code and provider body", async () => {
  const state = scenario({ workerStatus: 429, workerBody: { message: "offline quota", retry_after: 30 } });
  const result = await genImage(session, models, options, runOpts);
  expect(result.status).toBe("failed");
  expect(result.errorCode).toBe("RATE_LIMITED");
  expect(result.cause?.httpStatus).toBe(429);
  expect(result.cause?.data).toEqual({ message: "offline quota", retry_after: 30 });
  checkRecoverable(result, state);
});

test("existing no-credit terminal node is respected without any patch", async () => {
  const state = scenario({ workerStatus: 500, node: { type: "22", data: { status: "failed", errorMessage: "No credits" } } });
  const result = await genImage(session, models, options, runOpts);
  expect(result.status).toBe("failed");
  expect(result.errorCode).toBe("NO_CREDITS");
  checkRecoverable(result, state);
});

test("normal acknowledgement returns submitted and does not add a node read", async () => {
  const state = scenario({ workerStatus: 204 });
  const result = await genImage(session, models, options, runOpts);
  expect(result.status).toBe("submitted");
  expect(state.requests).toHaveLength(2);
  checkRecoverable(result, state);
});

test("node insertion failure is explicitly not submitted and retains allocated IDs", async () => {
  const state = scenario({ insertError: new TypeError("offline insert failed") });
  try {
    await genImage(session, models, options, runOpts);
    throw new Error("Expected insertion failure");
  } catch (error) {
    expect(error).toBeInstanceOf(CliError);
    const data = (error as CliError).data as Record<string, unknown>;
    expect(data.submissionState).toBe("not_submitted");
    expect(data.convId).toBe(convId);
    expect(data.nodeId).toMatch(/^[0-9a-f-]{36}$/);
    expect(data.questionNodeId).toMatch(/^[0-9a-f-]{36}$/);
  }
  expect(state.requests.filter(r => r.url.startsWith("https://worker.invalid/"))).toHaveLength(0);
});

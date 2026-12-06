import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { AddressInfo } from "node:net";
import { describe, expect, it, vi, afterEach, beforeEach } from "vitest";
import { isLocalRequest, parseTargetUrl, createProxyServer, extractModel, ALLOWED_METHODS } from "./proxy.js";
import {
  bearerMatches,
  ensureLocalToken,
  looseSecretFiles,
  parseHost,
  parsePort,
  readSecret,
  validateCredentials,
  validateLocalToken,
} from "./config.js";
import {
  buildStats,
  classifyStatus,
  isFreeModel,
  loadStore,
  MAX_MODELS_PER_MAP,
  OTHER_MODELS_KEY,
  recordRequest,
  utcDay,
} from "./counting.js";
import type { ProxyConfig } from "./config.js";

const TEST_API_KEY = "sk-orca-test-key-12345678";
const TEST_LOCAL_TOKEN = "local-test-token-abcdefghijklmnop";
const AUTH = { authorization: `Bearer ${TEST_LOCAL_TOKEN}` };

/** fetch() with the local proxy token attached (caller headers win). */
function authFetch(url: string, init: RequestInit & { duplex?: "half" } = {}): Promise<Response> {
  return fetch(url, { ...init, headers: { ...AUTH, ...(init.headers as Record<string, string> | undefined) } });
}

function testConfig(overrides: Partial<ProxyConfig> = {}): ProxyConfig {
  return {
    port: 0,
    host: "127.0.0.1",
    hostLiteral: "127.0.0.1",
    dataDir: overrides.dataDir ?? trackDir(fs.mkdtempSync(path.join(os.tmpdir(), "orca-proxy-test-"))),
    maxBodyBytes: 16 * 1024 * 1024,
    ...overrides,
  };
}

const openServers: http.Server[] = [];
const tempDirs: string[] = [];

function trackDir(dir: string): string {
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (openServers.length > 0) {
    const s = openServers.pop()!;
    // closeAllConnections first: on Node 18 server.close() waits out idle
    // keep-alive connections, stalling teardown for seconds per test.
    s.closeAllConnections();
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  vi.unstubAllGlobals();
});

async function listen(server: http.Server): Promise<string> {
  openServers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as AddressInfo;
  return `http://127.0.0.1:${addr.port}`;
}

function portOf(base: string): number {
  return Number(new URL(base).port);
}

/** Raw request helper: needed for methods and headers fetch() forbids. */
function rawRequest(
  port: number,
  method: string,
  reqPath: string,
  headers: Record<string, string> = {},
  body?: string,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: reqPath, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: unknown) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c as Uint8Array)));
      res.on("end", () =>
        resolve({ status: res.statusCode ?? 0, headers: res.headers, text: Buffer.concat(chunks).toString("utf8") }),
      );
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function proxyDeps(fetchImpl: (url: unknown, init: unknown) => Promise<Response>, now = () => new Date()) {
  return {
    fetchImpl: fetchImpl as never,
    readSecrets: () => ({ apiKey: TEST_API_KEY, localToken: TEST_LOCAL_TOKEN }),
    now,
  };
}

function okJson(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("isFreeModel", () => {
  it("treats the -free suffix as free", () => {
    expect(isFreeModel("deepseek/deepseek-v4-flash-free")).toBe(true);
    expect(isFreeModel("z-ai/glm-5.3-flash-free")).toBe(true);
  });
  it("treats orcarouter/free as free", () => {
    expect(isFreeModel("orcarouter/free")).toBe(true);
  });
  it("treats paid base models as paid", () => {
    expect(isFreeModel("deepseek/deepseek-v4-flash")).toBe(false);
    expect(isFreeModel("z-ai/glm-5.3-flash")).toBe(false);
  });
  it("does not match bare 'free' without the dash", () => {
    expect(isFreeModel("free")).toBe(false);
    expect(isFreeModel("somefree")).toBe(false);
  });
  it("treats unknown models as paid", () => {
    expect(isFreeModel("unknown")).toBe(false);
    expect(isFreeModel("")).toBe(false);
  });
});

describe("classifyStatus and utcDay", () => {
  it("maps 2xx to used and 429 to rejected", () => {
    expect(classifyStatus(200)).toBe("used");
    expect(classifyStatus(201)).toBe("used");
    expect(classifyStatus(429)).toBe("rejected");
  });
  it("ignores other statuses", () => {
    expect(classifyStatus(400)).toBe("ignore");
    expect(classifyStatus(401)).toBe("ignore");
    expect(classifyStatus(500)).toBe("ignore");
    expect(classifyStatus(502)).toBe("ignore");
  });
  it("keys buckets by UTC date", () => {
    expect(utcDay(new Date("2026-12-06T23:59:59Z"))).toBe("2026-12-06");
    expect(utcDay(new Date("2026-12-07T00:00:00Z"))).toBe("2026-12-07");
  });
});

describe("counting store", () => {
  it("starts empty and round-trips through the file", () => {
    const dir = trackDir(fs.mkdtempSync(path.join(os.tmpdir(), "orca-count-")));
    expect(buildStats(dir, new Date("2026-12-06T12:00:00Z"))).toMatchObject({
      day: "2026-12-06",
      free_used: 0,
      paid_used: 0,
      lifetime: expect.objectContaining({ free_used: 0 }),
    });
    recordRequest(dir, "m-free", 200, new Date("2026-12-06T12:00:00Z"));
    const stats = buildStats(dir, new Date("2026-12-06T12:00:00Z"));
    expect(stats.free_used).toBe(1);
    expect(stats.by_model).toEqual({ "m-free": 1 });
    expect(stats.lifetime.free_used).toBe(1);
    // Same file, same result: persistence works.
    expect(loadStore(dir).days["2026-12-06"]?.free_used).toBe(1);
  });

  it("splits 2xx vs 429 and free vs paid", () => {
    const dir = trackDir(fs.mkdtempSync(path.join(os.tmpdir(), "orca-count-")));
    const at = new Date("2026-12-06T12:00:00Z");
    recordRequest(dir, "m-free", 200, at);
    recordRequest(dir, "m-free", 429, at);
    recordRequest(dir, "m-paid", 200, at);
    recordRequest(dir, "m-paid", 429, at);
    recordRequest(dir, "m-paid", 500, at); // not counted
    const stats = buildStats(dir, at);
    expect(stats).toMatchObject({ free_used: 1, free_rejected: 1, paid_used: 1, paid_rejected: 1 });
    expect(stats.by_model).toEqual({ "m-free": 2, "m-paid": 2 });
  });

  it("separates UTC days and accumulates lifetime", () => {
    const dir = trackDir(fs.mkdtempSync(path.join(os.tmpdir(), "orca-count-")));
    recordRequest(dir, "m-free", 200, new Date("2026-12-06T23:59:59Z"));
    recordRequest(dir, "m-free", 200, new Date("2026-12-07T00:00:01Z"));
    expect(buildStats(dir, new Date("2026-12-06T12:00:00Z")).free_used).toBe(1);
    expect(buildStats(dir, new Date("2026-12-07T12:00:00Z")).free_used).toBe(1);
    expect(buildStats(dir, new Date("2026-12-07T12:00:00Z")).lifetime.free_used).toBe(2);
  });

  it("recovers from a corrupt counts file", () => {
    const dir = trackDir(fs.mkdtempSync(path.join(os.tmpdir(), "orca-count-")));
    fs.writeFileSync(path.join(dir, "counts.json"), "not json{");
    const stats = buildStats(dir, new Date("2026-12-06T12:00:00Z"));
    expect(stats.free_used).toBe(0);
    recordRequest(dir, "m-free", 200, new Date("2026-12-06T12:00:00Z"));
    expect(buildStats(dir, new Date("2026-12-06T12:00:00Z")).free_used).toBe(1);
  });
});

describe("extractModel", () => {
  it("reads the model field", () => {
    expect(extractModel(Buffer.from(JSON.stringify({ model: "m-free" })))).toBe("m-free");
  });
  it("returns unknown for missing, empty, or non-JSON bodies", () => {
    expect(extractModel(Buffer.from(JSON.stringify({})))).toBe("unknown");
    expect(extractModel(Buffer.from(JSON.stringify({ model: 42 })))).toBe("unknown");
    expect(extractModel(Buffer.from("not json"))).toBe("unknown");
    expect(extractModel(undefined)).toBe("unknown");
  });
});

describe("config", () => {
  it("defaults to 127.0.0.1:8789", () => {
    expect(parsePort(undefined)).toBe(8789);
    expect(parsePort("")).toBe(8789);
    expect(parsePort("  8789 ")).toBe(8789);
    expect(parsePort("65535")).toBe(65535);
    expect(() => parsePort("0")).toThrow();
    expect(() => parsePort("8788.5")).toThrow();
    expect(() => parsePort("garbage")).toThrow();
    expect(() => parsePort("1e3")).toThrow();
    expect(() => parsePort("+8789")).toThrow();
  });
  it("restricts hosts to loopback", () => {
    expect(parseHost("127.0.0.1")).toBe("127.0.0.1");
    expect(parseHost("127.9.9.9")).toBe("127.9.9.9");
    expect(parseHost("::1")).toBe("::1");
    expect(parseHost(undefined)).toBe("127.0.0.1");
    expect(parseHost("")).toBe("127.0.0.1");
    expect(() => parseHost("0.0.0.0")).toThrow();
    expect(() => parseHost("example.com")).toThrow();
  });
  it("validates the sk-orca- key shape", () => {
    expect(validateCredentials(TEST_API_KEY)).toBe(true);
    expect(validateCredentials("short")).toBe(false);
    expect(validateCredentials("")).toBe(false);
    expect(validateCredentials("Bearer xyz")).toBe(false);
    // Another provider's key is not ours, even if long.
    expect(validateCredentials("sk-orca-short")).toBe(false);
  });
});

describe("readSecret", () => {
  const ENV_NAME = "ORCA_PROXY_TEST_SECRET_XYZ";
  let dir: string;
  beforeEach(() => {
    dir = trackDir(fs.mkdtempSync(path.join(os.tmpdir(), "proxy-test-")));
  });
  afterEach(() => {
    delete process.env[ENV_NAME];
  });

  it("prefers env over the file", () => {
    fs.writeFileSync(path.join(dir, "tok"), "  file-val  \n");
    process.env[ENV_NAME] = "  env-val ";
    expect(readSecret(ENV_NAME, "tok", process.env, dir)).toBe("env-val");
  });
  it("falls back to the file on whitespace-only env", () => {
    fs.writeFileSync(path.join(dir, "tok"), "file-val");
    process.env[ENV_NAME] = "   ";
    expect(readSecret(ENV_NAME, "tok", process.env, dir)).toBe("file-val");
  });
  it("returns empty string when the file is missing", () => {
    expect(readSecret(ENV_NAME, "tok", process.env, dir)).toBe("");
  });
  it("propagates file read errors instead of masking them", () => {
    fs.mkdirSync(path.join(dir, "tok"));
    expect(() => readSecret(ENV_NAME, "tok", process.env, dir)).toThrow();
  });
});

describe("routing", () => {
  it("strips /v1 and detects counted completions endpoints", () => {
    expect(parseTargetUrl("/v1/chat/completions", "POST")).toMatchObject({
      subPath: "/chat/completions",
      isCounted: true,
    });
    expect(parseTargetUrl("/v1/responses", "POST")).toMatchObject({
      subPath: "/responses",
      isCounted: true,
    });
    expect(parseTargetUrl("/chat/completions/", "POST")?.isCounted).toBe(true);
  });
  it("forwards only completions POSTs and model GETs", () => {
    expect(parseTargetUrl("/v1/chat/completions", "POST")?.isForwarded).toBe(true);
    expect(parseTargetUrl("/v1/models", "GET")).toMatchObject({ isCounted: false, isForwarded: true });
    expect(parseTargetUrl("/v1/models/deepseek/deepseek-v4-flash", "GET")?.isForwarded).toBe(true);
    expect(parseTargetUrl("/v1/messages", "POST")).toMatchObject({
      subPath: "/messages",
      isCounted: false,
      isForwarded: false,
    });
    expect(parseTargetUrl("/v1/chat/completions", "GET")).toMatchObject({ isCounted: false, isForwarded: false });
    expect(parseTargetUrl("/v1/models", "POST")?.isForwarded).toBe(false);
    expect(parseTargetUrl("/v1/modelsx", "GET")?.isForwarded).toBe(false);
    expect(parseTargetUrl("/v1/keys", "GET")?.isForwarded).toBe(false);
  });
  it("rejects traversal and double slashes", () => {
    expect(parseTargetUrl("/v1/../x", "GET")).toBeNull();
    expect(parseTargetUrl("//v1/x", "GET")).toBeNull();
    expect(parseTargetUrl("/v1/./x", "GET")).toBeNull();
  });
  it("exposes an allowlist of methods", () => {
    expect(ALLOWED_METHODS.has("GET")).toBe(true);
    expect(ALLOWED_METHODS.has("POST")).toBe(true);
    expect(ALLOWED_METHODS.has("TRACE")).toBe(false);
    expect(ALLOWED_METHODS.has("DELETE")).toBe(false);
    expect(ALLOWED_METHODS.has("PUT")).toBe(false);
    expect(ALLOWED_METHODS.has("CONNECT")).toBe(false);
  });
  it("rejects browser-marked requests", () => {
    const base = { socket: { localPort: 8789 }, headers: { host: "127.0.0.1:8789" } };
    expect(isLocalRequest(base as never, "127.0.0.1", 8789)).toBe(true);
    expect(
      isLocalRequest({ ...base, headers: { host: "127.0.0.1:8789", origin: "http://x" } } as never, "127.0.0.1", 8789),
    ).toBe(false);
    expect(
      isLocalRequest(
        { ...base, headers: { host: "127.0.0.1:8789", "sec-fetch-site": "same-origin" } } as never,
        "127.0.0.1",
        8789,
      ),
    ).toBe(false);
    expect(isLocalRequest({ ...base, headers: { host: "evil:1" } } as never, "127.0.0.1", 8789)).toBe(false);
  });
});

describe("proxy integration", () => {
  it("answers /healthz locally without upstream or credentials", async () => {
    const fetchImpl = vi.fn(async () => new Response("should not happen", { status: 500 }));
    const base = await listen(
      createProxyServer(testConfig(), { fetchImpl, readSecrets: () => ({ apiKey: "", localToken: "" }) }),
    );
    const res = await fetch(`${base}/healthz`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("answers /stats locally with an empty shape and no credentials", async () => {
    const fetchImpl = vi.fn(async () => new Response("should not happen", { status: 500 }));
    const config = testConfig();
    const base = await listen(
      createProxyServer(config, {
        fetchImpl,
        readSecrets: () => ({ apiKey: "", localToken: "" }),
        now: () => new Date("2026-12-06T12:00:00Z"),
      }),
    );
    const res = await fetch(`${base}/stats`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      day: "2026-12-06",
      free_used: 0,
      free_rejected: 0,
      paid_used: 0,
      paid_rejected: 0,
      by_model: {},
      lifetime: {
        free_used: 0,
        free_rejected: 0,
        paid_used: 0,
        paid_rejected: 0,
        by_model: {},
      },
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("rejects browser requests with 403", async () => {
    const fetchImpl = vi.fn(async () => new Response("{}", { status: 200 }));
    const config = testConfig();
    const base = await listen(createProxyServer(config, proxyDeps(fetchImpl)));
    const res = await authFetch(`${base}/v1/models`, { headers: { Origin: "http://evil" } });
    expect(res.status).toBe(403);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("counts a free call and a paid call in /stats", async () => {
    const fetchImpl = vi.fn(async () => okJson({ ok: true }));
    const config = testConfig();
    const at = new Date("2026-12-06T12:00:00Z");
    const base = await listen(createProxyServer(config, proxyDeps(fetchImpl, () => at)));
    for (const model of ["deepseek/deepseek-v4-flash-free", "deepseek/deepseek-v4-flash"]) {
      const res = await authFetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model, messages: [{ role: "user", content: "hi" }] }),
      });
      expect(res.status).toBe(200);
    }
    const stats = (await (await fetch(`${base}/stats`)).json()) as Record<string, unknown>;
    expect(stats).toMatchObject({
      day: "2026-12-06",
      free_used: 1,
      free_rejected: 0,
      paid_used: 1,
      by_model: { "deepseek/deepseek-v4-flash-free": 1, "deepseek/deepseek-v4-flash": 1 },
    });
  });

  it("counts 429s as rejected and other errors as uncounted", async () => {
    let status = 429;
    const fetchImpl = vi.fn(async () => new Response("limited", { status }));
    const config = testConfig();
    const at = new Date("2026-12-06T12:00:00Z");
    const base = await listen(createProxyServer(config, proxyDeps(fetchImpl, () => at)));
    const post = (model: string) =>
      authFetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model, messages: [] }),
      });
    expect((await post("m-free")).status).toBe(429);
    status = 500;
    expect((await post("m-free")).status).toBe(500);
    const stats = (await (await fetch(`${base}/stats`)).json()) as Record<string, unknown>;
    expect(stats).toMatchObject({ free_used: 0, free_rejected: 1, paid_used: 0, paid_rejected: 0 });
    expect(stats["by_model"]).toEqual({ "m-free": 1 });
  });

  it("counts /responses and does not forward /messages", async () => {
    const fetchImpl = vi.fn(async () => okJson({}));
    const config = testConfig();
    const at = new Date("2026-12-06T12:00:00Z");
    const base = await listen(createProxyServer(config, proxyDeps(fetchImpl, () => at)));
    const post = (reqPath: string) =>
      authFetch(`${base}${reqPath}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "m-free", messages: [] }),
      });
    expect((await post("/v1/responses")).status).toBe(200);
    expect((await post("/v1/messages")).status).toBe(404);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const stats = (await (await fetch(`${base}/stats`)).json()) as Record<string, unknown>;
    expect(stats).toMatchObject({ free_used: 1 });
    expect(stats["by_model"]).toEqual({ "m-free": 1 });
  });

  it("counts requests with an unreadable model as paid unknown", async () => {
    const fetchImpl = vi.fn(async () => okJson({}));
    const config = testConfig();
    const at = new Date("2026-12-06T12:00:00Z");
    const base = await listen(createProxyServer(config, proxyDeps(fetchImpl, () => at)));
    const res = await authFetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [] }),
    });
    expect(res.status).toBe(200);
    const stats = (await (await fetch(`${base}/stats`)).json()) as Record<string, unknown>;
    expect(stats).toMatchObject({ paid_used: 1 });
    expect(stats["by_model"]).toEqual({ unknown: 1 });
  });

  it("forwards request bytes byte-for-byte (no normalization)", async () => {
    let seenBody = "";
    const fetchImpl = vi.fn(async (_url: unknown, init: unknown) => {
      seenBody = String((init as { body: unknown }).body);
      return okJson({ ok: true });
    });
    const config = testConfig();
    const base = await listen(createProxyServer(config, proxyDeps(fetchImpl)));
    // Odd spacing: a parse-then-reserialize proxy would not reproduce this.
    const raw = '{"model" :  "m" ,"messages" : [{"role" : "user" , "content" : "hi"}]}';
    const res = await authFetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: raw,
    });
    expect(res.status).toBe(200);
    expect(seenBody).toBe(raw);
  });

  it("streams SSE chunks before the upstream finishes", async () => {
    // The second chunk is gated: the client must receive the first chunk
    // before the upstream even produces the second. A buffering proxy would
    // deadlock here (its response could not start), failing the test.
    let releaseSecond!: () => void;
    const secondGate = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    let pulls = 0;
    const stream = new ReadableStream({
      async pull(c) {
        pulls += 1;
        if (pulls === 1) {
          c.enqueue(new TextEncoder().encode('data: {"a":1}\n\n'));
        } else {
          await secondGate;
          c.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
          c.close();
        }
      },
    });
    const fetchImpl = vi.fn(async () => new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }));
    const config = testConfig();
    const base = await listen(createProxyServer(config, proxyDeps(fetchImpl)));
    const res = await authFetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "m", messages: [], stream: true }),
    });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toContain('{"a":1}');
    releaseSecond();
    let rest = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      rest += new TextDecoder().decode(value);
    }
    expect(rest).toContain("[DONE]");
  });

  it("forwards set-cookie instead of dropping it", async () => {
    const fetchImpl = vi.fn(
      async () => new Response("{}", { status: 200, headers: { "set-cookie": "aff=1; Path=/" } }),
    );
    const config = testConfig();
    const base = await listen(createProxyServer(config, proxyDeps(fetchImpl)));
    const res = await authFetch(`${base}/v1/models`);
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toContain("aff=1");
  });

  it("enforces the body limit", async () => {
    const fetchImpl = vi.fn(async () => new Response("{}", { status: 200 }));
    const config = testConfig({ maxBodyBytes: 10 });
    const base = await listen(
      createProxyServer(config, proxyDeps(fetchImpl)),
    );
    const res = await authFetch(`${base}/v1/chat/completions`, { method: "POST", body: "0123456789abcdef" });
    expect(res.status).toBe(413);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("enforces the body limit on chunked uploads without Content-Length", async () => {
    const fetchImpl = vi.fn(async () => new Response("{}", { status: 200 }));
    const config = testConfig({ maxBodyBytes: 10 });
    const base = await listen(
      createProxyServer(config, proxyDeps(fetchImpl)),
    );
    const big = new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode("0123456789abcdef"));
        c.close();
      },
    });
    const res = await authFetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: big as never,
      duplex: "half" as const,
    });
    expect(res.status).toBe(413);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("accepts a chunked body exactly at the limit", async () => {
    const fetchImpl = vi.fn(async () => new Response("{}", { status: 200 }));
    const config = testConfig({ maxBodyBytes: 16 });
    const base = await listen(
      createProxyServer(config, proxyDeps(fetchImpl)),
    );
    const exact = new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode("0123456789abcdef"));
        c.close();
      },
    });
    const res = await authFetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: exact as never,
      duplex: "half" as const,
    });
    expect(res.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("replaces client auth and forwards only allowlisted headers", async () => {
    let seenUrl = "";
    let seenAuth: string | null = null;
    let seenAccept: string | null = null;
    let seenAffinity: string | null = null;
    let seenCustom: string | null = null;
    let seenContentType: string | null = null;
    const fetchImpl = vi.fn(async (url: unknown, init: unknown) => {
      seenUrl = String(url);
      const h = new Headers((init as { headers: Headers }).headers);
      seenAuth = h.get("authorization");
      seenAccept = h.get("accept");
      seenAffinity = h.get("x-session-affinity");
      seenCustom = h.get("x-custom");
      seenContentType = h.get("content-type");
      return okJson({});
    });
    const config = testConfig();
    const base = await listen(createProxyServer(config, proxyDeps(fetchImpl)));
    const res = await authFetch(`${base}/v1/chat/completions?x=1&y=2`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${TEST_LOCAL_TOKEN}`,
        accept: "application/json",
        "x-session-affinity": "abc",
        "x-custom": "drop-me",
        "content-type": "application/json",
      },
      body: JSON.stringify({ model: "m", messages: [] }),
    });
    expect(res.status).toBe(200);
    expect(seenAuth).toBe(`Bearer ${TEST_API_KEY}`);
    expect(seenAccept).toBe("application/json");
    expect(seenAffinity).toBe("abc");
    expect(seenCustom).toBeNull();
    expect(seenContentType).toBe("application/json");
    expect(seenUrl).toBe("https://api.orcarouter.ai/v1/chat/completions?x=1&y=2");
  });

  it("drops headers named in the Connection header", async () => {
    let seenAccept: string | null = "unset";
    const fetchImpl = vi.fn(async (_url: unknown, init: unknown) => {
      seenAccept = new Headers((init as { headers: Headers }).headers).get("accept");
      return new Response("{}", { status: 200 });
    });
    const config = testConfig();
    const base = await listen(createProxyServer(config, proxyDeps(fetchImpl)));
    const res = await rawRequest(portOf(base), "POST", "/v1/chat/completions", {
      ...AUTH,
      connection: "accept",
      accept: "should-be-dropped",
      "content-type": "application/json",
    }, JSON.stringify({ a: 1 }));
    expect(res.status).toBe(200);
    expect(seenAccept).toBeNull();
  });

  it("rejects TRACE with 405 and an Allow header", async () => {
    const fetchImpl = vi.fn(async () => new Response("{}", { status: 200 }));
    const config = testConfig();
    const base = await listen(createProxyServer(config, proxyDeps(fetchImpl)));
    const res = await rawRequest(portOf(base), "TRACE", "/v1/models");
    expect(res.status).toBe(405);
    expect(res.headers["allow"]).toContain("GET");
    expect(res.headers["allow"]).toContain("POST");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("accepts localhost Host", async () => {
    const fetchImpl = vi.fn(async () => new Response("should not happen", { status: 500 }));
    const config = testConfig();
    const base = await listen(createProxyServer(config, proxyDeps(fetchImpl)));
    const res = await rawRequest(portOf(base), "GET", "/healthz", { host: `localhost:${portOf(base)}` });
    expect(res.status).toBe(200);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("rejects compressed request bodies", async () => {
    const fetchImpl = vi.fn(async () => new Response("{}", { status: 200 }));
    const config = testConfig();
    const base = await listen(createProxyServer(config, proxyDeps(fetchImpl)));
    const res = await authFetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-encoding": "gzip", "content-type": "text/plain" },
      body: "hello",
    });
    expect(res.status).toBe(415);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("returns 500 for an invalid API key", async () => {
    const fetchImpl = vi.fn(async () => new Response("{}", { status: 200 }));
    const config = testConfig();
    const base = await listen(
      createProxyServer(config, {
        fetchImpl: fetchImpl as never,
        readSecrets: () => ({ apiKey: "short", localToken: TEST_LOCAL_TOKEN }),
      }),
    );
    const res = await authFetch(`${base}/v1/models`);
    expect(res.status).toBe(500);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("returns 500 when credentials cannot be read", async () => {
    const fetchImpl = vi.fn(async () => new Response("{}", { status: 200 }));
    const config = testConfig();
    const base = await listen(
      createProxyServer(config, {
        fetchImpl: fetchImpl as never,
        readSecrets: () => {
          throw new Error("EACCES");
        },
      }),
    );
    const res = await authFetch(`${base}/v1/models`);
    expect(res.status).toBe(500);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("returns 502 when the upstream request fails", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("boom");
    });
    const config = testConfig();
    const base = await listen(createProxyServer(config, proxyDeps(fetchImpl)));
    const res = await authFetch(`${base}/v1/models`);
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "OrcaRouter request failed" });
  });

  it("returns 502 when the upstream redirects (redirects are not followed)", async () => {
    // With redirect: "error", undici surfaces a redirect as a TypeError.
    const fetchImpl = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    const config = testConfig();
    const base = await listen(createProxyServer(config, proxyDeps(fetchImpl)));
    const res = await authFetch(`${base}/v1/models`);
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "OrcaRouter request failed" });
  });

  it("drops set-cookie named in the upstream Connection header", async () => {
    const upstreamHeaders = new Headers({
      "set-cookie": "aff=1; Path=/",
      connection: "set-cookie, keep-alive",
    });
    const fetchImpl = vi.fn(async () => new Response("{}", { status: 200, headers: upstreamHeaders }));
    const config = testConfig();
    const base = await listen(createProxyServer(config, proxyDeps(fetchImpl)));
    const res = await authFetch(`${base}/v1/models`);
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  it("passes non-200 upstream statuses through while stripping hop-by-hop headers", async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response("limited", {
          status: 429,
          headers: {
            "content-type": "text/plain",
            connection: "keep-alive, x-hide",
            "x-hide": "yes",
            "x-keep": "yes",
          },
        }),
    );
    const config = testConfig();
    const base = await listen(createProxyServer(config, proxyDeps(fetchImpl)));
    const res = await authFetch(`${base}/v1/models`);
    expect(res.status).toBe(429);
    expect(await res.text()).toBe("limited");
    expect(res.headers.get("x-keep")).toBe("yes");
    expect(res.headers.get("x-hide")).toBeNull();
  });

  it("handles null-body upstream responses", async () => {
    const fetchImpl = vi.fn(async () => new Response(null, { status: 200 }));
    const config = testConfig();
    const base = await listen(createProxyServer(config, proxyDeps(fetchImpl)));
    const res = await authFetch(`${base}/v1/models`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("");
  });

  it("preserves multiple upstream set-cookie headers", async () => {
    const upstreamHeaders = new Headers();
    upstreamHeaders.append("set-cookie", "a=1; Path=/");
    upstreamHeaders.append("set-cookie", "b=2; Path=/");
    const fetchImpl = vi.fn(async () => new Response("{}", { status: 200, headers: upstreamHeaders }));
    const config = testConfig();
    const base = await listen(createProxyServer(config, proxyDeps(fetchImpl)));
    const res = await authFetch(`${base}/v1/models`);
    expect(res.status).toBe(200);
    expect(res.headers.getSetCookie()).toEqual(["a=1; Path=/", "b=2; Path=/"]);
  });

  it("counts prototype-key model ids as data, not prototype lookups", async () => {
    const fetchImpl = vi.fn(async () => okJson({}));
    const config = testConfig();
    const at = new Date("2026-12-06T12:00:00Z");
    const base = await listen(createProxyServer(config, proxyDeps(fetchImpl, () => at)));
    for (const model of ["toString", "constructor", "__proto__"]) {
      const res = await authFetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model, messages: [] }),
      });
      expect(res.status).toBe(200);
    }
    const stats = (await (await fetch(`${base}/stats`)).json()) as Record<string, unknown>;
    expect(stats).toMatchObject({ paid_used: 3 });
    // Built via JSON.parse: a `{ __proto__: 1 }` literal would set the
    // prototype instead of an own property.
    const expectedByModel = JSON.parse('{"toString":1,"constructor":1,"__proto__":1}');
    expect(stats["by_model"]).toEqual(expectedByModel);
    // The file round-trips as data: no "[native code]" leakage, no lost keys.
    expect(loadStore(config.dataDir).days["2026-12-06"]?.by_model).toEqual(expectedByModel);
  });

  it("forwards non-JSON chat bodies byte-for-byte and counts them as paid unknown", async () => {
    let seenBody = "";
    const fetchImpl = vi.fn(async (_url: unknown, init: unknown) => {
      seenBody = String((init as { body: unknown }).body);
      return okJson({});
    });
    const config = testConfig();
    const at = new Date("2026-12-06T12:00:00Z");
    const base = await listen(createProxyServer(config, proxyDeps(fetchImpl, () => at)));
    const raw = "{not valid json";
    const res = await authFetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: raw,
    });
    expect(res.status).toBe(200);
    expect(seenBody).toBe(raw);
    const stats = (await (await fetch(`${base}/stats`)).json()) as Record<string, unknown>;
    expect(stats).toMatchObject({ paid_used: 1 });
    expect(stats["by_model"]).toEqual({ unknown: 1 });
  });

  it("keeps Connection-stripped content-type stripped", async () => {
    let seenContentType: string | null = "unset";
    const fetchImpl = vi.fn(async (_url: unknown, init: unknown) => {
      seenContentType = new Headers((init as { headers: Headers }).headers).get("content-type");
      return new Response("{}", { status: 200 });
    });
    const config = testConfig();
    const base = await listen(createProxyServer(config, proxyDeps(fetchImpl)));
    const res = await rawRequest(portOf(base), "POST", "/v1/chat/completions", {
      ...AUTH,
      connection: "content-type",
      "content-type": "application/json",
    }, JSON.stringify({ a: 1 }));
    expect(res.status).toBe(200);
    expect(seenContentType).toBeNull();
  });

  it("still proxies when counting fails, and /stats reports 500", async () => {
    // counts.json as a directory: every read/write throws (EISDIR, not ENOENT).
    const dir = trackDir(fs.mkdtempSync(path.join(os.tmpdir(), "orca-count-broken-")));
    fs.mkdirSync(path.join(dir, "counts.json"));
    const config = testConfig({ dataDir: dir });
    const fetchImpl = vi.fn(async () => okJson({}));
    const base = await listen(createProxyServer(config, proxyDeps(fetchImpl)));
    const res = await authFetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "m-free", messages: [] }),
    });
    expect(res.status).toBe(200);
    const stats = await fetch(`${base}/stats`);
    expect(stats.status).toBe(500);
  });

  it("rejects forwarded requests without the local token", async () => {
    const fetchImpl = vi.fn(async () => okJson({}));
    const base = await listen(createProxyServer(testConfig(), proxyDeps(fetchImpl)));
    const post = (headers: Record<string, string>) =>
      fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify({ model: "m-free", messages: [] }),
      });
    expect((await post({})).status).toBe(401);
    expect((await post({ authorization: "Bearer local-proxy" })).status).toBe(401);
    expect((await post({ authorization: `Bearer ${TEST_LOCAL_TOKEN}x` })).status).toBe(401);
    expect((await post({ authorization: TEST_LOCAL_TOKEN })).status).toBe(401);
    const res = await fetch(`${base}/v1/models`);
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe("Bearer");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("returns 500 and forwards nothing when no local token is configured", async () => {
    const fetchImpl = vi.fn(async () => okJson({}));
    const base = await listen(
      createProxyServer(testConfig(), {
        fetchImpl: fetchImpl as never,
        readSecrets: () => ({ apiKey: TEST_API_KEY, localToken: "" }),
      }),
    );
    // An empty token must not match an empty or missing bearer.
    expect((await fetch(`${base}/v1/models`, { headers: { authorization: "Bearer " } })).status).toBe(500);
    expect((await fetch(`${base}/v1/models`)).status).toBe(500);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("does not forward other OrcaRouter endpoints or methods", async () => {
    const fetchImpl = vi.fn(async () => okJson({}));
    const base = await listen(createProxyServer(testConfig(), proxyDeps(fetchImpl)));
    expect((await authFetch(`${base}/v1/keys`)).status).toBe(404);
    expect((await authFetch(`${base}/v1/models`, { method: "POST", body: "{}" })).status).toBe(404);
    expect((await rawRequest(portOf(base), "DELETE", "/v1/models/x", AUTH)).status).toBe(405);
    expect((await rawRequest(portOf(base), "OPTIONS", "/v1/models", AUTH)).status).toBe(405);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("counts over-long model ids as unknown", async () => {
    const fetchImpl = vi.fn(async () => okJson({}));
    const at = new Date("2026-12-06T12:00:00Z");
    const base = await listen(createProxyServer(testConfig(), proxyDeps(fetchImpl, () => at)));
    const res = await authFetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: `${"x".repeat(300)}-free`, messages: [] }),
    });
    expect(res.status).toBe(200);
    const stats = (await (await fetch(`${base}/stats`)).json()) as Record<string, unknown>;
    expect(stats).toMatchObject({ paid_used: 1, free_used: 0 });
    expect(stats["by_model"]).toEqual({ unknown: 1 });
  });

  it("answers HEAD /stats without upstream or credentials", async () => {
    const fetchImpl = vi.fn(async () => new Response("should not happen", { status: 500 }));
    const config = testConfig();
    const base = await listen(
      createProxyServer(config, {
        fetchImpl,
        readSecrets: () => ({ apiKey: "", localToken: "" }),
        now: () => new Date("2026-12-06T12:00:00Z"),
      }),
    );
    const res = await rawRequest(portOf(base), "HEAD", "/stats");
    expect(res.status).toBe(200);
    expect(res.text).toBe("");
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("by_model cap", () => {
  it("tallies model ids past the cap under (other) while totals stay exact", () => {
    const dir = trackDir(fs.mkdtempSync(path.join(os.tmpdir(), "orca-cap-")));
    const at = new Date("2026-12-06T12:00:00Z");
    // Write the store directly: recording 500 requests one by one is slow.
    const byModel: Record<string, number> = {};
    for (let i = 0; i < MAX_MODELS_PER_MAP; i++) byModel[`m${i}`] = 1;
    const counts = { free_used: 0, free_rejected: 0, paid_used: MAX_MODELS_PER_MAP, paid_rejected: 0, by_model: byModel };
    fs.writeFileSync(path.join(dir, "counts.json"), JSON.stringify({ days: { "2026-12-06": counts }, lifetime: counts }));
    recordRequest(dir, "m0", 200, at);
    recordRequest(dir, "brand-new-free", 200, at);
    recordRequest(dir, "another-new", 200, at);
    const stats = buildStats(dir, at);
    expect(stats.paid_used).toBe(MAX_MODELS_PER_MAP + 2);
    expect(stats.free_used).toBe(1);
    expect(stats.by_model["m0"]).toBe(2);
    expect(stats.by_model["brand-new-free"]).toBeUndefined();
    expect(stats.by_model[OTHER_MODELS_KEY]).toBe(2);
    expect(Object.keys(stats.lifetime.by_model).length).toBe(MAX_MODELS_PER_MAP + 1);
  });
});

describe("local token", () => {
  it("validates the token shape", () => {
    expect(validateLocalToken(TEST_LOCAL_TOKEN)).toBe(true);
    expect(validateLocalToken("")).toBe(false);
    expect(validateLocalToken("short")).toBe(false);
    expect(validateLocalToken("has spaces in the middle!")).toBe(false);
  });
  it("matches only an exact Bearer token", () => {
    expect(bearerMatches(`Bearer ${TEST_LOCAL_TOKEN}`, TEST_LOCAL_TOKEN)).toBe(true);
    expect(bearerMatches(`bearer ${TEST_LOCAL_TOKEN}`, TEST_LOCAL_TOKEN)).toBe(true);
    expect(bearerMatches(undefined, TEST_LOCAL_TOKEN)).toBe(false);
    expect(bearerMatches(TEST_LOCAL_TOKEN, TEST_LOCAL_TOKEN)).toBe(false);
    expect(bearerMatches(`Bearer ${TEST_LOCAL_TOKEN} extra`, TEST_LOCAL_TOKEN)).toBe(false);
    expect(bearerMatches("Bearer other-token-0123456789", TEST_LOCAL_TOKEN)).toBe(false);
  });
  it("generates a token once and never overwrites it", () => {
    const dir = path.join(trackDir(fs.mkdtempSync(path.join(os.tmpdir(), "orca-tok-"))), "nested");
    const created = ensureLocalToken(dir, {});
    expect(created).toBe(path.join(dir, "local-token"));
    const token = fs.readFileSync(created!, "utf8");
    expect(token).toBe(token.trim());
    expect(validateLocalToken(token)).toBe(true);
    expect(token.length).toBeGreaterThanOrEqual(43);
    expect(ensureLocalToken(dir, {})).toBeUndefined();
    expect(fs.readFileSync(created!, "utf8").trim()).toBe(token);
    if (process.platform !== "win32") {
      expect(fs.statSync(created!).mode & 0o777).toBe(0o600);
      expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    }
  });
  it("skips generation when ORCA_PROXY_TOKEN is set", () => {
    const dir = trackDir(fs.mkdtempSync(path.join(os.tmpdir(), "orca-tok-")));
    expect(ensureLocalToken(dir, { ORCA_PROXY_TOKEN: TEST_LOCAL_TOKEN })).toBeUndefined();
    expect(fs.existsSync(path.join(dir, "local-token"))).toBe(false);
  });
  it("flags group/world-readable secret files on POSIX only", () => {
    const dir = trackDir(fs.mkdtempSync(path.join(os.tmpdir(), "orca-perm-")));
    const keyFile = path.join(dir, "api-key");
    fs.writeFileSync(keyFile, TEST_API_KEY);
    expect(looseSecretFiles(dir, "win32")).toEqual([]);
    if (process.platform !== "win32") {
      fs.chmodSync(keyFile, 0o644);
      expect(looseSecretFiles(dir)).toEqual([keyFile]);
      fs.chmodSync(keyFile, 0o600);
      expect(looseSecretFiles(dir)).toEqual([]);
    }
  });
});

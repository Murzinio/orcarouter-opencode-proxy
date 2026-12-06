import http from "node:http";
import { pathToFileURL } from "node:url";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  API_KEY_FILE,
  LOCAL_TOKEN_FILE,
  MAX_BODY_BYTES,
  UPSTREAM_BASE,
  bearerMatches,
  ensureDataDir,
  ensureLocalToken,
  loadConfig,
  looseSecretFiles,
  readSecret,
  validateCredentials,
  validateLocalToken,
  type ProxyConfig,
} from "./config.js";
import { buildStats, recordRequest } from "./counting.js";

// GET/HEAD for /healthz, /stats and /models; POST for completions. Nothing
// the proxy forwards needs another method, so nothing else gets the key.
export const ALLOWED_METHODS = new Set(["GET", "HEAD", "POST"]);

const FORWARD_REQUEST_HEADERS = ["accept", "content-type", "x-session-affinity"] as const;

// Hop-by-hop and framing headers that must not be forwarded. Unlike the
// original proxy.mjs this lineage copies, set-cookie IS forwarded: dropping it
// can silently break upstream session affinity, and it is safe here because no
// browser can reach this proxy (browsers are rejected by isLocalRequest) and
// undici keeps no cookie jar, so cookies can never leak into another client's
// requests.
const OMIT_RESPONSE_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "content-length",
  "content-encoding",
]);

const TARGET_RE = /^(\/[A-Za-z0-9._~@/-]*)(\?[^#]*)?$/;
const DOT_SEGMENT_RE = /(?:^|\/)\.{1,2}(?:\/|$)/;

// Paths whose POSTs are forwarded and counted. Besides these, only GET
// /models and GET /models/<id> are forwarded; every other OrcaRouter
// endpoint (account, keys, Anthropic-style /messages, …) answers 404 here so
// a local client cannot reach it with the real key.
const COUNTED_PATHS = new Set(["/chat/completions", "/responses"]);

/** Longest model id recorded by name; longer ones count as "unknown". */
export const MAX_MODEL_ID_LENGTH = 200;

export interface ParsedTarget {
  /** Path after stripping an optional /v1 prefix. */
  subPath: string;
  /** Raw query string including leading ?, or "". */
  search: string;
  /** True for POSTs to a counted completions endpoint. */
  isCounted: boolean;
  /** True when the method + path may be forwarded upstream. */
  isForwarded: boolean;
}

function singleHeader(value: string | string[] | undefined): string | undefined {
  if (value === undefined) return undefined;
  return Array.isArray(value) ? value.join(", ") : value;
}

function contentLengthOf(headers: http.IncomingHttpHeaders): number | undefined {
  const raw = headers["content-length"];
  const first = Array.isArray(raw) ? raw[0] : raw;
  if (first === undefined) return undefined;
  const n = Number(first.trim());
  return Number.isFinite(n) ? n : undefined;
}

export function parseTargetUrl(url: string | undefined, method: string | undefined): ParsedTarget | null {
  const target = TARGET_RE.exec(url ?? "");
  if (target === null || target[1] === undefined) return null;
  const rawPath = target[1];
  if (rawPath.includes("//") || DOT_SEGMENT_RE.test(rawPath)) return null;
  const subPath = rawPath.replace(/^\/v1(?=\/|$)/, "") || "/";
  const normalized = subPath.replace(/\/$/, "") || "/";
  const isCounted = method === "POST" && COUNTED_PATHS.has(normalized);
  const isModels = normalized === "/models" || normalized.startsWith("/models/");
  return {
    subPath,
    search: target[2] ?? "",
    isCounted,
    isForwarded: isCounted || (method === "GET" && isModels),
  };
}

export function isLocalRequest(
  req: Pick<http.IncomingMessage, "headers" | "socket">,
  hostLiteral: string,
  localPort: number | undefined,
): boolean {
  const host = singleHeader(req.headers.host)?.toLowerCase();
  if (localPort === undefined) return false;
  const localHosts = [`${hostLiteral}:${localPort}`, `localhost:${localPort}`];
  if (localPort === 80) localHosts.push(hostLiteral, "localhost");
  if (host === undefined || !localHosts.includes(host)) return false;
  // Browsers always send Origin on POST and Sec-Fetch-Site on fetch; curl
  // and Node send neither. Presence of either means "not a plain local tool".
  if (req.headers.origin !== undefined || req.headers["sec-fetch-site"] !== undefined) return false;
  return true;
}

export function sendError(res: http.ServerResponse, status: number, message: string): void {
  res.writeHead(status, { "Content-Type": "application/json", Connection: "close" });
  res.end(JSON.stringify({ error: message }));
}

/** Best-effort model id for counting; "unknown" when the body has no string model. */
export function extractModel(body: Buffer | string | undefined): string {
  if (body === undefined) return "unknown";
  try {
    const parsed: unknown = JSON.parse(body.toString("utf8"));
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      const model = (parsed as Record<string, unknown>)["model"];
      // Length-capped: the id becomes a key in counts.json, and an
      // unbounded client string must not bloat the file.
      if (typeof model === "string" && model.length > 0 && model.length <= MAX_MODEL_ID_LENGTH) return model;
    }
  } catch {
    // Not JSON (or not UTF-8): forwarded untouched, counted as unknown.
  }
  return "unknown";
}

async function readBody(req: http.IncomingMessage, maxBytes: number): Promise<Buffer | undefined | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    size += buf.length;
    if (size > maxBytes) return null;
    chunks.push(buf);
  }
  return size === 0 ? undefined : Buffer.concat(chunks, size);
}

export interface ProxyDeps {
  fetchImpl?: typeof fetch;
  readSecrets?: () => { apiKey: string; localToken: string };
  now?: () => Date;
}

export function createProxyServer(config: ProxyConfig, deps: ProxyDeps = {}): http.Server {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now ?? (() => new Date());
  const readSecrets =
    deps.readSecrets ??
    (() => ({
      apiKey: readSecret("ORCAROUTER_API_KEY", API_KEY_FILE, process.env, config.dataDir),
      localToken: readSecret("ORCA_PROXY_TOKEN", LOCAL_TOKEN_FILE, process.env, config.dataDir),
    }));

  const server = http.createServer((req, res) => {
    void handleRequest(req, res).catch(() => {
      if (!res.headersSent && !res.destroyed) sendError(res, 502, "OrcaRouter request failed");
      else if (!res.writableFinished) res.destroy();
    });
  });

  async function handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (!isLocalRequest(req, config.hostLiteral, req.socket.localPort)) {
      sendError(res, 403, "Only local, non-browser requests are accepted");
      return;
    }

    if (req.method === undefined || !ALLOWED_METHODS.has(req.method)) {
      res.writeHead(405, {
        "Content-Type": "application/json",
        Connection: "close",
        Allow: [...ALLOWED_METHODS].join(", "),
      });
      res.end(JSON.stringify({ error: "Method not allowed" }));
      return;
    }

    const parsed = parseTargetUrl(req.url, req.method);
    if (parsed === null) {
      sendError(res, 400, "Invalid request path");
      return;
    }

    // Local health check: no credentials, no upstream cost.
    if ((req.method === "GET" || req.method === "HEAD") && parsed.subPath.replace(/\/$/, "") === "/healthz") {
      const body = JSON.stringify({ ok: true });
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(body),
        Connection: "close",
      });
      res.end(req.method === "HEAD" ? undefined : body);
      return;
    }

    // Local stats: no credentials, no upstream cost, no secrets in the output.
    if ((req.method === "GET" || req.method === "HEAD") && parsed.subPath.replace(/\/$/, "") === "/stats") {
      let stats;
      try {
        stats = buildStats(config.dataDir, now());
      } catch (err) {
        console.error(`stats read failed: ${(err as Error).message}`);
        sendError(res, 500, "Could not read usage stats");
        return;
      }
      const body = JSON.stringify(stats);
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(body),
        Connection: "close",
      });
      res.end(req.method === "HEAD" ? undefined : body);
      return;
    }

    const contentEncoding = singleHeader(req.headers["content-encoding"])?.trim().toLowerCase();
    if (contentEncoding !== undefined && contentEncoding !== "" && contentEncoding !== "identity") {
      sendError(res, 415, "Compressed request bodies are unsupported");
      return;
    }
    const declaredLength = contentLengthOf(req.headers);
    if (declaredLength !== undefined && declaredLength > config.maxBodyBytes) {
      sendError(res, 413, `Request body exceeds ${config.maxBodyBytes / (1024 * 1024)} MiB`);
      return;
    }

    let secrets: { apiKey: string; localToken: string };
    try {
      secrets = readSecrets();
    } catch {
      sendError(res, 500, "Could not read OrcaRouter credentials");
      return;
    }
    if (!validateLocalToken(secrets.localToken)) {
      sendError(res, 500, "Missing or invalid local proxy token");
      return;
    }
    // Every forwarded request spends the real key, so every one must prove it
    // holds the local token. /healthz and /stats above stay open: they expose
    // nothing but counters.
    if (!bearerMatches(singleHeader(req.headers.authorization), secrets.localToken)) {
      res.writeHead(401, { "Content-Type": "application/json", Connection: "close", "WWW-Authenticate": "Bearer" });
      res.end(JSON.stringify({ error: "Missing or wrong local proxy token" }));
      return;
    }
    if (!parsed.isForwarded) {
      sendError(res, 404, "Endpoint not forwarded by this proxy");
      return;
    }
    if (!validateCredentials(secrets.apiKey)) {
      sendError(res, 500, "Missing or invalid OrcaRouter API key");
      return;
    }

    const upstreamUrl = `${UPSTREAM_BASE}${parsed.subPath}${parsed.search}`;

    const controller = new AbortController();
    res.once("close", () => {
      if (!res.writableFinished) controller.abort();
    });

    const body = await readBody(req, config.maxBodyBytes);
    if (body === null) {
      if (!res.destroyed) sendError(res, 413, `Request body exceeds ${config.maxBodyBytes / (1024 * 1024)} MiB`);
      return;
    }
    // No normalization: OrcaRouter speaks OpenAI natively, so the bytes pass
    // through untouched. The model id is read best-effort for counting only.
    const model = parsed.isCounted ? extractModel(body) : undefined;

    const headers = new Headers({ Authorization: `Bearer ${secrets.apiKey}` });
    const connectionHeaders = new Set(
      (singleHeader(req.headers.connection) ?? "").toLowerCase().split(",").map((n) => n.trim()).filter(Boolean),
    );
    for (const name of FORWARD_REQUEST_HEADERS) {
      if (connectionHeaders.has(name)) continue;
      const value = singleHeader(req.headers[name]);
      if (value !== undefined) headers.set(name, value);
    }
    // No content-type fallback: when Connection names content-type, the loop
    // above strips it on purpose and it must stay stripped (hop-by-hop).

    let upstream: Response;
    try {
      upstream = await fetchImpl(upstreamUrl, {
        method: req.method,
        headers,
        body: req.method === "GET" || req.method === "HEAD" ? undefined : body,
        redirect: "error",
        signal: controller.signal,
      });
    } catch (err) {
      if (controller.signal.aborted || res.destroyed) return;
      // Undici reports a bare `TypeError: fetch failed`; the actionable part
      // (ECONNREFUSED, ENOTFOUND, …) lives on `.cause`. Neither carries secrets.
      const cause = (err as { cause?: unknown } | null | undefined)?.cause;
      const detail =
        typeof cause === "string"
          ? cause
          : ((cause as { code?: unknown } | null | undefined)?.code ??
            (err as Error | null | undefined)?.message ??
            String(err));
      console.error(`upstream request failed: ${String(detail)}`);
      if (!res.headersSent) sendError(res, 502, "OrcaRouter request failed");
      else res.destroy();
      return;
    }

    if (model !== undefined) {
      try {
        recordRequest(config.dataDir, model, upstream.status, now());
      } catch (err) {
        // Counting must never break proxying; the request already happened.
        console.error(`counting failed: ${(err as Error).message}`);
      }
    }

    const outHeaders: http.OutgoingHttpHeaders = Object.create(null);
    const upstreamConnection = new Set(
      (upstream.headers.get("connection") ?? "").toLowerCase().split(",").map((n) => n.trim()).filter(Boolean),
    );
    upstream.headers.forEach((v, k) => {
      if (k === "set-cookie") return; // handled below to preserve multiples
      if (OMIT_RESPONSE_HEADERS.has(k) || upstreamConnection.has(k)) return;
      outHeaders[k] = v;
    });
    const cookies =
      typeof upstream.headers.getSetCookie === "function" ? upstream.headers.getSetCookie() : [];
    // set-cookie survives only when the upstream did not declare it hop-by-hop.
    if (cookies.length > 0 && !upstreamConnection.has("set-cookie")) outHeaders["set-cookie"] = cookies;

    res.writeHead(upstream.status, outHeaders);
    if (upstream.body !== null) {
      res.flushHeaders();
      try {
        await pipeline(Readable.fromWeb(upstream.body as import("node:stream/web").ReadableStream), res);
      } catch {
        if (!res.writableFinished) res.destroy();
      }
    } else {
      res.end();
    }
  }

  return server;
}

export function startFromEnv(): http.Server {
  const config = loadConfig(process.env);
  ensureDataDir(config.dataDir);
  const generated = ensureLocalToken(config.dataDir);
  if (generated !== undefined) {
    console.log(`orcarouter-proxy: generated a local token in ${generated}; point OpenCode's apiKey at it (see README)`);
  }
  // Fail fast: an empty or malformed token (env or file) would otherwise turn
  // every forwarded request into a 500 with no hint at startup.
  if (!validateLocalToken(readSecret("ORCA_PROXY_TOKEN", LOCAL_TOKEN_FILE, process.env, config.dataDir))) {
    throw new Error(
      `the local token (ORCA_PROXY_TOKEN or ${LOCAL_TOKEN_FILE} in ${config.dataDir}) must be 16-512 characters of [A-Za-z0-9._~+/=-]; delete the file to regenerate it`,
    );
  }
  for (const file of looseSecretFiles(config.dataDir)) {
    console.warn(`orcarouter-proxy: WARNING ${file} is readable by other users; run chmod 600 on it`);
  }
  const server = createProxyServer(config);
  server.on("error", (err: NodeJS.ErrnoException) => {
    // Every listen-phase failure (EADDRINUSE, EADDRNOTAVAIL, EACCES, …) is
    // fatal: staying alive without a listener looks healthy to a supervisor
    // while serving nothing.
    if (err.code === "EADDRINUSE") {
      console.error(`orcarouter-proxy: ${config.host}:${config.port} is already in use`);
    } else {
      console.error(`orcarouter-proxy server error: ${err.message}`);
    }
    process.exit(1);
  });
  server.listen(config.port, config.host, () => {
    const addr = server.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : config.port;
    console.log(`orcarouter-proxy listening on http://${config.hostLiteral}:${port}/v1 (max body ${MAX_BODY_BYTES} bytes)`);
  });
  const shutdown = () => {
    server.close(() => process.exit(0));
    // An in-flight upstream SSE stream would otherwise hold the process open
    // forever; force connections closed after a short grace period.
    setTimeout(() => server.closeAllConnections(), 1000).unref();
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  return server;
}

function invokedPathMatches(moduleUrl: string, invokedPath: string): boolean {
  if (moduleUrl === pathToFileURL(invokedPath).href) return true;
  // `node dist/proxy` (extensionless) resolves and runs the file, but then
  // argv[1] lacks the extension and the check above misses it.
  return moduleUrl === pathToFileURL(`${invokedPath}.js`).href;
}

const invokedAsScript =
  process.argv[1] !== undefined && invokedPathMatches(import.meta.url, process.argv[1]);

if (invokedAsScript) {
  try {
    startFromEnv();
  } catch (err) {
    console.error(`orcarouter-proxy: ${(err as Error).message}`);
    process.exit(1);
  }
}

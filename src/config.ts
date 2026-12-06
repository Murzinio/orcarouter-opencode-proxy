import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isIPv4 } from "node:net";

export interface ProxyConfig {
  port: number;
  host: string;
  hostLiteral: string;
  /** Directory holding the credential files and counts.json. */
  dataDir: string;
  maxBodyBytes: number;
}

export const DEFAULT_PORT = 8789;
export const MAX_BODY_BYTES = 16 * 1024 * 1024;
export const UPSTREAM_BASE = "https://api.orcarouter.ai/v1";

/** File (in dataDir) holding the OrcaRouter key; env: ORCAROUTER_API_KEY. */
export const API_KEY_FILE = "api-key";
/** File (in dataDir) holding the local bearer token clients must send; env: ORCA_PROXY_TOKEN. */
export const LOCAL_TOKEN_FILE = "local-token";

export function defaultDataDir(env: NodeJS.ProcessEnv = process.env): string {
  return env["ORCA_PROXY_DIR"]?.trim() || path.join(os.homedir(), ".config", "opencode", "orcarouter-proxy");
}

export function parsePort(raw: string | undefined): number {
  // Blank means unset (same rule as ORCA_PROXY_DIR): fall back to the default.
  const text = (raw ?? "").trim() === "" ? String(DEFAULT_PORT) : raw!.trim();
  if (!/^\d+$/.test(text)) {
    throw new Error(`ORCA_PROXY_PORT must be an integer 1-65535, got ${JSON.stringify(raw ?? "")}`);
  }
  const port = Number(text);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw new Error(`ORCA_PROXY_PORT must be an integer 1-65535, got ${JSON.stringify(raw ?? "")}`);
  }
  return port;
}

export function parseHost(raw: string | undefined): string {
  const host = (raw ?? "").trim() === "" ? "127.0.0.1" : raw!.trim();
  if (host !== "::1" && !(isIPv4(host) && host.startsWith("127."))) {
    throw new Error("ORCA_PROXY_HOST must be a loopback IP address (127.x.x.x or ::1)");
  }
  return host;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ProxyConfig {
  const port = parsePort(env["ORCA_PROXY_PORT"]);
  const host = parseHost(env["ORCA_PROXY_HOST"]);
  return {
    port,
    host,
    hostLiteral: host === "::1" ? "[::1]" : host,
    dataDir: defaultDataDir(env),
    maxBodyBytes: MAX_BODY_BYTES,
  };
}

export function readSecret(
  envName: string,
  fileName: string,
  env: NodeJS.ProcessEnv = process.env,
  dataDir?: string,
): string {
  const fromEnv = env[envName]?.trim();
  if (fromEnv) return fromEnv;
  const filePath = path.join(dataDir ?? defaultDataDir(env), fileName);
  // Let read errors (EACCES, EISDIR, …) propagate: the caller reports 500
  // "Could not read OrcaRouter credentials", which diagnoses better than a
  // "Missing or invalid" message. A missing file simply means "no secret".
  if (fs.existsSync(filePath)) return fs.readFileSync(filePath, "utf8").trim();
  return "";
}

// OrcaRouter keys look like `sk-orca-…`. Accept base64url-ish plus a few
// token-safe symbols rather than an exact alphabet so rotation stays working.
const API_KEY_RE = /^sk-orca-[A-Za-z0-9._~+/-]+=*$/;

export function validateCredentials(apiKey: string): boolean {
  return apiKey.length >= 16 && API_KEY_RE.test(apiKey);
}

// The local token is ours: at least 16 header-safe characters. A generated
// one is 43 base64url characters (256 bits).
const LOCAL_TOKEN_RE = /^[A-Za-z0-9._~+/=-]{16,512}$/;

export function validateLocalToken(token: string): boolean {
  return LOCAL_TOKEN_RE.test(token);
}

/**
 * Constant-time check of a request's `Authorization: Bearer <token>` against
 * the configured local token. Hashing first makes the lengths equal, so
 * timingSafeEqual never throws and the length does not leak either.
 */
export function bearerMatches(authorization: string | undefined, expected: string): boolean {
  if (authorization === undefined) return false;
  const match = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(authorization);
  if (match === null || match[1] === undefined) return false;
  const a = crypto.createHash("sha256").update(match[1]).digest();
  const b = crypto.createHash("sha256").update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

/** Create dataDir owner-only (0700 on POSIX; Windows ignores the mode and inherits the profile ACL). */
export function ensureDataDir(dataDir: string): void {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
}

/**
 * Make sure a local token exists. Env wins; otherwise reuse the token file, or
 * generate one (owner-only, never overwriting) on first start. Returns the
 * file path when a token was generated, so the caller can tell the user.
 */
export function ensureLocalToken(dataDir: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env["ORCA_PROXY_TOKEN"]?.trim()) return undefined;
  const filePath = path.join(dataDir, LOCAL_TOKEN_FILE);
  if (fs.existsSync(filePath)) return undefined;
  ensureDataDir(dataDir);
  const token = crypto.randomBytes(32).toString("base64url");
  try {
    // No trailing newline: OpenCode's {file:…} substitution may not trim it.
    fs.writeFileSync(filePath, token, { mode: 0o600, flag: "wx" });
  } catch (err) {
    // Another instance won the race: keep its token.
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return undefined;
    throw err;
  }
  return filePath;
}

/**
 * POSIX only: names the secret files that group or others can read. Windows
 * has no meaningful mode bits here; its profile ACL protects the files.
 */
export function looseSecretFiles(dataDir: string, platform: NodeJS.Platform = process.platform): string[] {
  if (platform === "win32") return [];
  const loose: string[] = [];
  for (const name of [API_KEY_FILE, LOCAL_TOKEN_FILE]) {
    const filePath = path.join(dataDir, name);
    try {
      if ((fs.statSync(filePath).mode & 0o077) !== 0) loose.push(filePath);
    } catch {
      // Missing file: nothing to protect.
    }
  }
  return loose;
}

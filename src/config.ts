import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isIPv4 } from "node:net";

export interface ProxyConfig {
  port: number;
  host: string;
  hostLiteral: string;
  /** Directory holding the credential file and counts.json. */
  dataDir: string;
  maxBodyBytes: number;
}

export const DEFAULT_PORT = 8789;
export const MAX_BODY_BYTES = 16 * 1024 * 1024;
export const UPSTREAM_BASE = "https://api.orcarouter.ai/v1";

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
  const dataDir =
    env["ORCA_PROXY_DIR"]?.trim() ||
    path.join(os.homedir(), ".config", "opencode", "orcarouter-proxy");
  return {
    port,
    host,
    hostLiteral: host === "::1" ? "[::1]" : host,
    dataDir,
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
  const dir =
    dataDir ?? (env["ORCA_PROXY_DIR"]?.trim() || path.join(os.homedir(), ".config", "opencode", "orcarouter-proxy"));
  const filePath = path.join(dir, fileName);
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

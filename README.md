# OpenCode → OrcaRouter counting proxy

A small local Node proxy that lets [OpenCode](https://opencode.ai) use OrcaRouter's OpenAI-compatible API (`https://api.orcarouter.ai/v1`) while recording per-day free/paid usage. TypeScript source, zero runtime dependencies; Node 20.19+ (the vitest toolchain requires it).

OrcaRouter publishes free limits (rpm/rpd per tier at `GET /api/free-package/public`) but no used/remaining API — no `X-RateLimit-*` headers and no way to read how much of a window is left. This proxy supplies the missing used-half: every completions call through it is counted, and `GET /stats` serves per-day counts that AI Meter can read.

Unlike its sibling [opencode-cloudflare-workers-ai-proxy](https://github.com/Murzinio/opencode-cloudflare-workers-ai-proxy), there is nothing to normalize here — OrcaRouter speaks OpenAI natively — so request bytes pass through untouched. This proxy is a **forwarding sidecar whose job is counting**.

## Setup

1. Install and build:

   ```sh
   npm install
   npm run build
   ```

2. Create `~/.config/opencode/orcarouter-proxy/` (or point `ORCA_PROXY_DIR` elsewhere) and put your real key in it:
   - `api-key`: your OrcaRouter API key (`sk-orca-…`)

   Or set `ORCAROUTER_API_KEY` in the environment instead of the file. On Linux/macOS, restrict the key to your user (`chmod 600 api-key`); the proxy warns at startup if `api-key` or `local-token` is readable by other users. On Windows, the file inherits your profile's permissions — keep it under your user profile.

3. Start the proxy:

   ```sh
   npm start
   ```

   On first start the proxy generates `local-token` (owner-only) in the same directory and logs its path. Every forwarded request must carry it as `Authorization: Bearer <token>`; set `ORCA_PROXY_TOKEN` instead if you prefer to manage the token yourself.

   The proxy defaults to `127.0.0.1:8789`. Set `ORCA_PROXY_HOST` to a loopback IP and `ORCA_PROXY_PORT` to a different port if needed (the port must be 1-65535; the host must be `127.x.x.x` or `::1`). Blank or unset variables fall back to these defaults. Set `ORCA_PROXY_DIR` to read credentials and write counts somewhere else.

4. Copy the `orcarouter-proxy` entry from `opencode.provider.json` into the top-level `providers` object in `~/.config/opencode/opencode.json`. Match `baseURL` to the proxy's address and port. Its `apiKey` reads the local token with `{file:~/.config/opencode/orcarouter-proxy/local-token}`; change that path if you use `ORCA_PROXY_DIR`, or use `{env:ORCA_PROXY_TOKEN}` if you set the token through the environment. Then check that `opencode models` lists `orcarouter-proxy/<model>`. The file ships the free models from OrcaRouter's live free-package list plus their paid bases (add more models by copying an entry):
   - `deepseek/deepseek-v4-flash-free`, `deepseek/deepseek-v4.1-flash-free`, `tencent/hy3-free`, `tencent/hy4-preview-free`, `z-ai/glm-5.3-flash-free`
   - `deepseek/deepseek-v4-flash`, `deepseek/deepseek-v4.1-flash`, `tencent/hy3`, `tencent/hy4-preview`, `z-ai/glm-5.3-flash`

`GET /healthz` answers `{"ok":true}` locally without the token or credentials and without touching OrcaRouter. `GET /stats` answers today's counters plus lifetime totals, also without the token (AI Meter reads it; it exposes only counts and model ids), e.g.:

```json
{
  "day": "2026-12-06",
  "free_used": 12,
  "free_rejected": 0,
  "paid_used": 3,
  "paid_rejected": 0,
  "by_model": { "deepseek/deepseek-v4-flash-free": 12, "deepseek/deepseek-v4-flash": 3 },
  "lifetime": { "free_used": 40, "free_rejected": 1, "paid_used": 9, "paid_rejected": 0,
    "by_model": { "deepseek/deepseek-v4-flash-free": 41, "deepseek/deepseek-v4-flash": 9 } }
}
```

`npm test` runs the vitest suite (config, counting, routing, and integration against a mock upstream).

## The counting rule and its limit

A request counts as **free** when the model id ends with `-free` or equals `orcarouter/free`; anything else — including a body with no readable `model` (counted under `"unknown"`) — counts as **paid**. A 2xx upstream status records `*_used`, a 429 records `*_rejected` (you hit the cap); other statuses are forwarded but not counted. `by_model` counts 2xx and 429 together per model for the day.

OrcaRouter's docs warn to check the `pricing` block rather than the name — but also state the `-free` suffix *is* the mark — so the name rule is right for the models OrcaRouter publishes today. It is still a heuristic: if OrcaRouter ever ships a paid model with a `-free` suffix (or vice versa), update `isFreeModel` in `src/counting.ts` rather than silently billing wrong.

Counted endpoints: `POST /chat/completions` and `POST /responses` (with or without the `/v1` prefix). Besides those, only `GET /models` and `GET /models/<id>` are forwarded (uncounted). Every other path — account and key endpoints, Anthropic-style `POST /messages`, … — answers 404 and never reaches OrcaRouter.

Model ids longer than 200 characters are counted as `"unknown"`, and each `by_model` map keeps at most 500 distinct ids; further new ids are tallied under `"(other)"`. The free/paid totals stay exact either way.

Run one proxy instance per data dir: within a process, counting is synchronous and safe, but two instances sharing `counts.json` can read the same totals and overwrite each other's increments. Upstream redirects are not followed — like the Cloudflare proxy, a redirect surfaces as HTTP 502.

## AI Meter integration

AI Meter already tracks OrcaRouter (`providers/orcarouter.json`: wallet + spendable + agent cap + total usage). Its JSON `request` accepts any URL including loopback, so keep the built-in definition and add a **local override** at `%APPDATA%\AIMeter\providers\orcarouter.json` (same `id` replaces the built-in) whose `more` list gains one block:

```json
"request": { "url": "http://127.0.0.1:8789/stats" }
```

with a limit row like `"label": "Free requests today", "short": "m", "balance": "free_used"` (a count, never money — no unit pasted in; `short: "m"` shows it as a counter). If the proxy is down, the row goes stale/cached rather than breaking the card — verify this behaviour with a stopped proxy. Do **not** put the localhost endpoint in the upstream definition — it is personal wiring, not a service endpoint. Restart AI Meter after installing the override and verify the raw file (e.g. `%APPDATA%\AIMeter\orcarouter-more0-raw.json`) holds the expected fields.

## What it cannot count

Any client that bypasses the proxy — the OrcaRouter website, Pi, another host, or OpenCode pointed at `api.orcarouter.ai` directly. Only traffic through `127.0.0.1:8789` is recorded.

## Security notes

- OpenCode never sees the real `sk-orca-…` key: it authenticates to the proxy with the local token, and the proxy swaps in the real key. The repository ignores `api-key`, `local-token` and `counts.json`.
- The proxy listens on loopback, rejects browser requests with `Origin` or `Sec-Fetch-Site` headers, and refuses (401) any forwarded request without the local token, so other local users, processes or URL-fetching services cannot spend your key unless they can read `local-token`. Rotate the token by deleting the file and restarting the proxy (then restart OpenCode).
- Only the routes listed above are forwarded, with `GET`, `HEAD` and `POST` the only accepted methods. Request bodies pass through byte-for-byte; compressed request bodies are rejected, response `set-cookie` headers are forwarded (session affinity), and other hop-by-hop framing headers are stripped.
- No enforcement: the proxy counts up to and past the cap. Blocking at the cap is a follow-up decision, not this tool.

## AI disclosure

This project was written with AI assistance (Muse Spark) from a handoff, mirroring the structure, code style, and tests of [opencode-cloudflare-workers-ai-proxy](https://github.com/Murzinio/opencode-cloudflare-workers-ai-proxy). The free-model list was read live from OrcaRouter's public free-package endpoint. A later security audit and its fixes (local bearer token, forwarded-route allowlist, bounded counts, owner-only secret files, dev-dependency upgrade) were done by Claude (Claude Code, Opus 5.5), which also verified the proxy live against OrcaRouter's free models. Review the code before you give it your OrcaRouter key.

## License

MIT

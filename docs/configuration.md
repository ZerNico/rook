# Configuration

Use **Repositories** for [automation](automation.md) and [file access](coderabbit-config.md#review-scope-and-instructions), **Providers** for model connections and **Settings** for review defaults and limits. Only the server environment can change the listener, storage, root secret or authentication.

## Server environment

The tables show source defaults. The [Docker image](../Dockerfile) and [Compose file](../compose.yaml) set `ROOK_HOST=0.0.0.0`, `ROOK_PORT=3000` and `ROOK_DATA_DIR=/data` inside the container. Compose publishes the port on loopback only.

Set variables under `services.rook.environment` in Compose, then run `docker compose up -d` to recreate the service. A Compose `.env` file alone doesn't forward arbitrary settings into the container. File paths must be readable **inside** the container. For source builds, set variables in the server process environment.

| Variable | Default | Meaning |
| --- | --- | --- |
| `ROOK_HOST` | `127.0.0.1` | Listen address. Keep the port private. |
| `ROOK_PORT` | `3000` | Single HTTP listener, integer from 0 to 65535. Port 0 lets the OS choose. |
| `ROOK_DATA_DIR` | `<repo>/.rook` | SQLite databases, generated root secret and setup token. Use local storage. |
| `ROOK_WEB_DIST` | `<repo>/apps/web/dist` | Directory containing the built web app. |
| `ROOK_POLL_INTERVAL_SECONDS` | `30` | Minimum 15 seconds. The loop adds up to 20% random delay. [Webhooks](automation.md#instant-updates) can trigger earlier polls. |
| `ROOK_SECRET` | Unset | [Root secret](security.md#root-secret) as 32 random bytes encoded in Base64. |
| `ROOK_SECRET_FILE` | Unset | Path to a file containing the same Base64 format. Use a read-only mount. |
| `ROOK_CONFIG_FILE` | Unset | Path to the optional [review limits file](#review-limits). |

Set at most one secret variable. Without either, a new installation generates `rook.secret` in the data directory. An initialized instance requires the original secret.

### Authentication and origins

| Variable | Default | Meaning |
| --- | --- | --- |
| `ROOK_AUTH_MODE` | `local` | `local` for the administrator account or `trusted-proxy` for an authenticating proxy. |
| `ROOK_SECURE_COOKIES` | `false` | Set to `true` when serving over HTTPS. |
| `ROOK_ORIGINS` | None | Comma-separated extra exact origins for mutations, such as `https://rook.example.com`. No paths. Use when a proxy rewrites `Host`. |
| `ROOK_TRUSTED_PROXIES` | None | Comma-separated immediate proxy addresses or CIDRs. No wildcards or broad networks shorter than IPv4 `/8` or IPv6 `/16`. |
| `ROOK_AUTH_USER_HEADER` | None | Identity header the proxy overwrites, for example `Remote-User`. |
| `ROOK_AUTH_ALLOWED_USERS` | None | Comma-separated exact usernames. No wildcards. |

The last three variables are required together in proxy mode and rejected in local mode. Rook removes ambient `BETTER_AUTH_*` and `AUTH_SECRET` variables at startup. They don't configure the server.

### Trusted proxy example

Replace the proxy address below with the address Rook sees on the incoming socket. Keep the backend reachable only from the proxy. The proxy must strip any client-supplied identity and set the header itself.

```yaml
services:
  rook:
    environment:
      ROOK_AUTH_MODE: trusted-proxy
      ROOK_TRUSTED_PROXIES: "192.0.2.10/32"
      ROOK_AUTH_USER_HEADER: Remote-User
      ROOK_AUTH_ALLOWED_USERS: operator
      ROOK_SECURE_COOKIES: "true"
```

Rook checks the immediate peer, not `X-Forwarded-For`, for the UI, API and event stream. Direct requests and missing, duplicated or unlisted identities fail. There's no local login fallback. The only exception is the [signed GitHub webhook](security.md#webhook-authentication).

## Review limits

Each limit applies to one pass, including retries and verification within that pass. Rook reads the effective values when the job starts. For each field, the first available value wins:

1. Individual `ROOK_REVIEW_*` environment variable
2. `ROOK_CONFIG_FILE` YAML value
3. Value saved in **Settings → Review limits**
4. Built-in value

| Field | Variable | Allowed integers | Built-in per pass |
| --- | --- | --- | --- |
| `wallSeconds` | `ROOK_REVIEW_WALL_SECONDS` | 10 to 3600 | 600 to 3600 seconds |
| `maxRequests` | `ROOK_REVIEW_MAX_REQUESTS` | 1 to 240 | 60 to 240 requests |
| `maxToolCalls` | `ROOK_REVIEW_MAX_TOOL_CALLS` | 1 to 400 | 80 to 400 calls |
| `maxTokens` | `ROOK_REVIEW_MAX_TOKENS` | 1000 to 4000000 | 600,000 to 4,000,000 tokens |
| `maxFindings` | `ROOK_REVIEW_MAX_FINDINGS` | 1 to 30 | 15 findings |
| `maxFiles` | `ROOK_REVIEW_MAX_FILES` | 1 to 500 | 400 files |
| `investigators` | `ROOK_REVIEW_INVESTIGATORS` | 1 or 2 | 1 per group |

Choose two investigators for a second independent read with the same model. It can spend beyond the initial estimate, but never raises your configured limits. All groups share [one second-read allowance](large-reviews.md#adaptive-scheduling). This can increase cost and time.

Rook [estimates demand from the change](large-reviews.md#adaptive-scheduling) for limits left on **Automatic**. Required reads and checks can go beyond the estimate up to the ceilings. Optional reads cannot. Settings shows the ceilings. Select **Custom** to set a fixed value. To clear a saved override, select **Automatic** for an adaptive limit or **Default** for a fixed one, then **Save changes**. Repository policy and any remaining series limits can reduce the allowance.

`ROOK_CONFIG_FILE` accepts only a `review` mapping. For example:

```yaml
review:
  wallSeconds: 300
  maxFindings: 5
```

Use plain integers. Unknown or duplicate keys, aliases, unsupported tags, quoted numbers and out-of-range values stop startup. Rook doesn't interpolate the file or read secrets or proxy settings from it. File and environment values are read-only in the UI and never copied into SQLite. `PATCH /api/settings` returns 409 for a managed field. Removing the external override and restarting reveals any previously saved value.

A token limit is a stop threshold, not a billing guarantee. The final request may overshoot and providers can omit or delay usage reports. Lower the ceiling to limit exposure and set a provider-side spending cap for a hard limit.

## Model limits

**Providers → Edit → Model limits** controls one request, not the whole review. **Test** can discover limits from the configured endpoint's `/models` response. Rook doesn't contact a third-party catalog or infer limits from a model name. Changing the endpoint or model clears stale limits. Manual settings can lower a detected ceiling, not raise it.

Without a reported or configured context window, Rook assumes 32,768 tokens. It reserves one eighth of the window for output, up to 4,096 tokens, unless overridden. When the endpoint reports an output maximum, the reserve is one eighth of the window up to 16,384 tokens and up to that maximum. Input cannot exceed the remaining window. When there is room, an automatic reply can use up to half the window or 65,536 tokens, whichever is smaller. A reported maximum still applies. Set an explicit output limit if you need more or want a lower cap. Without a set or reported limit, Rook [raises the reply limit on its own](large-reviews.md#operating-limits) after a reply is cut. A small window means smaller batches, not a lower per-pass allowance. See [model profile handling](../apps/server/README.md#model-profiles) for API details.

## CLI and build variables

These variables don't configure the running server. The [CLI](../apps/cli/README.md#configure-a-model) uses its own settings, independent of saved providers.

| Variable | Default | Used by |
| --- | --- | --- |
| `ROOK_MODEL_BASE_URL` | Unset | CLI endpoint, required for inference unless supplied by flag |
| `ROOK_MODEL` | Unset | CLI model ID, required for inference unless supplied by flag |
| `ROOK_MODEL_API_KEY_FILE` | Unset | Optional CLI key file, mutually exclusive with `ROOK_MODEL_API_KEY` |
| `ROOK_MODEL_API_KEY` | Unset | Optional CLI provider key |
| `ROOK_MODEL_CONTEXT_WINDOW_TOKENS` | `32768` | CLI `--context-window` |
| `ROOK_MODEL_MAX_INPUT_TOKENS` | Window minus output reserve | CLI `--max-input` |
| `ROOK_MODEL_MAX_OUTPUT_TOKENS` | One eighth of the window, up to 4096 | CLI `--max-output` |
| `ROOK_VERSION` | `latest` | [Moving release Compose file](installation.md#install-an-image) only, without the leading `v` |
| `ROOK_BUILD_CHANNEL` | `dev` | Public web build metadata, also accepts `edge` or `release` |
| `ROOK_BUILD_REPOSITORY` | Empty | Public source repository for the build |
| `ROOK_BUILD_REVISION` | Git `HEAD` if available, otherwise empty | Public build revision |
| `ROOK_RELEASES` | Unset | Repository Actions variable. Only `true` enables the [release pipeline](contributing/releasing.md). |

# Quota usage: structured library API and OpenAI-compatible endpoint

## Problem

Expose `fm quota-usage` programmatically and through an OpenAI-style HTTP endpoint. The CLI exits non-zero when PCC is unavailable while still printing per-model status, so a successful process exit is not a reliable success signal.

## Library contract (`fm-serve-anywhere`)

`getQuotaUsage(model?)` returns `QuotaUsage[]`:

- `model`: `system | pcc`
- `usage`: human-readable detail with ANSI styling removed
- `status`: `available | not-applicable | unavailable`

Parsing rules:

- Parseable quota lines resolve even when `fm` exits non-zero.
- Rejection is reserved for an empty or unrecognisable report.
- `unavailable ...` maps to `unavailable`; `Not applicable ...` maps to `not-applicable`; everything else maps to `available`.

## HTTP endpoint (`fm-server`)

`GET /v1/quota-usage` with optional `?model=system|pcc`:

```json
{
  "object": "list",
  "data": [
    { "object": "quota_usage", "model": "pcc", "status": "available", "usage": "10%" }
  ]
}
```

- Protected by the existing bearer-token middleware.
- Invalid model filters return `400` with `invalid_request_error`.
- CLI failures return `503` with the standard OpenAI error envelope.
- `createQuotaUsageService` normalizes status and strips ANSI codes so the endpoint also behaves correctly against `fm-serve-anywhere` 2.0.0.

## Cross-repository impact

- `fm-serve-anywhere`: quota parser, status types/schemas, exports, tests, docs.
- `fm-server`: quota service, route, response schemas, route tests, docs.
- `fm-agent`: no change; consumes generation only.
- `javascript-apple-fm-sdk`: no change; does not own `fm quota-usage` or the HTTP interface.

## Validation

- `fm-serve-anywhere`: `bun run test`, `bun run typecheck`, `bun run build`.
- `fm-server`: `pnpm run build`, `pnpm run typecheck`, `bun test`.
- Live check: `getQuotaUsage()` against `/usr/bin/fm`, plus a direct `GET /v1/quota-usage` request using the local library build.

## Rollout

1. Release `fm-serve-anywhere` as a minor version (additive `status` field plus non-zero-exit handling).
2. Bump the `fm-serve-anywhere` tarball pin in `fm-server` and refresh its lockfile.
3. Until the pin is bumped, the endpoint works but a non-zero `fm quota-usage` exit surfaces as `503` instead of a partial report.
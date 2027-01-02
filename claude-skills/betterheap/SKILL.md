---
name: betterheap
description: Query Better Stack Telemetry logs — errors, warnings, full-text search, request traces, tail, stats. Use whenever JP wants to look at logs or investigate the context around a failure (what happened around an error, logs for a request id, recent errors, etc.).
---

# betterheap

Use the `betterheap` CLI — it queries Better Stack Telemetry logs as one continuous window across the live hot buffer and the S3 archive, so the time range you ask for is the time range you get.

On JP’s Mac, keep Better Stack log queries to 2 at a time across all local processes. Production AI paging likely shares the same 4-query limit per database user and needs 2 slots. Don’t bypass the limit with direct requests.

Only a [configured limit](https://github.com/jpaddison3/betterheap/pull/3) queues extra queries. Check `betterheap config concurrency` for the local setting. If it prints `0` (the uncapped default), shows a limit above 2, or is missing on an older build, keep to 2 yourself.

Run `betterheap -h` for the top-level commands, then `betterheap <command> --help` to drill in. Add `--format json` (or `ndjson`) for machine-readable output, and `betterheap schema` dumps the field map and output fields. Useful starting points: `betterheap errors --since 7d`, `betterheap search "<text>" --since 14d`, `betterheap trace <request-id>` (all logs for one request, merged by time).

When investigating a Sentry failure, reach for this to pull the surrounding logs.

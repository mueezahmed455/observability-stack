# observability-stack

[![CI](https://github.com/mueezahmed455/observability-stack/actions/workflows/ci.yml/badge.svg)](https://github.com/mueezahmed455/observability-stack/actions/workflows/ci.yml)

Zero-dependency Node.js v24 (native erasable TypeScript) telemetry primitives.

## What Ships

- **`src/trace.ts`**: W3C `traceparent` parser/formatter (strict version `00`, lowercase hex, rejects all-zero trace/span IDs), child-context generator, and `Span` / `Tracer` tree recorder (`status`, `attributes`, `events`, `durationMs`).
- **`src/logger.ts`**: Structured JSON logger (Pino-style `level`, `time`, `msg`, `trace_id`, `span_id`) with recursive case-insensitive secret redaction (`password`, `token`, `secret`, `authorization`, `apiKey`, `cookie`, `set-cookie`, `private_key` including compound keys) across objects and arrays, circular reference handling, and `Error` serialization.
- **`src/metrics.ts`**: `Counter`, `Histogram`, and `MetricsRegistry` emitting Prometheus text exposition format (`# HELP`, `# TYPE`, `_bucket{le="..."}`, `_sum`, `_count`) with proper label escaping and `quantile(p)` linear interpolation over cumulative buckets.
- **`src/slo.ts`**: Multi-window error-budget burn-rate alerter (`burn_rate = error_ratio / (1 - slo_target)`) across fast (`5m`/`1h`, default `14.4x` -> `page`) and slow (`30m`/`6h`, default `6x` -> `ticket`) windows.

## Scope Note

This repository ships the in-process telemetry primitives, Prometheus text formatter, and SLO evaluator only. Grafana dashboards, Jaeger storage, and OTLP/HTTP collector transport sinks are intentionally out of scope (future transport sinks).

## Commands

```bash
npm test      # node --test
npm run demo  # node src/demo.ts
```

Requires Node.js >= 24 with zero external npm dependencies.

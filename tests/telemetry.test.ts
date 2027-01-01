import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Logger } from '../src/logger.ts';
import { Counter, Histogram, MetricsRegistry, escapeLabelValue } from '../src/metrics.ts';
import { calculateBurnRate, evaluateSloBurnRate } from '../src/slo.ts';
import {
  Tracer,
  createChildContext,
  formatTraceparent,
  parseTraceparent,
} from '../src/trace.ts';

describe('trace: W3C traceparent and Span tree', () => {
  it('parses and formats a valid traceparent header', () => {
    const header = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    const ctx = parseTraceparent(`  ${header}\t`);
    assert.deepEqual(ctx, {
      version: '00',
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      spanId: '00f067aa0ba902b7',
      traceFlags: '01',
    });
    assert.equal(formatTraceparent(ctx), header);
  });

  it('rejects invalid version, uppercase hex, malformed format, and all-zero IDs', () => {
    const badHeaders = [
      'ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
      '01-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
      '00-00000000000000000000000000000000-00f067aa0ba902b7-01',
      '00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01',
      '00-4BF92F3577B34DA6A3CE929D0E0E4736-00f067aa0ba902b7-01',
      '00-short-00f067aa0ba902b7-01',
      '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01-extra',
      '',
    ];
    for (const header of badHeaders) {
      assert.throws(() => parseTraceparent(header), `Expected rejection for: ${header}`);
    }
  });

  it('rejects invalid TraceContext when formatting', () => {
    assert.throws(() =>
      formatTraceparent({
        version: 'ff',
        traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
        spanId: '00f067aa0ba902b7',
        traceFlags: '01',
      }),
    );
    assert.throws(() =>
      formatTraceparent({
        version: '00',
        traceId: '00000000000000000000000000000000',
        spanId: '00f067aa0ba902b7',
        traceFlags: '01',
      }),
    );
  });

  it('propagates traceId and traceFlags across child spans and records tree', () => {
    const tracer = new Tracer();
    const incoming = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';

    const root = tracer.startSpan('http.request', incoming, 100);
    root.setAttribute('http.status_code', 200);
    root.addEvent('request.received', { bytes: 512 }, 105);

    const child = root.startChild('db.query', 110);
    child.setAttributes({ 'db.system': 'postgres', 'db.cached': false });
    child.setStatus('error', 'timeout');
    child.end(145.5);

    root.setStatus('ok');
    root.end(200);
    // Repeated end() is idempotent.
    root.end(999);

    assert.equal(root.context.traceId, '4bf92f3577b34da6a3ce929d0e0e4736');
    assert.equal(root.parentSpanId, '00f067aa0ba902b7');
    assert.notEqual(root.context.spanId, root.parentSpanId);

    assert.equal(child.context.traceId, root.context.traceId);
    assert.equal(child.context.traceFlags, root.context.traceFlags);
    assert.equal(child.parentSpanId, root.context.spanId);
    assert.notEqual(child.context.spanId, root.context.spanId);

    const [tree] = tracer.getTrees();
    assert.equal(tree.durationMs, 100);
    assert.equal(tree.status, 'ok');
    assert.equal(tree.events.length, 1);
    assert.equal(tree.children.length, 1);
    assert.equal(tree.children[0].durationMs, 35.5);
    assert.equal(tree.children[0].status, 'error');
    assert.equal(tree.children[0].statusMessage, 'timeout');

    const grandchildCtx = createChildContext(child.context);
    assert.equal(grandchildCtx.traceId, root.context.traceId);
    assert.notEqual(grandchildCtx.spanId, child.context.spanId);
  });
});

describe('logger: structured JSON and nested secret redaction', () => {
  it('emits Pino-style fields with trace correlation and respects minLevel', () => {
    const lines: string[] = [];
    const logger = new Logger({ level: 'info', sink: (line) => lines.push(line) });
    const ctx = parseTraceparent('00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01');

    logger.debug('hidden message');
    logger.withTrace(ctx).info('visible message', { status: 200 });

    assert.equal(lines.length, 1);
    const parsed = JSON.parse(lines[0]);
    assert.equal(parsed.level, 'info');
    assert.equal(typeof parsed.time, 'string');
    assert.equal(parsed.msg, 'visible message');
    assert.equal(parsed.trace_id, ctx.traceId);
    assert.equal(parsed.span_id, ctx.spanId);
    assert.equal(parsed.status, 200);
  });

  it('redacts sensitive keys case-insensitively in nested objects and arrays', () => {
    const lines: string[] = [];
    const logger = new Logger({ sink: (line) => lines.push(line) });

    logger.warn('auth attempt', {
      Password: 'pw1',
      token: 'tok1',
      SECRET: 'sec1',
      Authorization: 'Bearer abc',
      apiKey: 'key1',
      cookie: 'sid=abc',
      'set-cookie': 'sid=abc; HttpOnly',
      private_key: '-----BEGIN PRIVATE KEY-----',
      nested: {
        clientSecret: 'sec2',
        'x-api-key': 'key2',
        access_token: 'tok2',
        safe: 'keep-me',
        items: [
          { username: 'alice', dbPassword: 'pw2' },
          [{ nestedToken: 'tok3' }, 'plain'],
        ],
      },
    });

    const parsed = JSON.parse(lines[0]);
    assert.equal(parsed.Password, '[REDACTED]');
    assert.equal(parsed.token, '[REDACTED]');
    assert.equal(parsed.SECRET, '[REDACTED]');
    assert.equal(parsed.Authorization, '[REDACTED]');
    assert.equal(parsed.apiKey, '[REDACTED]');
    assert.equal(parsed.cookie, '[REDACTED]');
    assert.equal(parsed['set-cookie'], '[REDACTED]');
    assert.equal(parsed.private_key, '[REDACTED]');
    assert.equal(parsed.nested.clientSecret, '[REDACTED]');
    assert.equal(parsed.nested['x-api-key'], '[REDACTED]');
    assert.equal(parsed.nested.access_token, '[REDACTED]');
    assert.equal(parsed.nested.safe, 'keep-me');
    assert.equal(parsed.nested.items[0].username, 'alice');
    assert.equal(parsed.nested.items[0].dbPassword, '[REDACTED]');
    assert.equal(parsed.nested.items[1][0].nestedToken, '[REDACTED]');
    assert.equal(parsed.nested.items[1][1], 'plain');
  });

  it('handles circular references and redacts bindings in child loggers', () => {
    const lines: string[] = [];
    const logger = new Logger({ sink: (line) => lines.push(line) }).child({
      service: 'api',
      apiKey: 'should-be-redacted',
    });

    const circular: Record<string, unknown> = { ok: true, token: 'secret-tok' };
    circular.self = circular;

    logger.error('boom', { payload: circular, err: new Error('disk full') });

    const parsed = JSON.parse(lines[0]);
    assert.equal(parsed.service, 'api');
    assert.equal(parsed.apiKey, '[REDACTED]');
    assert.equal(parsed.payload.ok, true);
    assert.equal(parsed.payload.token, '[REDACTED]');
    assert.equal(parsed.payload.self, '[Circular]');
    assert.equal(parsed.err.name, 'Error');
    assert.equal(parsed.err.message, 'disk full');
  });
});

describe('metrics: Counter, Histogram, Prometheus exposition, and quantiles', () => {
  it('escapes label values and canonicalizes label ordering on Counter', () => {
    assert.equal(escapeLabelValue('a\\b\n"c"'), 'a\\\\b\\n\\"c\\"');

    const counter = new Counter({ name: 'http_requests_total', help: 'Total\nrequests' });
    counter.inc({ b: '2', a: 'path="x"\n\\y' }, 1);
    counter.inc({ a: 'path="x"\n\\y', b: '2' }, 4);

    assert.equal(counter.get({ a: 'path="x"\n\\y', b: '2' }), 5);
    assert.throws(() => counter.inc({}, -1));

    const out = counter.format();
    assert.equal(
      out,
      [
        '# HELP http_requests_total Total\\nrequests',
        '# TYPE http_requests_total counter',
        'http_requests_total{a="path=\\"x\\"\\n\\\\y",b="2"} 5',
      ].join('\n'),
    );
  });

  it('emits monotonic histogram buckets, +Inf, _sum, _count, and computes quantiles', () => {
    const histogram = new Histogram({
      name: 'request_latency_seconds',
      help: 'Request latency',
      buckets: [0.5, 0.1, 0.25, 1],
    });

    for (const v of [0.05, 0.08, 0.2, 0.4, 2.0]) {
      histogram.observe(v, { route: '/pay' });
    }

    const out = histogram.format();
    const lines = out.split('\n');
    assert.equal(lines[0], '# HELP request_latency_seconds Request latency');
    assert.equal(lines[1], '# TYPE request_latency_seconds histogram');

    assert.deepEqual(lines.slice(2), [
      'request_latency_seconds_bucket{route="/pay",le="0.1"} 2',
      'request_latency_seconds_bucket{route="/pay",le="0.25"} 3',
      'request_latency_seconds_bucket{route="/pay",le="0.5"} 4',
      'request_latency_seconds_bucket{route="/pay",le="1"} 4',
      'request_latency_seconds_bucket{route="/pay",le="+Inf"} 5',
      'request_latency_seconds_sum{route="/pay"} 2.73',
      'request_latency_seconds_count{route="/pay"} 5',
    ]);

    // Bucket counts are strictly non-decreasing.
    const counts = lines
      .slice(2, 7)
      .map((line) => Number(line.slice(line.lastIndexOf(' ') + 1)));
    for (let i = 1; i < counts.length; i++) {
      assert.ok(counts[i] >= counts[i - 1]);
    }
    assert.equal(counts[counts.length - 1], 5);

    // rank(0.5) = 2.5 -> inside (0.1, 0.25], counts 2->3 -> 0.1 + 0.15 * 0.5 = 0.175
    assert.ok(Math.abs(histogram.quantile(0.5, { route: '/pay' }) - 0.175) < 1e-9);
    // rank(0.95) = 4.75 -> exceeds finite buckets, clamps to last finite boundary 1
    assert.equal(histogram.quantile(0.95, { route: '/pay' }), 1);
    assert.ok(Number.isNaN(histogram.quantile(0.5, { route: '/missing' })));
    assert.throws(() => histogram.quantile(1.2, { route: '/pay' }));
  });

  it('registers multiple metrics and rejects duplicates', () => {
    const registry = new MetricsRegistry();
    const c = registry.counter({ name: 'jobs_total', help: 'Jobs run' });
    c.inc();
    const h = registry.histogram({ name: 'job_seconds', help: 'Job duration', buckets: [1, 5] });
    h.observe(0.5);

    assert.throws(() => registry.counter({ name: 'jobs_total', help: 'Duplicate' }));

    const exposed = registry.expose();
    assert.match(exposed, /^# HELP jobs_total Jobs run/m);
    assert.match(exposed, /^jobs_total 1$/m);
    assert.match(exposed, /^job_seconds_bucket\{le="1"\} 1$/m);
    assert.ok(exposed.endsWith('\n'));
  });
});

describe('slo: multi-window burn-rate alerting', () => {
  it('computes burn_rate = error_ratio / (1 - slo_target)', () => {
    const result = calculateBurnRate({ total: 1000, errors: 15 }, 0.999);
    assert.ok(Math.abs(result.errorRatio - 0.015) < 1e-12);
    assert.ok(Math.abs(result.burnRate - 15) < 1e-9);

    const empty = calculateBurnRate({ total: 0, errors: 0 }, 0.999);
    assert.equal(empty.burnRate, 0);
    assert.equal(empty.errorRatio, 0);

    assert.throws(() => calculateBurnRate({ total: 10, errors: 1 }, 1));
    assert.throws(() => calculateBurnRate({ total: 10, errors: 11 }, 0.99));
  });

  it('classifies page, ticket, and ok across fast 5m/1h and slow 30m/6h windows', () => {
    // Both 5m and 1h >= 14.4x -> page
    const page = evaluateSloBurnRate(0.999, {
      fast5m: { total: 1000, errors: 15 },
      fast1h: { total: 10000, errors: 150 },
      slow30m: { total: 5000, errors: 10 },
      slow6h: { total: 50000, errors: 50 },
    });
    assert.equal(page.severity, 'page');

    // Only 5m elevated (already recovered or brief spike) -> ok
    const spikeOnly = evaluateSloBurnRate(0.999, {
      fast5m: { total: 1000, errors: 30 },
      fast1h: { total: 10000, errors: 30 },
      slow30m: { total: 5000, errors: 10 },
      slow6h: { total: 50000, errors: 50 },
    });
    assert.equal(spikeOnly.severity, 'ok');

    // Both 30m and 6h >= 6x -> ticket
    const ticket = evaluateSloBurnRate(0.999, {
      fast5m: { total: 1000, errors: 5 },
      fast1h: { total: 10000, errors: 60 },
      slow30m: { total: 5000, errors: 35 },
      slow6h: { total: 50000, errors: 350 },
    });
    assert.equal(ticket.severity, 'ticket');

    // Only 30m >= 6x, 6h healthy -> ok
    const slowSingleWindow = evaluateSloBurnRate(0.999, {
      fast5m: { total: 1000, errors: 1 },
      fast1h: { total: 10000, errors: 10 },
      slow30m: { total: 5000, errors: 40 },
      slow6h: { total: 50000, errors: 100 },
    });
    assert.equal(slowSingleWindow.severity, 'ok');

    // All healthy -> ok
    const ok = evaluateSloBurnRate(0.999, {
      fast5m: { total: 1000, errors: 0 },
      fast1h: { total: 10000, errors: 5 },
      slow30m: { total: 5000, errors: 2 },
      slow6h: { total: 50000, errors: 25 },
    });
    assert.equal(ok.severity, 'ok');
  });
});

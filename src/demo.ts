import { Logger } from './logger.ts';
import { MetricsRegistry } from './metrics.ts';
import { evaluateSloBurnRate } from './slo.ts';
import { Tracer, parseTraceparent } from './trace.ts';

const incomingHeader = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
const incomingCtx = parseTraceparent(incomingHeader);

const tracer = new Tracer();
const logger = new Logger({ level: 'debug' });
const registry = new MetricsRegistry();

const reqCounter = registry.counter({
  name: 'http_requests_total',
  help: 'Total HTTP requests processed',
});
const reqDuration = registry.histogram({
  name: 'http_request_duration_seconds',
  help: 'HTTP request latency in seconds',
  buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1],
});

const root = tracer.startSpan('GET /orders', incomingCtx);
root.setAttributes({ 'http.method': 'GET', 'http.route': '/orders' });
const reqLog = logger.withTrace(root.context);

reqLog.info('Incoming request', {
  headers: {
    authorization: 'Bearer top-secret-jwt',
    'x-api-key': 'ak_live_123456',
  },
  credentials: [
    { user: 'alice', password: 'hunter2-password' },
    { token: 'tok_abc', nested: { clientSecret: 's3cr3t' } },
  ],
});

const dbSpan = root.startChild('db.query');
dbSpan.setAttribute('db.system', 'postgres');
dbSpan.addEvent('query.executed', { rows: 12 });
dbSpan.setStatus('ok');
dbSpan.end();

logger.withTrace(dbSpan.context).debug('Database query completed', { rows: 12 });

root.setStatus('ok');
root.end();

reqCounter.inc({ method: 'GET', route: '/orders', status: '200' }, 3);
reqCounter.inc({ method: 'GET', route: '/orders', status: '500' }, 1);
for (const sample of [0.018, 0.042, 0.089, 0.19, 0.41]) {
  reqDuration.observe(sample, { route: '/orders' });
}

console.log('\n--- Trace Tree ---');
console.log(JSON.stringify(tracer.getTrees(), null, 2));

console.log('\n--- Prometheus Metrics ---');
console.log(registry.expose());
console.log(
  `Quantiles (route="/orders"): p50=${reqDuration.quantile(0.5, { route: '/orders' }).toFixed(3)}s, ` +
    `p95=${reqDuration.quantile(0.95, { route: '/orders' }).toFixed(3)}s, ` +
    `p99=${reqDuration.quantile(0.99, { route: '/orders' }).toFixed(3)}s`,
);

console.log('\n--- SLO Burn-Rate Alerts (target=99.9%) ---');
const scenarios = [
  {
    label: 'healthy',
    windows: {
      fast5m: { total: 1000, errors: 0 },
      fast1h: { total: 12000, errors: 4 },
      slow30m: { total: 6000, errors: 2 },
      slow6h: { total: 72000, errors: 20 },
    },
  },
  {
    label: 'slow-burn',
    windows: {
      fast5m: { total: 1000, errors: 5 },
      fast1h: { total: 12000, errors: 70 },
      slow30m: { total: 6000, errors: 45 },
      slow6h: { total: 72000, errors: 500 },
    },
  },
  {
    label: 'fast-burn',
    windows: {
      fast5m: { total: 1000, errors: 20 },
      fast1h: { total: 12000, errors: 200 },
      slow30m: { total: 6000, errors: 120 },
      slow6h: { total: 72000, errors: 800 },
    },
  },
];

for (const s of scenarios) {
  const result = evaluateSloBurnRate(0.999, s.windows);
  console.log(`${s.label}: severity=${result.severity} | ${result.reason}`);
}

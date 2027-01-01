export type Labels = Record<string, string>;

export interface CounterOptions {
  name: string;
  help: string;
}

export interface HistogramOptions {
  name: string;
  help: string;
  buckets?: number[];
}

export interface PrometheusMetric {
  readonly name: string;
  format(): string;
}

const METRIC_NAME_RE = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;
const LABEL_NAME_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

export const DEFAULT_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

function assertMetricName(name: string): void {
  if (!METRIC_NAME_RE.test(name)) {
    throw new Error(`Invalid Prometheus metric name: "${name}"`);
  }
}

export function escapeLabelValue(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('\n', '\\n').replaceAll('"', '\\"');
}

function escapeHelpText(help: string): string {
  return help.replaceAll('\\', '\\\\').replaceAll('\n', '\\n');
}

function serializeLabels(labels: Labels | undefined): { key: string; sorted: [string, string][] } {
  if (!labels) return { key: '', sorted: [] };
  const sorted = Object.entries(labels).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  for (const [k] of sorted) {
    if (!LABEL_NAME_RE.test(k)) {
      throw new Error(`Invalid Prometheus label name: "${k}"`);
    }
  }
  const key = sorted.map(([k, v]) => `${k}="${escapeLabelValue(v)}"`).join(',');
  return { key, sorted };
}

function formatLabelsBlock(sorted: [string, string][], extra?: [string, string]): string {
  const parts = sorted.map(([k, v]) => `${k}="${escapeLabelValue(v)}"`);
  if (extra) {
    parts.push(`${extra[0]}="${escapeLabelValue(extra[1])}"`);
  }
  return parts.length > 0 ? `{${parts.join(',')}}` : '';
}

function formatNumber(n: number): string {
  if (n === Infinity) return '+Inf';
  if (n === -Infinity) return '-Inf';
  return String(n);
}

export class Counter implements PrometheusMetric {
  readonly name: string;
  readonly help: string;
  private readonly series = new Map<string, { sorted: [string, string][]; value: number }>();

  constructor(options: CounterOptions) {
    assertMetricName(options.name);
    this.name = options.name;
    this.help = options.help;
  }

  inc(labels?: Labels, value: number = 1): void {
    if (!Number.isFinite(value) || value < 0) {
      throw new Error(`Counter increment must be a finite non-negative number, got ${value}`);
    }
    const { key, sorted } = serializeLabels(labels);
    const existing = this.series.get(key);
    if (existing) {
      existing.value += value;
    } else {
      this.series.set(key, { sorted, value });
    }
  }

  get(labels?: Labels): number {
    const { key } = serializeLabels(labels);
    return this.series.get(key)?.value ?? 0;
  }

  format(): string {
    const lines = [
      `# HELP ${this.name} ${escapeHelpText(this.help)}`,
      `# TYPE ${this.name} counter`,
    ];
    for (const entry of this.series.values()) {
      lines.push(`${this.name}${formatLabelsBlock(entry.sorted)} ${formatNumber(entry.value)}`);
    }
    return lines.join('\n');
  }
}

interface HistogramSeries {
  sorted: [string, string][];
  bucketCounts: number[];
  sum: number;
  count: number;
}

export class Histogram implements PrometheusMetric {
  readonly name: string;
  readonly help: string;
  readonly buckets: number[];
  private readonly series = new Map<string, HistogramSeries>();

  constructor(options: HistogramOptions) {
    assertMetricName(options.name);
    const rawBuckets = options.buckets ?? DEFAULT_BUCKETS;
    if (rawBuckets.length === 0) {
      throw new Error('Histogram buckets must not be empty');
    }
    const sorted = [...rawBuckets].sort((a, b) => a - b);
    for (let i = 0; i < sorted.length; i++) {
      if (!Number.isFinite(sorted[i])) {
        throw new Error(`Histogram bucket must be finite, got ${sorted[i]}`);
      }
      if (i > 0 && sorted[i] === sorted[i - 1]) {
        throw new Error(`Duplicate histogram bucket boundary: ${sorted[i]}`);
      }
    }
    this.name = options.name;
    this.help = options.help;
    this.buckets = sorted;
  }

  observe(value: number, labels?: Labels): void {
    if (!Number.isFinite(value)) {
      throw new Error(`Histogram observation must be finite, got ${value}`);
    }
    const { key, sorted } = serializeLabels(labels);
    let entry = this.series.get(key);
    if (!entry) {
      entry = {
        sorted,
        bucketCounts: new Array<number>(this.buckets.length).fill(0),
        sum: 0,
        count: 0,
      };
      this.series.set(key, entry);
    }
    for (let i = 0; i < this.buckets.length; i++) {
      if (value <= this.buckets[i]) {
        entry.bucketCounts[i] += 1;
      }
    }
    entry.sum += value;
    entry.count += 1;
  }

  /**
   * Standard Prometheus histogram_quantile linear interpolation across cumulative buckets.
   */
  quantile(p: number, labels?: Labels): number {
    if (!Number.isFinite(p) || p < 0 || p > 1) {
      throw new Error(`Quantile p must be in [0, 1], got ${p}`);
    }
    const { key } = serializeLabels(labels);
    const entry = this.series.get(key);
    if (!entry || entry.count === 0) return Number.NaN;

    const rank = p * entry.count;
    for (let i = 0; i < this.buckets.length; i++) {
      const upperCount = entry.bucketCounts[i];
      if (upperCount >= rank) {
        const upperBound = this.buckets[i];
        if (i === 0) {
          if (upperBound <= 0) return upperBound;
          return upperCount === 0 ? 0 : upperBound * (rank / upperCount);
        }
        const lowerBound = this.buckets[i - 1];
        const lowerCount = entry.bucketCounts[i - 1];
        const bucketCount = upperCount - lowerCount;
        if (bucketCount === 0) return lowerBound;
        return lowerBound + (upperBound - lowerBound) * ((rank - lowerCount) / bucketCount);
      }
    }

    return this.buckets[this.buckets.length - 1];
  }

  format(): string {
    const lines = [
      `# HELP ${this.name} ${escapeHelpText(this.help)}`,
      `# TYPE ${this.name} histogram`,
    ];
    for (const entry of this.series.values()) {
      for (let i = 0; i < this.buckets.length; i++) {
        lines.push(
          `${this.name}_bucket${formatLabelsBlock(entry.sorted, ['le', formatNumber(this.buckets[i])])} ${entry.bucketCounts[i]}`,
        );
      }
      lines.push(
        `${this.name}_bucket${formatLabelsBlock(entry.sorted, ['le', '+Inf'])} ${entry.count}`,
      );
      lines.push(`${this.name}_sum${formatLabelsBlock(entry.sorted)} ${formatNumber(entry.sum)}`);
      lines.push(`${this.name}_count${formatLabelsBlock(entry.sorted)} ${entry.count}`);
    }
    return lines.join('\n');
  }
}

export class MetricsRegistry {
  private readonly metrics = new Map<string, PrometheusMetric>();

  counter(options: CounterOptions): Counter {
    this.assertUnique(options.name);
    const metric = new Counter(options);
    this.metrics.set(options.name, metric);
    return metric;
  }

  histogram(options: HistogramOptions): Histogram {
    this.assertUnique(options.name);
    const metric = new Histogram(options);
    this.metrics.set(options.name, metric);
    return metric;
  }

  expose(): string {
    if (this.metrics.size === 0) return '';
    return `${[...this.metrics.values()].map((m) => m.format()).join('\n\n')}\n`;
  }

  private assertUnique(name: string): void {
    if (this.metrics.has(name)) {
      throw new Error(`Metric already registered: "${name}"`);
    }
  }
}

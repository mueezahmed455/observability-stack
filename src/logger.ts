import type { TraceContext } from './trace.ts';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export type LogSink = (line: string) => void;

export interface LoggerOptions {
  level?: LogLevel;
  sink?: LogSink;
  bindings?: Record<string, unknown>;
}

const LEVEL_RANK: Record<LogLevel, number> = {
  debug: 20,
  info: 30,
  warn: 40,
  error: 50,
};

const SECRET_KEY_RE = /(?:password|token|secret|authorization|api[_-]?key|set-cookie|cookie|private[_-]?key)/i;
const REDACTED = '[REDACTED]';

export function redactValue(value: unknown, seen: WeakSet<object> = new WeakSet()): unknown {
  if (value === null || value === undefined) return value;
  const t = typeof value;
  if (t === 'string' || t === 'number' || t === 'boolean') return value;
  if (t === 'bigint') return value.toString();
  if (t !== 'object') return String(value);

  const obj = value as object;
  if (seen.has(obj)) return '[Circular]';

  if (obj instanceof Date) return obj.toISOString();

  seen.add(obj);
  try {
    if (Array.isArray(obj)) {
      return obj.map((item) => redactValue(item, seen));
    }

    const out: Record<string, unknown> = {};
    if (obj instanceof Error) {
      out.name = obj.name;
      out.message = obj.message;
      if (obj.stack) out.stack = obj.stack;
    }

    for (const [key, entry] of Object.entries(obj)) {
      out[key] = SECRET_KEY_RE.test(key) ? REDACTED : redactValue(entry, seen);
    }
    return out;
  } finally {
    seen.delete(obj);
  }
}

export class Logger {
  private readonly minRank: number;
  private readonly level: LogLevel;
  private readonly sink: LogSink;
  private readonly bindings: Record<string, unknown>;

  constructor(options: LoggerOptions = {}) {
    this.level = options.level ?? 'info';
    this.minRank = LEVEL_RANK[this.level];
    this.sink = options.sink ?? ((line) => process.stdout.write(`${line}\n`));
    this.bindings = options.bindings ? (redactValue(options.bindings) as Record<string, unknown>) : {};
  }

  child(bindings: Record<string, unknown>): Logger {
    const merged = { ...this.bindings, ...bindings };
    return new Logger({
      level: this.level,
      sink: this.sink,
      bindings: merged,
    });
  }

  withTrace(ctx: TraceContext): Logger {
    return this.child({
      trace_id: ctx.traceId,
      span_id: ctx.spanId,
    });
  }

  debug(msg: string, fields?: Record<string, unknown>): void {
    this.emit('debug', msg, fields);
  }

  info(msg: string, fields?: Record<string, unknown>): void {
    this.emit('info', msg, fields);
  }

  warn(msg: string, fields?: Record<string, unknown>): void {
    this.emit('warn', msg, fields);
  }

  error(msg: string, fields?: Record<string, unknown>): void {
    this.emit('error', msg, fields);
  }

  private emit(level: LogLevel, msg: string, fields?: Record<string, unknown>): void {
    if (LEVEL_RANK[level] < this.minRank) return;

    const redactedFields = fields ? (redactValue(fields) as Record<string, unknown>) : undefined;
    const entry: Record<string, unknown> = {
      level,
      time: new Date().toISOString(),
      ...this.bindings,
      ...redactedFields,
      msg,
    };

    if (!('trace_id' in entry)) entry.trace_id = null;
    if (!('span_id' in entry)) entry.span_id = null;

    this.sink(JSON.stringify(entry));
  }
}

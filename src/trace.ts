import { randomBytes } from 'node:crypto';

export type SpanStatus = 'unset' | 'ok' | 'error';

export type SpanAttributeValue = string | number | boolean;

export interface TraceContext {
  version: string;
  traceId: string;
  spanId: string;
  traceFlags: string;
}

export interface SpanEvent {
  name: string;
  timestampMs: number;
  attributes?: Record<string, SpanAttributeValue>;
}

export interface SpanRecord {
  traceId: string;
  spanId: string;
  parentSpanId: string | null;
  name: string;
  startTimeMs: number;
  endTimeMs: number | null;
  durationMs: number | null;
  status: SpanStatus;
  statusMessage?: string;
  attributes: Record<string, SpanAttributeValue>;
  events: SpanEvent[];
  children: SpanRecord[];
}

const TRACEPARENT_RE = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;
const HEX_2_RE = /^[0-9a-f]{2}$/;
const HEX_16_RE = /^[0-9a-f]{16}$/;
const HEX_32_RE = /^[0-9a-f]{32}$/;
const ZERO_TRACE_ID = '00000000000000000000000000000000';
const ZERO_SPAN_ID = '0000000000000000';

function nowMs(): number {
  return Math.round((performance.timeOrigin + performance.now()) * 1000) / 1000;
}

function generateHex(bytes: number, zeroValue: string): string {
  while (true) {
    const hex = randomBytes(bytes).toString('hex');
    if (hex !== zeroValue) return hex;
  }
}

export function generateTraceId(): string {
  return generateHex(16, ZERO_TRACE_ID);
}

export function generateSpanId(): string {
  return generateHex(8, ZERO_SPAN_ID);
}

export function parseTraceparent(header: string): TraceContext {
  if (typeof header !== 'string') {
    throw new Error('traceparent header must be a string');
  }
  const trimmed = header.trim();
  const match = TRACEPARENT_RE.exec(trimmed);
  if (!match) {
    throw new Error(`Invalid traceparent format: "${trimmed}"`);
  }
  const [, version, traceId, spanId, traceFlags] = match;
  if (version === 'ff' || version !== '00') {
    throw new Error(`Unsupported traceparent version: "${version}"`);
  }
  if (traceId === ZERO_TRACE_ID) {
    throw new Error('Invalid traceparent: trace-id cannot be all zeros');
  }
  if (spanId === ZERO_SPAN_ID) {
    throw new Error('Invalid traceparent: parent-id cannot be all zeros');
  }
  return { version, traceId, spanId, traceFlags };
}

export function formatTraceparent(ctx: TraceContext): string {
  if (ctx.version !== '00' || !HEX_2_RE.test(ctx.version)) {
    throw new Error(`Unsupported traceparent version: "${ctx.version}"`);
  }
  if (!HEX_32_RE.test(ctx.traceId) || ctx.traceId === ZERO_TRACE_ID) {
    throw new Error(`Invalid traceId: "${ctx.traceId}"`);
  }
  if (!HEX_16_RE.test(ctx.spanId) || ctx.spanId === ZERO_SPAN_ID) {
    throw new Error(`Invalid spanId: "${ctx.spanId}"`);
  }
  if (!HEX_2_RE.test(ctx.traceFlags)) {
    throw new Error(`Invalid traceFlags: "${ctx.traceFlags}"`);
  }
  return `${ctx.version}-${ctx.traceId}-${ctx.spanId}-${ctx.traceFlags}`;
}

export function createChildContext(parent?: TraceContext): TraceContext {
  if (!parent) {
    return {
      version: '00',
      traceId: generateTraceId(),
      spanId: generateSpanId(),
      traceFlags: '01',
    };
  }
  // Validate parent fields before propagating.
  formatTraceparent(parent);
  return {
    version: parent.version,
    traceId: parent.traceId,
    spanId: generateSpanId(),
    traceFlags: parent.traceFlags,
  };
}

export class Span {
  readonly context: TraceContext;
  readonly parentSpanId: string | null;
  readonly name: string;
  readonly startTimeMs: number;

  private endTimeMs: number | null = null;
  private status: SpanStatus = 'unset';
  private statusMessage: string | undefined;
  private readonly attributes: Record<string, SpanAttributeValue> = {};
  private readonly events: SpanEvent[] = [];
  private readonly children: Span[] = [];

  constructor(
    name: string,
    context: TraceContext,
    parentSpanId: string | null = null,
    startTimeMs: number = nowMs(),
  ) {
    this.name = name;
    this.context = context;
    this.parentSpanId = parentSpanId;
    this.startTimeMs = startTimeMs;
  }

  setAttribute(key: string, value: SpanAttributeValue): this {
    this.attributes[key] = value;
    return this;
  }

  setAttributes(attrs: Record<string, SpanAttributeValue>): this {
    Object.assign(this.attributes, attrs);
    return this;
  }

  addEvent(
    name: string,
    attributes?: Record<string, SpanAttributeValue>,
    timestampMs: number = nowMs(),
  ): this {
    const event: SpanEvent = attributes ? { name, timestampMs, attributes: { ...attributes } } : { name, timestampMs };
    this.events.push(event);
    return this;
  }

  setStatus(status: SpanStatus, message?: string): this {
    this.status = status;
    this.statusMessage = message;
    return this;
  }

  end(endTimeMs: number = nowMs()): this {
    if (this.endTimeMs === null) {
      this.endTimeMs = Math.max(endTimeMs, this.startTimeMs);
    }
    return this;
  }

  startChild(name: string, startTimeMs?: number): Span {
    const childCtx = createChildContext(this.context);
    const child = new Span(name, childCtx, this.context.spanId, startTimeMs);
    this.children.push(child);
    return child;
  }

  get traceparent(): string {
    return formatTraceparent(this.context);
  }

  get durationMs(): number | null {
    if (this.endTimeMs === null) return null;
    return Math.round((this.endTimeMs - this.startTimeMs) * 1000) / 1000;
  }

  toRecord(): SpanRecord {
    const record: SpanRecord = {
      traceId: this.context.traceId,
      spanId: this.context.spanId,
      parentSpanId: this.parentSpanId,
      name: this.name,
      startTimeMs: this.startTimeMs,
      endTimeMs: this.endTimeMs,
      durationMs: this.durationMs,
      status: this.status,
      attributes: { ...this.attributes },
      events: this.events.map((e) =>
        e.attributes ? { ...e, attributes: { ...e.attributes } } : { ...e },
      ),
      children: this.children.map((c) => c.toRecord()),
    };
    if (this.statusMessage !== undefined) {
      record.statusMessage = this.statusMessage;
    }
    return record;
  }
}

export class Tracer {
  private readonly roots: Span[] = [];

  startSpan(name: string, parent?: TraceContext | Span | string, startTimeMs?: number): Span {
    let parentCtx: TraceContext | undefined;
    if (typeof parent === 'string') {
      parentCtx = parseTraceparent(parent);
    } else if (parent instanceof Span) {
      const child = parent.startChild(name, startTimeMs);
      return child;
    } else if (parent) {
      parentCtx = parent;
    }

    const ctx = createChildContext(parentCtx);
    const span = new Span(name, ctx, parentCtx?.spanId ?? null, startTimeMs);
    this.roots.push(span);
    return span;
  }

  getTrees(): SpanRecord[] {
    return this.roots.map((span) => span.toRecord());
  }

  clear(): void {
    this.roots.length = 0;
  }
}

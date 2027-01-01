export interface WindowSample {
  total: number;
  errors: number;
}

export interface WindowBurn {
  total: number;
  errors: number;
  errorRatio: number;
  burnRate: number;
}

export type AlertSeverity = 'page' | 'ticket' | 'ok';

export interface BurnRateThresholds {
  /** Fast-burn threshold checked across both 5m and 1h windows (Google SRE Workbook default: 14.4). */
  pageBurnRate?: number;
  /** Slow-burn threshold checked across both 30m and 6h windows (Google SRE Workbook default: 6). */
  ticketBurnRate?: number;
}

export interface SloWindowsInput {
  fast5m: WindowSample;
  fast1h: WindowSample;
  slow30m: WindowSample;
  slow6h: WindowSample;
}

export interface SloEvaluation {
  severity: AlertSeverity;
  sloTarget: number;
  errorBudget: number;
  pageBurnRate: number;
  ticketBurnRate: number;
  reason: string;
  windows: {
    fast5m: WindowBurn;
    fast1h: WindowBurn;
    slow30m: WindowBurn;
    slow6h: WindowBurn;
  };
}

export const DEFAULT_PAGE_BURN_RATE = 14.4;
export const DEFAULT_TICKET_BURN_RATE = 6;

export function calculateBurnRate(sample: WindowSample, sloTarget: number): WindowBurn {
  if (!Number.isFinite(sloTarget) || sloTarget <= 0 || sloTarget >= 1) {
    throw new Error(`sloTarget must be strictly between 0 and 1, got ${sloTarget}`);
  }
  if (!Number.isFinite(sample.total) || sample.total < 0) {
    throw new Error(`window total must be a finite non-negative number, got ${sample.total}`);
  }
  if (!Number.isFinite(sample.errors) || sample.errors < 0 || sample.errors > sample.total) {
    throw new Error(
      `window errors must be between 0 and total (${sample.total}), got ${sample.errors}`,
    );
  }

  const errorBudget = 1 - sloTarget;
  const errorRatio = sample.total === 0 ? 0 : sample.errors / sample.total;
  const burnRate = errorRatio / errorBudget;

  return {
    total: sample.total,
    errors: sample.errors,
    errorRatio,
    burnRate,
  };
}

export function evaluateSloBurnRate(
  sloTarget: number,
  windows: SloWindowsInput,
  thresholds: BurnRateThresholds = {},
): SloEvaluation {
  const pageBurnRate = thresholds.pageBurnRate ?? DEFAULT_PAGE_BURN_RATE;
  const ticketBurnRate = thresholds.ticketBurnRate ?? DEFAULT_TICKET_BURN_RATE;

  if (!Number.isFinite(pageBurnRate) || pageBurnRate <= 0) {
    throw new Error(`pageBurnRate must be positive and finite, got ${pageBurnRate}`);
  }
  if (!Number.isFinite(ticketBurnRate) || ticketBurnRate <= 0) {
    throw new Error(`ticketBurnRate must be positive and finite, got ${ticketBurnRate}`);
  }

  const fast5m = calculateBurnRate(windows.fast5m, sloTarget);
  const fast1h = calculateBurnRate(windows.fast1h, sloTarget);
  const slow30m = calculateBurnRate(windows.slow30m, sloTarget);
  const slow6h = calculateBurnRate(windows.slow6h, sloTarget);

  let severity: AlertSeverity = 'ok';
  let reason = 'Error budget burn rate is within thresholds';

  if (fast5m.burnRate >= pageBurnRate && fast1h.burnRate >= pageBurnRate) {
    severity = 'page';
    reason = `Fast burn exceeded ${pageBurnRate}x (5m=${fast5m.burnRate.toFixed(2)}x, 1h=${fast1h.burnRate.toFixed(2)}x)`;
  } else if (slow30m.burnRate >= ticketBurnRate && slow6h.burnRate >= ticketBurnRate) {
    severity = 'ticket';
    reason = `Slow burn exceeded ${ticketBurnRate}x (30m=${slow30m.burnRate.toFixed(2)}x, 6h=${slow6h.burnRate.toFixed(2)}x)`;
  }

  return {
    severity,
    sloTarget,
    errorBudget: 1 - sloTarget,
    pageBurnRate,
    ticketBurnRate,
    reason,
    windows: { fast5m, fast1h, slow30m, slow6h },
  };
}

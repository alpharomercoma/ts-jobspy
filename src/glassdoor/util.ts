/**
 * Glassdoor scraper utilities
 */

import { type Compensation, CompensationInterval, type Location } from '../model';
import { RADII } from './constant';

interface PayPeriodAdjustedPay {
  p10?: number;
  p50?: number;
  p90?: number;
}

interface GlassdoorHeader {
  payPeriod?: string;
  payPeriodAdjustedPay?: PayPeriodAdjustedPay | null;
  payCurrency?: string | null;
}

interface PaginationCursor {
  pageNumber: number;
  cursor: string;
}

/**
 * Parse compensation from Glassdoor header data
 */
export function parseCompensation(data: GlassdoorHeader): Compensation | null {
  const payPeriod = data.payPeriod;
  const adjustedPay = data.payPeriodAdjustedPay;
  const currency = data.payCurrency ?? 'USD';

  if (!payPeriod || !adjustedPay) {
    return null;
  }

  let interval: CompensationInterval | undefined;

  if (payPeriod === 'ANNUAL') {
    interval = CompensationInterval.YEARLY;
  } else if (payPeriod) {
    interval = getInterval(payPeriod);
  }

  const minAmount = adjustedPay.p10 !== undefined ? Math.floor(adjustedPay.p10) : undefined;
  const maxAmount = adjustedPay.p90 !== undefined ? Math.floor(adjustedPay.p90) : undefined;

  return {
    interval,
    minAmount,
    maxAmount,
    currency,
  };
}

/**
 * Get compensation interval from string
 */
function getInterval(payPeriod: string): CompensationInterval | undefined {
  const mapping: Record<string, CompensationInterval> = {
    YEAR: CompensationInterval.YEARLY,
    HOUR: CompensationInterval.HOURLY,
    YEARLY: CompensationInterval.YEARLY,
    HOURLY: CompensationInterval.HOURLY,
    MONTHLY: CompensationInterval.MONTHLY,
    WEEKLY: CompensationInterval.WEEKLY,
    DAILY: CompensationInterval.DAILY,
  };

  return mapping[payPeriod.toUpperCase()];
}

/**
 * Parse location from location name string
 */
export function parseLocation(locationName: string): Location | null {
  if (!locationName || locationName === 'Remote') {
    return null;
  }

  const parts = locationName.split(', ');
  return {
    city: parts[0],
    state: parts[1],
  };
}

/**
 * Get cursor for a specific page number
 */
export function getCursorForPage(
  paginationCursors: PaginationCursor[],
  pageNum: number
): string | null {
  for (const cursorData of paginationCursors) {
    if (cursorData.pageNumber === pageNum) {
      return cursorData.cursor;
    }
  }
  return null;
}

/** The smallest radius the board offers that still covers `distance` miles. */
export function radiusFor(distance: number): string {
  return String(RADII.find((radius) => radius >= distance) ?? RADII[RADII.length - 1]);
}

/**
 * BDJobs scraper utilities
 */

import {
  type Compensation,
  CompensationInterval,
  Country,
  type JobType,
  type Location,
} from '../model';
import { JOB_NATURES } from './constant';

/** BDJobs lists areas ("Dhaka, Mirpur") with no fixed structure, so keep the text whole. */
export function parseLocation(text: string | null | undefined): Location {
  const area = text?.trim();
  return {
    city: area && !/^anywhere in bangladesh$/i.test(area) ? area : undefined,
    country: Country.BANGLADESH,
  };
}

/** Parse "FullTime,PartTime" into job types; names the API adds later are skipped. */
export function parseJobTypes(text: string | null | undefined): JobType[] | null {
  const names = (text ?? '').split(',').map((name) => name.trim());
  const types = (Object.keys(JOB_NATURES) as JobType[]).filter((type) =>
    names.includes(JOB_NATURES[type] as string)
  );
  return types.length > 0 ? types : null;
}

/** Parse "Tk. 25000 - 40000 (Monthly)"; null when the salary is not disclosed ("--"). */
export function parseSalary(text: string | null | undefined): Compensation | null {
  const match = text?.match(/^Tk\.\s*([\d,]+)(?:\s*-\s*([\d,]+))?\s*(?:\((\w+)\))?/i);
  if (!match) return null;
  const amount = (digits: string) => Number(digits.replace(/,/g, ''));
  const interval = match[3]?.toLowerCase() as CompensationInterval;
  return {
    interval: Object.values(CompensationInterval).includes(interval) ? interval : undefined,
    minAmount: amount(match[1]),
    maxAmount: amount(match[2] ?? match[1]),
    currency: 'BDT',
  };
}

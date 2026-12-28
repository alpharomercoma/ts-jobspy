/**
 * Bayt scraper utilities
 */

import { type Compensation, CompensationInterval, type Location } from '../model';

/** Parse "Ad Difa, Riyadh, Saudi Arabia", "Dubai, UAE" or just "Kuwait". */
export function parseLocation(text: string): Location | null {
  const parts = text.split(',').map((part) => part.trim());
  const country = parts.pop();
  if (!country) return null;
  return { city: parts[0], state: parts[1], country };
}

/**
 * Parse "AED 29,380 - AED 33,053" or "$1,000 - $1,500". The card does not name
 * the period; the bands Bayt uses (SAR 3,750 to 5,625) only make sense monthly.
 */
export function parseSalary(text: string): Compensation | null {
  const match = text.match(/^(\$|[A-Z]{3})\s*([\d,]+)\s*-\s*(?:\$|[A-Z]{3})\s*([\d,]+)$/);
  if (!match) return null;
  const amount = (digits: string) => Number(digits.replace(/,/g, ''));
  return {
    interval: CompensationInterval.MONTHLY,
    minAmount: amount(match[2]),
    maxAmount: amount(match[3]),
    currency: match[1] === '$' ? 'USD' : match[1],
  };
}

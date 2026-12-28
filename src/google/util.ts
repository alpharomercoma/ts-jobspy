/**
 * Google Jobs scraper utilities
 */

import type { JobPost } from '../model';
import { SITE_DOMAIN } from './constant';
import {
  boardUrl,
  createLogger,
  extractEmailsFromText,
  getEnumFromJobType,
  loadHtml,
  parsePay,
  parseRelativeDate,
} from '../util';

const log = createLogger('Google');

/**
 * Recursively find job info in nested data structure
 */
export function findJobInfo(jobsData: unknown): unknown[] | null {
  if (typeof jobsData === 'object' && jobsData !== null) {
    if (Array.isArray(jobsData)) {
      for (const item of jobsData) {
        const result = findJobInfo(item);
        if (result) return result;
      }
    } else {
      const obj = jobsData as Record<string, unknown>;
      for (const [key, value] of Object.entries(obj)) {
        if (key === '520084652' && Array.isArray(value)) {
          return value as unknown[];
        }
        const result = findJobInfo(value);
        if (result) return result;
      }
    }
  }
  return null;
}

/**
 * Find job info from initial HTML page
 */
export function findJobInfoInitialPage(htmlText: string): unknown[][] {
  const pattern = /520084652":(\[.*?\]\s*])\s*}\s*]\s*]\s*]\s*]\s*]/g;
  const results: unknown[][] = [];

  for (const match of htmlText.matchAll(pattern)) {
    try {
      const parsed = JSON.parse(match[1]) as unknown[];
      results.push(parsed);
    } catch (e) {
      log.error(`Failed to parse match: ${(e as Error).message}`);
    }
  }

  return results;
}

/** The markup of each job card, in order. Parsed one at a time, so a long page stays cheap. */
export function splitCards(html: string): string[] {
  // Bounded: an open-ended scan from every "<div" is quadratic on a hostile page.
  return html.split(/(?=<div\s[^>]{0,500}\bdata-share-url=)/).slice(1);
}

/**
 * Read one card of the rendered results page. It holds the whole job (Google
 * shows it when the card is clicked) inside a <template>, which selectors do not
 * enter, hence the rename. Class names are generated, so none are used.
 */
export function parseCard(html: string, format: (html: string) => string): JobPost {
  const $ = loadHtml(html.replace(/<(\/?)template\b/g, '<$1div'));
  const shareUrl = $('[data-share-url]').attr('data-share-url') ?? '';
  const id = shareUrl.match(/[?&]htidocid=([^&]+)/)?.[1];
  const heading = $('[role=heading]').first();
  const title = heading.text().trim();
  if (!id || !title) throw new Error('card has no job id or title');
  const jobUrl = boardUrl(shareUrl, 'https://www.google.com', SITE_DOMAIN);

  // "Uber · San Francisco, CA · via Jobs.uber.com"
  const [companyName, place] = heading
    .next()
    .text()
    .split('·')
    .map((part) => part.trim())
    .filter((part) => part && !/^via /i.test(part));
  const [city, state, country] = (place ?? '').split(',').map((part) => part.trim());

  // "25 days ago", "174K-212K a year", "Full-time", "Work from home", "Health insurance"
  const facts = heading
    .nextAll()
    .eq(1)
    .find('span')
    .map((_, el) => $(el).text().trim())
    .get();
  const first = <T>(read: (fact: string) => T | null) =>
    facts.map(read).find((value) => value !== null) ?? null;
  const jobType = first(getEnumFromJobType);

  // The text is cut in two around a "..." that the full view hides.
  const about = $('h2')
    .filter((_, el) => $(el).text().trim() === 'Job description')
    .first()
    .parent();
  about.find('h2').remove();
  about
    .find('span')
    .filter((_, el) => $(el).text().trim() === '...')
    .remove();
  const text = about
    .children()
    .map((_, el) => $(el).html())
    .get()
    .join('');
  const description = text ? format(text) : null;

  return {
    id: `go-${decodeURIComponent(id)}`,
    title,
    companyName: companyName ?? null,
    location: place ? { city, state, country } : null,
    jobUrl,
    datePosted: first(parseRelativeDate),
    compensation: first(parsePay),
    jobType: jobType ? [jobType] : null,
    isRemote: [place, ...facts].some((fact) =>
      /^(remote|work from home|anywhere)$/i.test(fact ?? '')
    ),
    description,
    emails: extractEmailsFromText(description),
  };
}

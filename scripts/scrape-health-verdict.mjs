/**
 * Pure verdict logic for the scrape-health probe (kept separate so it can be
 * exercised without network access).
 */

/** Error name the scrapers use for HTTP 429 (see src/exception.ts). */
export const RATE_LIMIT_ERROR = 'RateLimitException';

/**
 * True when a probe result failed only because the board rate-limited us
 * (HTTP 429) before returning anything. From shared CI runner IPs this says
 * nothing about whether the scraper still works, so it must not be treated as
 * a regression. (A 'partial' result is judged by isPartialOnlyRateLimited.)
 */
export function isRateLimited(result) {
  return result.status === 'error' && result.errorName === RATE_LIMIT_ERROR;
}

/**
 * True when the board turned this client away. Anything else (no Chrome, a timeout, a page whose
 * shape changed) is not about the address, so asking from another one would not help.
 */
export function isRefused(result) {
  return (
    result.status === 'error' &&
    /HTTP 429|status code 40[136]\b|challenge|CAPTCHA|auth wall|interstitial/i.test(result.errorMessage ?? '')
  );
}

/** True when a try through the proxy failed on the way, so it says nothing about the board. */
export function isDeadAddress(result) {
  return (
    result.status === 'error' &&
    /tunnel|status code 502\b|scrape aborted after|net::ERR_|ECONNRESET|hang up/i.test(result.errorMessage ?? '')
  );
}

/**
 * A page-level 429 as the scrapers record it: `page <n>: <Site> responded
 * with HTTP 429 ...`. Anchored so a per-card error that merely mentions
 * "HTTP 429" cannot pass as rate limiting.
 */
const PAGE_429 = /^page \d+: \S+ responded with HTTP 429\b/;

/**
 * True when a 'partial' result was interrupted only by HTTP 429s on later
 * pages. Partial interruptions are reported as one ScrapeInterrupted error
 * whose message joins the per-page/per-job errors with '; '. Every segment
 * must name an HTTP 429; anything else (a card that failed to parse, a wall,
 * an unexpected status) means drift and must not pass as healthy. A segment
 * that cannot be attributed to a 429 fails safe toward reporting a regression.
 */
export function isPartialOnlyRateLimited(result) {
  if (result.status !== 'partial' || !result.errorMessage) return false;
  return result.errorMessage.split('; ').every((segment) => PAGE_429.test(segment));
}

/**
 * Classify one probe result against its expectation.
 * Returns { kind, label } where kind is one of:
 *   'ok' | 'regression' | 'rate-limited' | 'improvement' | 'known'
 * Only 'regression' should fail the run.
 */
export function verdictFor(result, exp) {
  // A 'partial' carries errors: jobs were found, but something went wrong
  // after (dropped cards, a wall on a later page). For a site we expect to
  // work that is a regression unless the only trouble was rate limiting.
  if (exp.working && result.status === 'partial') {
    if (isPartialOnlyRateLimited(result)) {
      return { kind: 'ok', label: '✅ ok (partial: a later page was rate limited)' };
    }
    return { kind: 'regression', label: '🔴 REGRESSION (partial: jobs dropped or scrape interrupted)' };
  }
  const working = result.status === 'ok' || result.status === 'partial';
  if (exp.working && !working) {
    // Once other addresses were tried too, "this runner is throttled" is no longer the reason.
    if (isRateLimited(result) && !result.proxyTries) {
      return {
        kind: 'rate-limited',
        label: '🟡 RATE LIMITED (inconclusive: board answered 429, scraper not exercised)',
      };
    }
    return { kind: 'regression', label: '🔴 REGRESSION' };
  }
  if (!exp.working && working) {
    if (result.status === 'partial' && !isPartialOnlyRateLimited(result)) {
      return {
        kind: 'improvement',
        label: '🟢 IMPROVEMENT, but partial with errors (inspect before re-enabling)',
      };
    }
    return { kind: 'improvement', label: '🟢 IMPROVEMENT (update expected file)' };
  }
  if (working) return { kind: 'ok', label: '✅ ok' };
  return {
    kind: 'known',
    label: `⚪ still ${result.status} (known: ${exp.reason ?? 'n/a'})`,
  };
}

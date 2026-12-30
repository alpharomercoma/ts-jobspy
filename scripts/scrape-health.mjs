/**
 * Daily scrape-health probe.
 *
 * Runs a small live scrape against each target site and compares the outcome
 * with scrape-health.expected.json. The goal is drift detection: we want to
 * know *when* a job board changes its API/markup or starts blocking us, and
 * conversely when a previously blocked site becomes reachable.
 *
 * Exit code is non-zero only when a site we expect to work regresses.
 * Improvements (a blocked site coming back) are reported but do not fail.
 * A site we expect to work that answers HTTP 429 (RateLimitException) is
 * retried once after a delay; if it is still rate limited the verdict is
 * "rate limited (inconclusive)": a warning, not a regression, because shared
 * CI runner IPs get throttled regardless of scraper health. Any other error
 * (wall, parser drift, unexpected status) still fails the run, and so does a
 * 'partial' result unless its only interruptions were 429s on later pages.
 *
 * Usage: node scripts/scrape-health.mjs [--site name] [--json out.json]
 * SCRAPE_HEALTH_BROWSER_URL is the Chrome that Google and ZipRecruiter need.
 * Requires a prior `npm run build` (imports from dist/).
 */
import { readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { isRateLimited, verdictFor } from './scrape-health-verdict.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const { scrapeJobs } = await import(join(root, 'dist/index.mjs'));

const expected = JSON.parse(readFileSync(join(root, 'scripts/scrape-health.expected.json'), 'utf8'));

// Wait before the single retry of a rate-limited site (override for local runs).
const RATE_LIMIT_RETRY_DELAY_MS = Number(process.env.SCRAPE_HEALTH_RETRY_DELAY_MS ?? 60_000);

const PROBE = {
  searchTerm: 'software engineer',
  location: 'San Francisco, CA',
  resultsWanted: 5,
  country: 'usa',
  timeoutMs: 180_000,
  ...(process.env.SCRAPE_HEALTH_BROWSER_URL && { browserUrl: process.env.SCRAPE_HEALTH_BROWSER_URL }),
};

// Naukri covers India: a US location could rightly find nothing.
const PROBE_BY_SITE = { naukri: { location: 'Bengaluru' } };

async function probe(site) {
  const t0 = Date.now();
  try {
    const { jobs, meta } = await scrapeJobs({ ...PROBE, ...PROBE_BY_SITE[site], sites: site });
    const siteMeta = meta.sites[0];
    const fieldCoverage = {
      title: jobs.filter((j) => j.title).length,
      company: jobs.filter((j) => j.company).length,
      datePosted: jobs.filter((j) => j.datePosted).length,
      description: jobs.filter((j) => j.description).length,
    };
    return {
      site,
      status: siteMeta.status,
      received: jobs.length,
      seconds: (Date.now() - t0) / 1000,
      fieldCoverage,
      ...(siteMeta.error && {
        errorName: siteMeta.error.name,
        errorMessage: siteMeta.error.message,
        error: `${siteMeta.error.name}: ${siteMeta.error.message}`.slice(0, 300),
      }),
    };
  } catch (err) {
    return {
      site,
      status: 'error',
      received: 0,
      seconds: (Date.now() - t0) / 1000,
      error: String(err?.message ?? err).slice(0, 300),
    };
  }
}

const siteArg = process.argv.indexOf('--site');
const sites = siteArg === -1 ? Object.keys(expected.sites) : [process.argv[siteArg + 1]];
if (!sites.every((site) => site in expected.sites)) {
  throw new Error(`--site must be one of: ${Object.keys(expected.sites).join(', ')}`);
}

const results = [];
for (const site of sites) {
  let result = await probe(site);
  if (expected.sites[site].working && isRateLimited(result)) {
    console.error(
      `${site}: rate limited (${result.error}); retrying once in ${RATE_LIMIT_RETRY_DELAY_MS / 1000}s`
    );
    await sleep(RATE_LIMIT_RETRY_DELAY_MS);
    const first = result;
    result = { ...(await probe(site)), retried: true, firstAttempt: { status: first.status, error: first.error } };
  }
  result.rateLimited = isRateLimited(result);
  results.push(result);
}

const report = {
  date: new Date().toISOString(),
  results,
};

const jsonOutIdx = process.argv.indexOf('--json');
if (jsonOutIdx !== -1 && process.argv[jsonOutIdx + 1]) {
  writeFileSync(process.argv[jsonOutIdx + 1], JSON.stringify(report, null, 2));
}

let regressions = 0;
let improvements = 0;
const rateLimited = [];
const lines = [
  '| Site | Expected | Actual | Jobs | Seconds | Verdict |',
  '|------|----------|--------|------|---------|---------|',
];
for (const r of results) {
  const exp = expected.sites[r.site];
  const { kind, label } = verdictFor(r, exp);
  if (kind === 'regression') regressions += 1;
  else if (kind === 'improvement') improvements += 1;
  else if (kind === 'rate-limited') rateLimited.push(r.site);
  const verdict = r.retried ? `${label} (after 1 retry)` : label;
  lines.push(
    `| ${r.site} | ${exp.working ? 'working' : 'not working'} | ${r.status}${r.error ? ` (${r.error.slice(0, 80)})` : ''} | ${r.received} | ${r.seconds.toFixed(1)} | ${verdict} |`
  );
}

if (rateLimited.length > 0) {
  lines.push(
    '',
    `> ⚠️ Rate limited (HTTP 429) even after a retry: ${rateLimited.join(', ')}. ` +
      'The board throttled this runner IP, so these scrapers were not exercised today. ' +
      'This does not fail the run; if it persists for days, verify from a residential IP.'
  );
}

const summary = lines.join('\n');
console.log(summary);
console.log(JSON.stringify(report, null, 2));

if (process.env.GITHUB_STEP_SUMMARY) {
  appendFileSync(
    process.env.GITHUB_STEP_SUMMARY,
    `## Scrape health - ${report.date}\n\n${summary}\n`
  );
}

for (const site of rateLimited) {
  // GitHub Actions annotation: visible on the run page without failing it.
  console.log(
    `::warning title=Scrape health: ${site} rate limited::${site} answered HTTP 429 twice; scraper health could not be verified from this runner.`
  );
}

if (regressions > 0) {
  console.error(`\n${regressions} site(s) regressed.`);
  process.exit(1);
}
if (improvements > 0) {
  console.error(
    `\n${improvements} previously blocked site(s) now respond - consider re-enabling and updating scripts/scrape-health.expected.json.`
  );
}

/**
 * The second try after a Naukri HTTP 500, through the public API and the real
 * session: only the network (axios' adapter) and the clock are stood in for.
 */
import axios, { AxiosError, type InternalAxiosRequestConfig } from 'axios';
import { scrapeJobs } from '../src';

type Answer = 'jobs' | 500 | 'reset';

const realAdapter = axios.defaults.adapter;
afterEach(() => {
  axios.defaults.adapter = realAdapter;
  jest.useRealTimers();
});

/** Search 40 jobs (two pages) against `answers`, the last one repeating. */
async function search(answers: Answer[], options: { timeoutMs?: number } = {}) {
  jest.useFakeTimers();
  const pages: number[] = [];
  axios.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
    const page = config.params.pageNo as number;
    const answer = answers[Math.min(pages.push(page), answers.length) - 1];
    if (answer === 'reset') throw new AxiosError('socket hang up', 'ECONNRESET', config);
    const jobDetails = Array.from({ length: 20 }, (_, i) => ({
      jobId: `${page}-${i}`,
      title: 'Engineer',
      companyName: 'Acme',
      jdURL: `/job-${page}-${i}`,
      placeholders: [],
    }));
    return answer === 500
      ? { status: 500, statusText: '', headers: {}, config, data: { message: 'Read timed out' } }
      : { status: 200, statusText: '', headers: {}, config, data: { jobDetails } };
  };
  const pending = scrapeJobs({
    sites: 'naukri',
    searchTerm: 'engineer',
    resultsWanted: 40,
    ...options,
  });
  await jest.runAllTimersAsync();
  const { jobs, meta } = await pending;
  return { pages, jobs, site: meta.sites[0] };
}

it('recovers on the first and on a later page', async () => {
  const { pages, site } = await search([500, 'jobs', 500, 'jobs']);
  expect(site).toMatchObject({ status: 'ok', jobs: 40 });
  expect(pages).toEqual([1, 1, 2, 2]);
});

it('tries one page at most 4 times, lost connections included', async () => {
  const { pages, site } = await search(['reset', 500, 'reset', 'reset', 'jobs']);
  expect(site.status).toBe('error');
  expect(pages).toEqual([1, 1, 1, 1]);
});

it('ends the pause when timeoutMs runs out', async () => {
  const { pages, site } = await search([500, 'jobs'], { timeoutMs: 500 });
  expect(site).toMatchObject({ status: 'error', jobs: 0 });
  expect(site.error?.message).toMatch(/aborted after 500ms timeout/);
  expect(pages).toEqual([1]);
});

it('keeps the first page when timeoutMs runs out in the pause of the second', async () => {
  // The delay between pages and the pause are random: pin both to their minimum.
  const random = jest.spyOn(Math, 'random').mockReturnValue(0);
  const { Naukri } = await import('../src/naukri');
  const betweenPages = (new Naukri() as unknown as { delay: number }).delay * 1000;
  const { pages, jobs, site } = await search(['jobs', 500, 'jobs'], {
    timeoutMs: betweenPages + 500,
  });
  random.mockRestore();
  expect(site.status).toBe('partial');
  expect(jobs).toHaveLength(20);
  expect(pages).toEqual([1, 2]);
});

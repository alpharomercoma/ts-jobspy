/**
 * Neither descriptionFormat 'html' nor a link field may hand a consumer something
 * executable taken from a job board, regardless of which scraper produced it.
 */
import type { JobPost, JobResponse } from '../src/model';

let response: JobResponse = { jobs: [] };
jest.mock('../src/indeed', () => ({
  Indeed: jest.fn().mockImplementation(() => ({ scrape: () => Promise.resolve(response) })),
}));

import { scrapeJobs } from '../src/index';

const post: JobPost = {
  id: 'x1',
  title: 'Engineer',
  companyName: 'Acme',
  jobUrl: 'https://indeed.com/1',
  location: { city: 'SF', state: 'CA', country: 'USA' },
  description: '<p>Build things</p><script>alert(1)</script><a href="javascript:x()">apply</a>',
  datePosted: new Date('2026-09-01T00:00:00Z'),
};

it('strips script elements and script URLs from html descriptions', async () => {
  response = { jobs: [post] };
  const { jobs } = await scrapeJobs({ sites: 'indeed', descriptionFormat: 'html' });
  expect(jobs[0].description).toContain('<p>Build things</p>');
  expect(jobs[0].description).not.toMatch(/<script|alert\(|javascript:/i);
});

describe('links a caller may open', () => {
  const links = (link: string) => ({
    jobUrlDirect: link,
    companyUrl: link,
    companyUrlDirect: link,
    companyLogo: link,
    bannerPhotoUrl: link,
  });

  it.each(['http://acme.test/a', 'https://acme.test/a', 'www.acme.test'])(
    'keeps %s',
    async (link) => {
      response = { jobs: [{ ...post, ...links(link) }] };
      const { jobs } = await scrapeJobs({ sites: 'indeed' });
      expect(jobs[0]).toMatchObject(links(link));
    }
  );

  it.each([
    'javascript:alert(1)',
    ' java\nscript:alert(1)',
    'data:text/html,x',
    'https://indeed.com@evil.test/',
  ])('drops %j, and reports a job whose own link it is', async (link) => {
    response = {
      jobs: [
        { ...post, ...links(link) },
        { ...post, id: 'x2', jobUrl: link },
      ],
    };
    const { jobs, meta } = await scrapeJobs({ sites: 'indeed' });
    expect(jobs).toHaveLength(1);
    for (const key of Object.keys(links(''))) expect(jobs[0]).toHaveProperty(key, null);
    expect(meta.sites[0]).toMatchObject({ status: 'partial', jobs: 1 });
    expect(meta.sites[0].error?.message).toMatch(/not a web address/);
  });
});

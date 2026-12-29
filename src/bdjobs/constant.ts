/**
 * BDJobs scraper constants
 */

import { JobType } from '../model';

/** The open JSON API behind the site's own search page (bdjobs.com/h/jobs). */
export const API_URL = 'https://api.bdjobs.com/jobs/api/v1';

/** Job types the API can filter by, as it spells them. */
export const JOB_NATURES: Partial<Record<JobType, string>> = {
  [JobType.FULL_TIME]: 'FullTime',
  [JobType.PART_TIME]: 'PartTime',
  [JobType.CONTRACT]: 'Contract',
  [JobType.INTERNSHIP]: 'Intern',
};

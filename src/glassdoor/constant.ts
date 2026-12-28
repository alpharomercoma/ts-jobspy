/**
 * Glassdoor scraper constants
 */

/** Origin and referer are added per country domain. */
export const HEADERS: Record<string, string> = {
  accept: '*/*',
  'accept-language': 'en-US,en;q=0.9',
  'apollographql-client-name': 'job-search-next',
  'content-type': 'application/json',
  // The site's own pages send the literal '1'; nothing checks for more.
  'gd-csrf-token': '1',
  'sec-fetch-dest': 'empty',
  'sec-fetch-mode': 'cors',
  'sec-fetch-site': 'same-origin',
};

/** The only search radii the board accepts, in miles. */
export const RADII = [0, 5, 10, 15, 25, 50, 100];

export const JOB_DETAIL_QUERY = `
  query JobDetailQuery($jl: Long!, $queryString: String, $pageTypeEnum: PageTypeEnum) {
    jobview: jobView(
      listingId: $jl
      contextHolder: {queryString: $queryString, pageTypeEnum: $pageTypeEnum}
    ) {
      job {
        description
        __typename
      }
      __typename
    }
  }
`;

/**
 * Naukri scraper constants
 */

/**
 * The search API decides on the client identity alone: this one gets results,
 * while a browser or default user-agent gets HTTP 406 "recaptcha required".
 */
export const HEADERS: Record<string, string> = {
  accept: 'application/json',
  'accept-language': 'en-US,en;q=0.9',
  appid: '109',
  systemid: 'Naukri',
  'user-agent': 'okhttp/4.12.0',
};

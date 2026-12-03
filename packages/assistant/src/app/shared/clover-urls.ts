export const CLOVER_EXTERNAL_BASE_URL = 'https://192.168.153.1';

export const CLOVER_URLS = {
  auth: CLOVER_EXTERNAL_BASE_URL,
  signIn: `${CLOVER_EXTERNAL_BASE_URL}/signin/`,
  help: `${CLOVER_EXTERNAL_BASE_URL}/docs/getting-started`,
  profile: `${CLOVER_EXTERNAL_BASE_URL}/profile`,
  officialSite: `${CLOVER_EXTERNAL_BASE_URL}/official-site`,
} as const;

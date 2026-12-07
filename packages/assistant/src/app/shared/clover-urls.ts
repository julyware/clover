export const CLOVER_EXTERNAL_BASE_URL = 'https://julyware.com';

export const CLOVER_URLS = {
  auth: CLOVER_EXTERNAL_BASE_URL,
  signIn: `${CLOVER_EXTERNAL_BASE_URL}/signin/`,
  help: `${CLOVER_EXTERNAL_BASE_URL}/docs/getting-started`,
  profile: `${CLOVER_EXTERNAL_BASE_URL}/profile`,
  // 官网部署在站点根路径（julyware.com 本身就是官网），没有 /official-site 子路径
  officialSite: CLOVER_EXTERNAL_BASE_URL,
} as const;

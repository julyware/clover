export const CLOVER_EXTERNAL_BASE_URL = 'https://julyware.com';

// 站点整体挂在 /clover/ 下（官网 + signin/signup/forgot/reset 四个登录页），
// 根路径只做 301 跳转，所以页面链接都要带 /clover 前缀。
const CLOVER_SITE_BASE_URL = `${CLOVER_EXTERNAL_BASE_URL}/clover`;

export const CLOVER_URLS = {
  // 接口仍在域名根下：/api/auth/* ✔，别跟着页面一起加 /clover
  auth: CLOVER_EXTERNAL_BASE_URL,
  signIn: `${CLOVER_SITE_BASE_URL}/signin/`,
  help: `${CLOVER_SITE_BASE_URL}/docs/getting-started`,
  profile: `${CLOVER_SITE_BASE_URL}/profile`,
  officialSite: `${CLOVER_SITE_BASE_URL}/`,
  donate: `${CLOVER_SITE_BASE_URL}/donate`,
} as const;

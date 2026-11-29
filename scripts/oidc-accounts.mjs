import { createAccessStore } from '../web/backend/access.mjs';

const [operation, subject, userId, ...extra] = process.argv.slice(2);
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
try {
  const issuer = new URL(process.env.VOICE_STUDIO_OIDC_ISSUER);
  if (issuer.protocol !== 'https:' || issuer.username || issuer.password || issuer.search || issuer.hash ||
      issuer.href !== process.env.VOICE_STUDIO_OIDC_ISSUER || !process.env.VOICE_STUDIO_AUTH_DB) {
    throw new Error('请指定确切的 HTTPS issuer 与要使用的账号数据库。');
  }
  if (extra.length || !(
    (operation === 'bind' && uuid.test(subject) && uuid.test(userId)) ||
    (operation === 'unbind' && uuid.test(subject) && userId === undefined) ||
    (operation === 'list' && subject === undefined)
  )) throw new Error('用法：oidc-accounts.mjs bind <Keycloak-sub> <Voice-Studio-user-ID> | unbind <Keycloak-sub> | list');
  const access = createAccessStore();
  try {
    if (operation === 'bind') {
      access.bindOidc(issuer.href, subject, userId);
      console.log('已登记账号绑定。');
    } else if (operation === 'unbind') {
      console.log(access.unbindOidc(issuer.href, subject) ? '已解除绑定并撤销统一登录会话。' : '无此绑定。');
    } else {
      console.log(JSON.stringify(access.listOidc(issuer.href)));
    }
  } finally {
    access.close();
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}

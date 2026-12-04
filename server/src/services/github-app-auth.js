import { createSign } from 'node:crypto';
import { readFileSync } from 'node:fs';

const REFRESH_MARGIN_MS = 5 * 60 * 1000;
const RETRY_DELAY_MS = 60 * 1000;

export function appAuthConfigured(env = process.env) {
  return Boolean(env.GITHUB_APP_ID && env.GITHUB_INSTALLATION_ID &&
    (env.GITHUB_PRIVATE_KEY || env.GITHUB_PRIVATE_KEY_PATH));
}

export function createTokenProvider({ env = process.env, fetchImpl = fetch, now = Date.now, autoRefresh = true } = {}) {
  let cached = null;
  let pending = null;
  let timer = null;

  function schedule(delay) {
    if (!autoRefresh) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      getToken().catch(() => schedule(RETRY_DELAY_MS));
    }, Math.max(1000, delay));
    timer.unref?.();
  }

  async function mint() {
    try {
      const appId = env.GITHUB_APP_ID;
      const installationId = env.GITHUB_INSTALLATION_ID;
      if (!/^\d+$/.test(appId || '') || !/^\d+$/.test(installationId || '')) throw new Error();
      const key = env.GITHUB_PRIVATE_KEY
        ? env.GITHUB_PRIVATE_KEY.replace(/\\n/g, '\n')
        : readFileSync(env.GITHUB_PRIVATE_KEY_PATH, 'utf8');
      const seconds = Math.floor(now() / 1000);
      const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
      const input = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({ iat: seconds - 60, exp: seconds + 540, iss: appId })}`;
      const jwt = `${input}.${createSign('RSA-SHA256').update(input).sign(key, 'base64url')}`;
      const response = await fetchImpl(`https://api.github.com/app/installations/${installationId}/access_tokens`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${jwt}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'Content-Type': 'application/json' },
        body: JSON.stringify({ permissions: { contents: 'read', metadata: 'read' } }),
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) throw new Error();
      const data = await response.json();
      const expiresAt = Date.parse(data.expires_at);
      if (typeof data.token !== 'string' || !data.token || !Number.isFinite(expiresAt) || expiresAt <= now() + REFRESH_MARGIN_MS) throw new Error();
      cached = { token: data.token, expiresAt };
      schedule(expiresAt - now() - REFRESH_MARGIN_MS);
      return cached.token;
    } catch {
      schedule(RETRY_DELAY_MS);
      const error = new Error('GitHub App authentication failed. Check the app ID, installation ID, private key and read permissions.');
      error.status = 502;
      throw error;
    }
  }

  async function getToken() {
    if (cached && cached.expiresAt - now() > REFRESH_MARGIN_MS) {
      schedule(cached.expiresAt - now() - REFRESH_MARGIN_MS);
      return cached.token;
    }
    if (!pending) pending = mint().finally(() => { pending = null; });
    return pending;
  }

  function invalidate(token) {
    if (cached?.token === token) cached = null;
  }

  return { getToken, invalidate };
}

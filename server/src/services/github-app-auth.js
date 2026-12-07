import { createPrivateKey, createSign } from 'node:crypto';
import { readFileSync } from 'node:fs';

const REFRESH_MARGIN_MS = 5 * 60 * 1000;
const RETRY_DELAY_MS = 60 * 1000;

export function parsePrivateKey(value) {
  // Accept full PEM, escaped PEM, bare DER base64, or base64-wrapped PEM.
  // Bound decoding depth and never expose key data in errors or logs.
  const candidates = [String(value || '')];
  const seen = new Set();
  for (let i = 0; i < candidates.length && i < 8; i++) {
    let input = candidates[i].replace(/^\uFEFF/, '').trim();
    if (!input || seen.has(input)) continue;
    seen.add(input);
    if (input.startsWith('"') && input.endsWith('"')) {
      try {
        const decoded = JSON.parse(input);
        if (typeof decoded === 'string') candidates.push(decoded);
      } catch {}
    }
    if ((input.startsWith('"') && input.endsWith('"')) ||
        (input.startsWith("'") && input.endsWith("'"))) {
      input = input.slice(1, -1).trim();
    }
    input = input.replace(/\\r\\n|\\n|\\r/g, '\n');
    const match = input.match(/-----BEGIN (RSA PRIVATE KEY|PRIVATE KEY)-----([\s\S]*?)-----END \1-----/);
    if (match) {
      const body = match[2].replace(/\s/g, '');
      const normalized = '-----BEGIN ' + match[1] + '-----\n' +
        (body.match(/.{1,64}/g) || []).join('\n') +
        '\n-----END ' + match[1] + '-----\n';
      try {
        const key = createPrivateKey(normalized);
        if (key.asymmetricKeyType === 'rsa') return key;
      } catch {}
      candidates.push(body);
    }
    const compact = input.replace(/\s/g, '').replace(/-/g, '+').replace(/_/g, '/');
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(compact) || compact.length % 4 === 1) continue;
    const bytes = Buffer.from(compact, 'base64');
    for (const type of ['pkcs1', 'pkcs8']) {
      try {
        const key = createPrivateKey({ key: bytes, format: 'der', type });
        if (key.asymmetricKeyType === 'rsa') return key;
      } catch {}
    }
    const decoded = bytes.toString('utf8').trim();
    // A second encoding layer is occasionally introduced by clipboard tools.
    if (/^[\x09\x0A\x0D\x20-\x7E\uFEFF]+$/.test(decoded)) candidates.push(decoded);
  }
  throw new Error('Invalid or incomplete RSA private key');
}

function loadPrivateKey(env) {
  if (env.GITHUB_PRIVATE_KEY) {
    try { return parsePrivateKey(env.GITHUB_PRIVATE_KEY); } catch {
      if (!env.GITHUB_PRIVATE_KEY_PATH) throw new Error('Invalid environment PEM');
    }
  }
  return parsePrivateKey(readFileSync(env.GITHUB_PRIVATE_KEY_PATH, 'utf8'));
}

export function appAuthConfigured(env = process.env) {
  return Boolean(env.GITHUB_APP_ID && env.GITHUB_INSTALLATION_ID &&
    (env.GITHUB_PRIVATE_KEY || env.GITHUB_PRIVATE_KEY_PATH));
}

export function createTokenProvider({ env = process.env, fetchImpl = fetch, now = Date.now, autoRefresh = true } = {}) {
  let cached = null;
  let pending = null;
  let timer = null;
  let retryAt = 0;

  function schedule(delay) {
    if (!autoRefresh) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      getToken().catch(() => schedule(RETRY_DELAY_MS));
    }, Math.max(1000, delay));
    timer.unref?.();
  }

  async function mint() {
    let stage = 'validate IDs';
    let httpStatus;
    try {
      const appId = env.GITHUB_APP_ID;
      const installationId = env.GITHUB_INSTALLATION_ID;
      if (!/^\d+$/.test(appId || '') || !/^\d+$/.test(installationId || '')) throw new Error();
      stage = 'load or parse RSA private key';
      const key = loadPrivateKey(env);
      stage = 'sign app JWT';
      const seconds = Math.floor(now() / 1000);
      const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
      const input = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({ iat: seconds - 60, exp: seconds + 540, iss: appId })}`;
      const jwt = `${input}.${createSign('RSA-SHA256').update(input).sign(key, 'base64url')}`;
      stage = 'request installation token';
      const response = await fetchImpl(`https://api.github.com/app/installations/${installationId}/access_tokens`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${jwt}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'Content-Type': 'application/json' },
        body: JSON.stringify({ permissions: { contents: 'read', metadata: 'read' } }),
        signal: AbortSignal.timeout(15000),
      });
      httpStatus = response.status;
      if (!response.ok) throw new Error();
      stage = 'validate token response';
      const data = await response.json();
      const expiresAt = Date.parse(data.expires_at);
      if (typeof data.token !== 'string' || !data.token || !Number.isFinite(expiresAt) || expiresAt <= now() + REFRESH_MARGIN_MS) throw new Error();
      cached = { token: data.token, expiresAt };
      retryAt = 0;
      console.info('[github-app] Installation token issued; renewal scheduled.');
      schedule(expiresAt - now() - REFRESH_MARGIN_MS);
      return cached.token;
    } catch {
      retryAt = now() + RETRY_DELAY_MS;
      console.warn('[github-app] Authentication failed at ' + stage + (httpStatus ? ' (HTTP ' + httpStatus + ')' : ''));
      schedule(RETRY_DELAY_MS);
      const error = new Error('GitHub App authentication failed. Check the app ID, installation ID, private key and read permissions.');
      error.status = 502;
      error.code = 'GITHUB_APP_AUTH_FAILED';
      throw error;
    }
  }

  async function getToken() {
    if (cached && cached.expiresAt - now() > REFRESH_MARGIN_MS) {
      schedule(cached.expiresAt - now() - REFRESH_MARGIN_MS);
      return cached.token;
    }
    if (!pending && now() < retryAt) {
      const error = new Error('GitHub App authentication temporarily unavailable.');
      error.code = 'GITHUB_APP_AUTH_FAILED';
      error.status = 502;
      throw error;
    }
    if (!pending) pending = mint().finally(() => { pending = null; });
    return pending;
  }

  function invalidate(token) {
    if (cached?.token === token) cached = null;
  }

  return { getToken, invalidate };
}

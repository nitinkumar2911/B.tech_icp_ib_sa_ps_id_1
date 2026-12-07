import { Octokit } from '@octokit/rest';
import { appAuthConfigured, createTokenProvider } from './github-app-auth.js';
import Snapshot from '../models/Snapshot.js';
import ApiQuota from '../models/ApiQuota.js';
import { AppError } from '../middlewares/error.middleware.js';

const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000;
const SNAPSHOT_RETENTION_MS = 30 * TWENTY_FOUR_HOURS_MS;
const REPOS_PER_PAGE = 100;
const MAX_REPO_PAGES = 3; // 300 repos max
const MAX_README_LENGTH = 6000;

let cachedOctokit = null;
let cachedToken = null;
let appOctokit = null;
let blockedUntil = 0;
let blockedError = null;

function isQuotaError(error) {
  const h = error?.response?.headers || {};
  return error?.status === 429 || (error?.status === 403 &&
    (String(h['x-ratelimit-remaining']) === '0' ||
      h['retry-after'] !== undefined || /rate limit|abuse detection/i.test(error?.message || '')));
}

function isPermissionError(error) {
  return error?.status === 403 && !isQuotaError(error) &&
    /resource not accessible|permission|forbidden|not authorized/i.test(error?.message || '');
}

function reportFailure(error, mode) {
  const h = error?.response?.headers || {};
  console.warn('[github-api] request failed', JSON.stringify({
    mode, status: error?.status, quota: h['x-ratelimit-limit'],
    remaining: h['x-ratelimit-remaining'], reset: h['x-ratelimit-reset'],
    retryAfter: h['retry-after'], rateLimited: isQuotaError(error),
    permissionDenied: isPermissionError(error),
    acceptedPermissions: h['x-accepted-github-permissions']
  }));
}

function rememberQuota(error) {
  if (!isQuotaError(error)) return;
  const h = error?.response?.headers || {};
  const retry = Number(h['retry-after']);
  const reset = Number(h['x-ratelimit-reset']) * 1000;
  const primary = String(h['x-ratelimit-remaining']) === '0';
  blockedUntil = Math.max(Date.now() + 60000,
    Number.isFinite(retry) && retry > 0 ? Date.now() + retry * 1000 : 0,
    primary && Number.isFinite(reset) ? reset : 0);
  blockedError = error;
}

/**
 * Explicitly authenticate requests using the SDK's token auth strategy.
 * Fall back only for authentication or permission errors, never for rate limits.
 */
function getOctokit() {
  if (appAuthConfigured()) {
    if (!appOctokit) {
      const provider = createTokenProvider();
      appOctokit = new Octokit();
      let authenticatedClient = null;
      let authenticatedToken = null;
      appOctokit.hook.wrap('request', async (request, options) => {
        if (Date.now() < blockedUntil && blockedError) throw blockedError;
        // Octokit endpoint options contain the outer client's request.hook.
        // Never forward that hook to another Octokit client: it recursively
        // re-enters this wrapper and exhausts the Node heap.
        const { headers, request: outerRequest, ...rest } = options;
        const { hook: ignoredHook, ...safeRequestOptions } = outerRequest || {};
        const safeHeaders = { ...headers };
        delete safeHeaders.authorization;
        delete safeHeaders.Authorization;
        const send = (value) => {
          if (authenticatedToken !== value || !authenticatedClient) {
            authenticatedToken = value;
            authenticatedClient = new Octokit({ auth: value });
          }
          return authenticatedClient.request({ ...rest, headers: safeHeaders, request: safeRequestOptions });
        };
        const attempt = async (fn, mode) => {
          try { return await fn(); }
          catch (error) {
            reportFailure(error, mode);
            rememberQuota(error);
            throw error;
          }
        };
        const fallback = async () => {
          const backup = process.env.GITHUB_APP_TOKEN?.trim();
          if (backup) {
            try { return await attempt(() => send(backup), 'backup-token'); }
            catch (error) {
              if (error?.status !== 401 && !isPermissionError(error)) throw error;
            }
          }
          return attempt(() => request({ ...rest, headers: safeHeaders, request: safeRequestOptions }), 'public');
        };
        let token;
        try { token = await provider.getToken(); }
        catch (error) {
          if (error?.code !== 'GITHUB_APP_AUTH_FAILED' || options.method !== 'GET') throw error;
          return fallback();
        }
        try { return await attempt(() => send(token), 'installation'); }
        catch (error) {
          if (isPermissionError(error) && options.method === 'GET') return fallback();
          if (error?.status !== 401) throw error;
          provider.invalidate(token);
          try { token = await provider.getToken(); }
          catch (refreshError) {
            if (refreshError?.code !== 'GITHUB_APP_AUTH_FAILED' || options.method !== 'GET') throw refreshError;
            return fallback();
          }
          try { return await attempt(() => send(token), 'installation-renewed'); }
          catch (retryError) {
            if (options.method !== 'GET' || (retryError?.status !== 401 && !isPermissionError(retryError))) throw retryError;
            return fallback();
          }
        }
      });
    }
    return appOctokit;
  }

  const token = process.env.GITHUB_APP_TOKEN?.trim() || '';
  if (!cachedOctokit || cachedToken !== token) {
    cachedToken = token;
    cachedOctokit = new Octokit(token ? { auth: token } : {});
    cachedOctokit.hook.wrap('request', async (request, options) => {
      if (Date.now() < blockedUntil && blockedError) throw blockedError;
      try { return await request(options); }
      catch (error) {
        reportFailure(error, token ? 'backup-token' : 'public');
        rememberQuota(error);
        throw error;
      }
    });
  }
  return cachedOctokit;
}

/**
 * Persist a rate-limit sample from GitHub response headers when available.
 * @param {Record<string, string | number | undefined>} headers
 */
async function recordRateLimit(headers = {}) {
  const remainingRaw = headers['x-ratelimit-remaining'];
  const resetRaw = headers['x-ratelimit-reset'];

  if (remainingRaw === undefined || resetRaw === undefined) {
    return;
  }

  const remaining = Number(remainingRaw);
  const resetSeconds = Number(resetRaw);
  if (Number.isNaN(remaining) || Number.isNaN(resetSeconds)) {
    return;
  }

  const tokenType = Number(headers['x-ratelimit-limit']) === 60
    ? 'UNAUTHENTICATED'
    : (appAuthConfigured() || process.env.GITHUB_APP_TOKEN)
      ? 'GITHUB_APP_TOKEN'
      : 'UNAUTHENTICATED';

  try {
    await ApiQuota.create({
      tokenType,
      remaining,
      resetAt: new Date(resetSeconds * 1000),
      sampledAt: new Date(),
    });
  } catch {
    // Non-critical telemetry failure should not abort GitHub operations.
  }
}

/**
 * Translate Octokit errors into standardized AppError instances.
 * @param {any} err
 * @throws {AppError}
 */
async function handleGitHubError(err) {
  const headers = err?.response?.headers || {};
  await recordRateLimit(headers);

  if (err?.status === 404) {
    throw new AppError(
      'GitHub user not found',
      404,
      'GITHUB_USER_NOT_FOUND'
    );
  }

  const isRateLimit = isQuotaError(err);

  if (isRateLimit) {
    const retryAfter = Number(headers['retry-after']);
    const resetSeconds = Number(headers['x-ratelimit-reset']);
    const resetMs = Number.isFinite(retryAfter) && retryAfter > 0
      ? Date.now() + retryAfter * 1000
      : (Number.isFinite(resetSeconds) && resetSeconds > 0 ? resetSeconds * 1000 : NaN);
    const effectiveReset = Math.max(blockedUntil, Number.isFinite(resetMs) ? resetMs : 0);
    const resetAt = effectiveReset > 0 ? new Date(effectiveReset).toISOString() : null;
    const tokenConfigured = Number(headers['x-ratelimit-limit']) !== 60 &&
      (appAuthConfigured() || Boolean(process.env.GITHUB_APP_TOKEN));
    const retryMessage = resetAt && effectiveReset > Date.now() ? ' Retry after ' + resetAt + ' (UTC).' : ' Please retry later.';

    throw new AppError(
      'GitHub API rate limit exceeded.' + (tokenConfigured ? '' : ' Public API quota is in use; check server GitHub authentication.') + retryMessage,
      403,
      'RATE_LIMIT_EXCEEDED',
      {
        ...(resetAt ? { resetAt } : {}),
        tokenConfigured,
      }
    );
  }

  if (isPermissionError(err)) {
    throw new AppError('GitHub denied access to this resource. Check GitHub App read permissions or configure a valid public-read backup token.', 403, 'GITHUB_PERMISSION_DENIED');
  }

  throw new AppError(
    err?.message || 'GitHub API request failed',
    err?.status || 502,
    'GITHUB_API_ERROR'
  );
}

/**
 * Find the latest cached Snapshot for a username.
 * @param {string} username
 * @param {{ onlyValid?: boolean }} [options]
 */
export async function findSnapshotCache(username, { onlyValid = true } = {}) {
  const normalized = username.trim().toLowerCase();
  const query = { githubUsername: normalized };
  if (onlyValid) {
    query.expiresAt = { $gt: new Date() };
    query.fetchedAt = { $gt: new Date(Date.now() - TWENTY_FOUR_HOURS_MS) };
    query.rateLimitFallback = { $ne: true };
  }
  return Snapshot.findOne(query).sort({ fetchedAt: -1 });
}

/**
 * Fetch a GitHub user's profile with conditional ETag support.
 */
export async function fetchUserProfile(username, { cachedSnapshot = null } = {}) {
  const octokit = getOctokit();
  const normalized = username.trim().toLowerCase();
  const profileEtag = cachedSnapshot?.etags?.profile;

  try {
    const response = await octokit.rest.users.getByUsername({
      username: normalized,
      headers: profileEtag ? { 'if-none-match': profileEtag } : undefined,
    });

    await recordRateLimit(response.headers);

    const data = response.data;
    return {
      profile: {
        name: data.name || data.login,
        bio: data.bio || '',
        avatarUrl: data.avatar_url || '',
        location: data.location || '',
        blog: data.blog || '',
        followers: data.followers ?? 0,
        publicRepos: data.public_repos ?? 0,
      },
      etag: response.headers.etag || '',
      githubCalls: 1,
      cacheHits: 0,
    };
  } catch (err) {
    if (err?.status === 304 && cachedSnapshot?.profile) {
      await recordRateLimit(err?.response?.headers);
      return {
        profile: cachedSnapshot.profile,
        etag: profileEtag || '',
        githubCalls: 0,
        cacheHits: 1,
      };
    }

    await handleGitHubError(err);
  }
}

/**
 * Paginate up to 300 public repositories with conditional ETag support per page.
 */
export async function fetchUserRepos(username, { cachedSnapshot = null } = {}) {
  const octokit = getOctokit();
  const normalized = username.trim().toLowerCase();
  const repos = [];
  const etags = {};
  let githubCalls = 0;
  let cacheHits = 0;

  for (let page = 1; page <= MAX_REPO_PAGES; page += 1) {
    const etagKey = `repos_page_${page}`;
    const pageEtag = cachedSnapshot?.etags?.[etagKey];

    try {
      const response = await octokit.rest.repos.listForUser({
        username: normalized,
        per_page: REPOS_PER_PAGE,
        page,
        sort: 'updated',
        headers: pageEtag ? { 'if-none-match': pageEtag } : undefined,
      });

      githubCalls += 1;
      await recordRateLimit(response.headers);

      const responseEtag = response.headers.etag || '';
      if (responseEtag) {
        etags[etagKey] = responseEtag;
      }

      const mapped = response.data.map((repo) => ({
        id: repo.id,
        name: repo.name,
        description: repo.description || '',
        homepage: repo.homepage || '',
        stars: repo.stargazers_count ?? 0,
        forks: repo.forks_count ?? 0,
        language: repo.language || null,
        topics: Array.isArray(repo.topics) ? repo.topics : [],
        isFork: Boolean(repo.fork),
        archived: Boolean(repo.archived),
        pushedAt: repo.pushed_at ? new Date(repo.pushed_at) : null,
        readmeExcerpt: '',
        etag: responseEtag,
      }));

      repos.push(...mapped);

      if (response.data.length < REPOS_PER_PAGE) {
        break;
      }
    } catch (err) {
      if (err?.status === 304 && Array.isArray(cachedSnapshot?.repos)) {
        cacheHits += 1;
        await recordRateLimit(err?.response?.headers);

        if (pageEtag) {
          etags[etagKey] = pageEtag;
        }

        const start = (page - 1) * REPOS_PER_PAGE;
        const pageSlice = cachedSnapshot.repos.slice(
          start,
          start + REPOS_PER_PAGE
        );
        repos.push(...pageSlice);

        if (pageSlice.length < REPOS_PER_PAGE) {
          break;
        }
        continue;
      }

      await handleGitHubError(err);
    }
  }

  return {
    repos,
    etags,
    languages: aggregateLanguages(repos),
    githubCalls,
    cacheHits,
  };
}

/**
 * Build a language frequency map across repositories.
 * @param {Array<{ language?: string | null }>} repos
 * @returns {Record<string, number>}
 */
export function aggregateLanguages(repos = []) {
  return repos.reduce((acc, repo) => {
    if (repo.language) {
      acc[repo.language] = (acc[repo.language] || 0) + 1;
    }
    return acc;
  }, {});
}

/**
 * Fetch and cache a GitHub snapshot (profile + up to 300 repos).
 * Returns cached Snapshot immediately when valid and !forceRefresh.
 */
export async function fetchGitHubSnapshot(
  username,
  { forceRefresh = false, persist = true } = {}
) {
  if (!username || typeof username !== 'string') {
    throw new AppError('GitHub username is required', 400, 'INVALID_USERNAME');
  }

  const normalized = username.trim().toLowerCase();

  if (!forceRefresh) {
    const validCache = await findSnapshotCache(normalized, { onlyValid: true });
    if (validCache) {
      return {
        snapshot: validCache,
        githubCalls: 0,
        cacheHits: 1,
        cacheHit: true,
      };
    }
  }

  const previousSnapshot = await findSnapshotCache(normalized, {
    onlyValid: false,
  });

  const profileResult = await fetchUserProfile(normalized, {
    cachedSnapshot: previousSnapshot,
  });
  const reposResult = await fetchUserRepos(normalized, {
    cachedSnapshot: previousSnapshot,
  });

  const githubCalls = profileResult.githubCalls + reposResult.githubCalls;
  const cacheHits = profileResult.cacheHits + reposResult.cacheHits;

  const etags = {
    ...(profileResult.etag ? { profile: profileResult.etag } : {}),
    ...reposResult.etags,
  };

  const now = new Date();
  const snapshotPayload = {
    githubUsername: normalized,
    profile: profileResult.profile,
    repos: reposResult.repos,
    languages: reposResult.languages,
    etags,
    fetchedAt: now,
    expiresAt: new Date(now.getTime() + SNAPSHOT_RETENTION_MS),
  };

  const snapshot = persist
    ? await Snapshot.create(snapshotPayload)
    : new Snapshot(snapshotPayload);

  return {
    snapshot,
    githubCalls,
    cacheHits,
    cacheHit: githubCalls === 0 && cacheHits > 0,
  };
}

/**
 * Fetch a repository README, decode Base64, strip HTML & markdown badges/images,
 * collapse excess whitespace, and trim to 6,000 characters.
 */
export async function getCleanReadme(owner, repo) {
  const octokit = getOctokit();

  try {
    const response = await octokit.rest.repos.getReadme({ owner, repo });
    await recordRateLimit(response.headers);

    const rawContent = response?.data?.content;
    if (!rawContent) {
      return '';
    }

    const decoded = Buffer.from(rawContent, 'base64').toString('utf8');

    const cleaned = decoded
      // Strip HTML comments and HTML tags
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<[^>]*>/g, ' ')
      // Strip linked markdown badges/images: [![alt](img)](url)
      .replace(/\[!\[[^\]]*\]\([^)]*\)\]\([^)]*\)/g, ' ')
      // Strip standalone markdown images: ![alt](img)
      .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
      // Strip reference-style markdown badges/images: [![alt][ref]][ref2] or ![alt][ref]
      .replace(/\[?!\[[^\]]*\]\[[^\]]*\]\]?(?:\[[^\]]*\])?/g, ' ')
      // Collapse excess whitespace while preserving clean paragraph breaks
      .replace(/\r\n/g, '\n')
      .replace(/[ \t]+/g, ' ')
      .replace(/\n[ \t]+/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
      .slice(0, MAX_README_LENGTH);

    return cleaned;
  } catch (err) {
    if (err?.status === 404 || isPermissionError(err)) {
      return '';
    }
    await handleGitHubError(err);
  }
}

export default {
  findSnapshotCache,
  fetchUserProfile,
  fetchUserRepos,
  aggregateLanguages,
  fetchGitHubSnapshot,
  getCleanReadme,
};

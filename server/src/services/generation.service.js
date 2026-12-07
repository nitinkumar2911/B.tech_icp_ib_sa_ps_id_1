import { EventEmitter } from 'events';
import Generation from '../models/Generation.js';
import Portfolio from '../models/Portfolio.js';
import Snapshot from '../models/Snapshot.js';
import {
  aggregateLanguages,
  fetchUserProfile,
  fetchUserRepos,
  findSnapshotCache,
  getCleanReadme,
} from './github.service.js';
import { scoreAndSelectRepos } from './score.service.js';
import { generatePortfolioCopy } from './ai.service.js';
import { AppError } from '../middlewares/error.middleware.js';

const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000;
const SNAPSHOT_RETENTION_MS = 30 * TWENTY_FOUR_HOURS_MS;
const TOP_README_COUNT = 12;
const JOB_RETENTION_MS = 15 * 60 * 1000;

export const generationEvents = new EventEmitter();
generationEvents.setMaxListeners(100);

/**
 * In-memory registry of active and recently finished generation jobs for SSE streaming.
 * @type {Map<string, { emitter: EventEmitter, status: string, steps: Array<object>, result: any, error: any }>}
 */
const jobRegistry = new Map();

/**
 * Normalize a GitHub username into a valid Portfolio slug (/^[a-z0-9-]{3,30}$/).
 * @param {string} username
 * @returns {string}
 */
function toBaseSlug(username) {
  let slug = username
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');

  if (slug.length < 3) {
    slug = `${slug}-dev`.slice(0, 30);
  }
  if (slug.length > 30) {
    slug = slug.slice(0, 30).replace(/-+$/g, '');
  }
  return slug;
}

async function resolveUniqueSlug(username) {
  const base = toBaseSlug(username);
  const existing = await Portfolio.exists({ slug: base });
  if (!existing) {
    return base;
  }

  for (let i = 0; i < 5; i += 1) {
    const suffix = `-${Math.floor(100 + Math.random() * 900)}`;
    const candidate = `${base.slice(0, 30 - suffix.length)}${suffix}`;
    const taken = await Portfolio.exists({ slug: candidate });
    if (!taken) {
      return candidate;
    }
  }
  return undefined;
}

function extractTextValue(field, fallback = '') {
  if (typeof field === 'string') return field;
  if (field && typeof field.value === 'string') return field.value;
  return fallback;
}

/**
 * Execute a single pipeline step with timing, event emission, and DB step recording.
 */
async function runStep(stepName, fn, { jobEntry, generationDoc } = {}) {
  const start = Date.now();
  const runningPayload = {
    step: stepName,
    status: 'RUNNING',
    ms: 0,
    error: null,
  };

  if (jobEntry) {
    jobEntry.emitter.emit('step', runningPayload);
    generationEvents.emit('step', {
      jobId: generationDoc?._id?.toString(),
      ...runningPayload,
    });
  }

  try {
    const result = await fn();
    const completedPayload = {
      step: stepName,
      status: 'COMPLETED',
      ms: Date.now() - start,
      error: null,
    };

    if (jobEntry) {
      jobEntry.steps.push(completedPayload);
      jobEntry.emitter.emit('step', completedPayload);
      generationEvents.emit('step', {
        jobId: generationDoc?._id?.toString(),
        ...completedPayload,
      });
    }

    if (generationDoc) {
      generationDoc.steps.push(completedPayload);
      await generationDoc.save();
    }

    return result;
  } catch (err) {
    const failedPayload = {
      step: stepName,
      status: 'FAILED',
      ms: Date.now() - start,
      error: err?.message || 'Step failed',
    };

    if (jobEntry) {
      jobEntry.steps.push(failedPayload);
      jobEntry.emitter.emit('step', failedPayload);
      generationEvents.emit('step', {
        jobId: generationDoc?._id?.toString(),
        ...failedPayload,
      });
    }

    if (generationDoc) {
      generationDoc.steps.push(failedPayload);
      await generationDoc.save();
    }

    throw err;
  }
}

/**
 * Core generation pipeline shared between persisted generation jobs and preview mode.
 */
async function executePipeline({
  userId = null,
  username,
  forceRefresh = false,
  preview = false,
  jobEntry = null,
  generationDoc = null,
}) {
  if (!username || typeof username !== 'string' || !username.trim()) {
    throw new AppError('GitHub username is required', 400, 'INVALID_USERNAME');
  }

  const normalizedUsername = username.trim().toLowerCase();
  let githubCalls = 0;
  let cacheHits = 0;
  let usedStaleSnapshot = false;
  let readmeRateLimited = false;
  let rateLimitResetAt = null;

  let validCache = null;
  let previousSnapshot = null;

  if (!forceRefresh) {
    validCache = await findSnapshotCache(normalizedUsername, {
      onlyValid: true,
    });
  }
  if (!validCache) {
    previousSnapshot = await findSnapshotCache(normalizedUsername, {
      onlyValid: false,
    });
  }
  usedStaleSnapshot = Boolean(validCache?.rateLimitFallback);

  // Step 1: FETCH_PROFILE
  const profileResult = await runStep(
    'FETCH_PROFILE',
    async () => {
      if (validCache) {
        cacheHits += 1;
        return {
          profile: validCache.profile,
          etag: validCache.etags?.profile || '',
          githubCalls: 0,
          cacheHits: 1,
        };
      }
      try {
        const res = await fetchUserProfile(normalizedUsername, {
          cachedSnapshot: previousSnapshot,
        });
        githubCalls += res.githubCalls;
        cacheHits += res.cacheHits;
        return res;
      } catch (err) {
        if (
          err?.code !== 'RATE_LIMIT_EXCEEDED' ||
          !previousSnapshot?.profile ||
          !Array.isArray(previousSnapshot.repos)
        ) {
          throw err;
        }

        usedStaleSnapshot = true;
        rateLimitResetAt = err.details?.resetAt || null;
        return {
          profile: previousSnapshot.profile,
          etag: previousSnapshot.etags?.profile || '',
          githubCalls: 0,
          cacheHits: 1,
        };
      }
    },
    { jobEntry, generationDoc }
  );

  // Step 2: FETCH_REPOS
  const reposResult = await runStep(
    'FETCH_REPOS',
    async () => {
      if (validCache) {
        return {
          repos: validCache.repos || [],
          etags: validCache.etags || {},
          languages:
            validCache.languages || aggregateLanguages(validCache.repos || []),
          githubCalls: 0,
          cacheHits: 0,
        };
      }
      if (usedStaleSnapshot && previousSnapshot) {
        return {
          repos: previousSnapshot.repos || [],
          etags: previousSnapshot.etags || {},
          languages:
            previousSnapshot.languages ||
            aggregateLanguages(previousSnapshot.repos || []),
          githubCalls: 0,
          cacheHits: 1,
        };
      }
      try {
        const res = await fetchUserRepos(normalizedUsername, {
          cachedSnapshot: previousSnapshot,
        });
        githubCalls += res.githubCalls;
        cacheHits += res.cacheHits;
        return res;
      } catch (err) {
        if (
          err?.code !== 'RATE_LIMIT_EXCEEDED' ||
          !previousSnapshot?.profile ||
          !Array.isArray(previousSnapshot.repos)
        ) {
          throw err;
        }

        usedStaleSnapshot = true;
        rateLimitResetAt = err.details?.resetAt || null;
        return {
          repos: previousSnapshot.repos,
          etags: previousSnapshot.etags || {},
          languages:
            previousSnapshot.languages ||
            aggregateLanguages(previousSnapshot.repos),
          githubCalls: 0,
          cacheHits: 1,
        };
      }
    },
    { jobEntry, generationDoc }
  );

  const allRepos = reposResult.repos || [];

  // Step 3: SCORE_REPOS
  const scoredRepos = await runStep(
    'SCORE_REPOS',
    async () => {
      const scored = await scoreAndSelectRepos(allRepos, profileResult.profile);
      if (Array.isArray(scored)) return scored;
      return scored?.selectedRepos || scored?.repos || [];
    },
    { jobEntry, generationDoc }
  );

  const topRepos = scoredRepos.slice(0, TOP_README_COUNT);

  // Step 4: FETCH_READMES
  const reposWithReadmes = await runStep(
    'FETCH_READMES',
    async () => {
      // Do not launch a burst of README requests or continue after quota exhaustion.
      const enriched = [];
      for (const repo of topRepos) {
        const enrich = async () => {
          const repoObj =
            typeof repo.toObject === 'function' ? repo.toObject() : { ...repo };

          const cachedRepo = previousSnapshot?.repos?.find(r => Number(r.id) === Number(repoObj.id));
          if (repoObj.readmeExcerpt) return repoObj;
          if (cachedRepo?.readmeExcerpt && (usedStaleSnapshot ||
            (cachedRepo.pushedAt && repoObj.pushedAt &&
             new Date(cachedRepo.pushedAt).getTime() === new Date(repoObj.pushedAt).getTime()))) {
            return { ...repoObj, readmeExcerpt: cachedRepo.readmeExcerpt };
          }
          if (usedStaleSnapshot || readmeRateLimited) return repoObj;

          try {
            const readmeExcerpt = await getCleanReadme(
              normalizedUsername,
              repoObj.name
            );
            if (readmeExcerpt) {
              githubCalls += 1;
            }
            return { ...repoObj, readmeExcerpt };
          } catch (err) {
            if (err?.code !== 'RATE_LIMIT_EXCEEDED') {
              throw err;
            }
            readmeRateLimited = true;
            rateLimitResetAt = err.details?.resetAt || rateLimitResetAt;
            cacheHits += 1;
            return {
              ...repoObj,
              readmeExcerpt: repoObj.readmeExcerpt || '',
            };
          }
        };
        enriched.push(await enrich());
      }
      return enriched;
    },
    { jobEntry, generationDoc }
  );

  if (preview) {
    const now = new Date();
    const readmeByRepoId = new Map(
      reposWithReadmes.map((repo) => [Number(repo.id), repo.readmeExcerpt || ''])
    );
    const snapshotRepos = allRepos.map((repo) => {
      const plain =
        typeof repo.toObject === 'function' ? repo.toObject() : { ...repo };
      return {
        ...plain,
        readmeExcerpt:
          readmeByRepoId.get(Number(plain.id)) ?? plain.readmeExcerpt ?? '',
      };
    });
    const etags = {
      ...(profileResult.etag ? { profile: profileResult.etag } : {}),
      ...(reposResult.etags || {}),
    };
    const snapshot = validCache || previousSnapshot;

    if (snapshot) {
      snapshot.profile = profileResult.profile;
      snapshot.repos = snapshotRepos;
      snapshot.languages = reposResult.languages;
      snapshot.etags = etags;
      snapshot.rateLimitFallback = usedStaleSnapshot;
      if (!validCache && !usedStaleSnapshot) {
        snapshot.fetchedAt = now;
      }
      if (!validCache) {
        snapshot.expiresAt = new Date(now.getTime() + SNAPSHOT_RETENTION_MS);
      }
      await snapshot.save();
    } else {
      await Snapshot.create({
        githubUsername: normalizedUsername,
        profile: profileResult.profile,
        repos: snapshotRepos,
        languages: reposResult.languages,
        etags,
        fetchedAt: now,
        expiresAt: new Date(now.getTime() + SNAPSHOT_RETENTION_MS),
      });
    }
  }

  // Step 5: GENERATE_COPY
  const generatedCopy = await runStep(
    'GENERATE_COPY',
    async () =>
      generatePortfolioCopy({
        profile: profileResult.profile,
        repos: reposWithReadmes,
        languages: reposResult.languages,
      }),
    { jobEntry, generationDoc }
  );

  const headlineText = extractTextValue(
    generatedCopy?.headline,
    profileResult.profile?.name || normalizedUsername
  );
  const bioText = extractTextValue(
    generatedCopy?.bio,
    profileResult.profile?.bio || ''
  );

  const copyProjectByRepoId = new Map(
    (generatedCopy?.projects || []).map((p) => [Number(p.repoId ?? p.id), p])
  );

  const mappedProjects = reposWithReadmes.map((repo, idx) => {
    const aiProject = copyProjectByRepoId.get(Number(repo.id)) || {};
    return {
      repoId: repo.id,
      title: aiProject.title || repo.name,
      description: {
        value: extractTextValue(
          aiProject.description,
          repo.description || ''
        ),
        isEdited: false,
      },
      tags: Array.isArray(aiProject.tags)
        ? aiProject.tags
        : repo.topics?.length
        ? repo.topics
        : repo.language
        ? [repo.language]
        : [],
      liveUrl: aiProject.liveUrl || repo.homepage || '',
      repoUrl:
        aiProject.repoUrl ||
        `https://github.com/${normalizedUsername}/${repo.name}`,
      visible: true,
      order: aiProject.order ?? idx,
      score: repo.score ?? aiProject.score ?? 0,
      isMissing: false,
    };
  });

  const sections = Array.isArray(generatedCopy?.sections)
    ? generatedCopy.sections
    : [];

  if (preview) {
    return {
      username: normalizedUsername,
      profile: profileResult.profile,
      languages: reposResult.languages,
      headline: { value: headlineText, isEdited: false },
      bio: { value: bioText, isEdited: false },
      projects: mappedProjects,
      sections,
      githubCalls,
      cacheHits,
      ...(usedStaleSnapshot || readmeRateLimited
        ? {
            warnings: [
              'GitHub rate limit reached; cached data was used where available, and some README details may be missing.',
            ],
          }
        : {}),
    };
  }

  // Step 6: PERSIST_PORTFOLIO (save Snapshot & upsert Portfolio)
  const persisted = await runStep(
    'PERSIST_PORTFOLIO',
    async () => {
      const readmeMap = new Map(
        reposWithReadmes.map((r) => [Number(r.id), r.readmeExcerpt || ''])
      );
      const snapshotRepos = allRepos.map((repo) => {
        const plain =
          typeof repo.toObject === 'function' ? repo.toObject() : { ...repo };
        return {
          ...plain,
          readmeExcerpt: readmeMap.get(Number(plain.id)) ?? plain.readmeExcerpt ?? '',
        };
      });

      const now = new Date();
      let snapshot;
      if (validCache) {
        validCache.repos = snapshotRepos;
        await validCache.save();
        snapshot = validCache;
      } else {
        const etags = {
          ...(profileResult.etag ? { profile: profileResult.etag } : {}),
          ...reposResult.etags,
        };
        snapshot = await Snapshot.create({
          githubUsername: normalizedUsername,
          profile: profileResult.profile,
          repos: snapshotRepos,
          languages: reposResult.languages,
          etags,
          rateLimitFallback: usedStaleSnapshot,
          fetchedAt: usedStaleSnapshot && previousSnapshot?.fetchedAt ? previousSnapshot.fetchedAt : now,
          expiresAt: new Date(now.getTime() + SNAPSHOT_RETENTION_MS),
        });
      }

      let portfolio = await Portfolio.findOne({ ownerId: userId });

      if (!portfolio) {
        const slug = await resolveUniqueSlug(normalizedUsername);
        portfolio = await Portfolio.create({
          ownerId: userId,
          ...(slug ? { slug } : {}),
          status: 'READY',
          headline: { value: headlineText, isEdited: false },
          bio: { value: bioText, isEdited: false },
          projects: mappedProjects,
          sections,
          snapshotId: snapshot._id,
          lastSyncedAt: now,
        });
      } else {
        if (!portfolio.headline?.isEdited) {
          portfolio.headline = { value: headlineText, isEdited: false };
        }
        if (!portfolio.bio?.isEdited) {
          portfolio.bio = { value: bioText, isEdited: false };
        }

        const existingByRepoId = new Map(
          (portfolio.projects || []).map((p) => [Number(p.repoId), p])
        );

        portfolio.projects = mappedProjects.map((nextProj) => {
          const prevProj = existingByRepoId.get(Number(nextProj.repoId));
          if (prevProj?.description?.isEdited) {
            return {
              ...nextProj,
              description: prevProj.description,
              visible: prevProj.visible,
              order: prevProj.order ?? nextProj.order,
            };
          }
          return nextProj;
        });

        portfolio.sections = sections;
        portfolio.status =
          portfolio.status === 'PUBLISHED' ? 'PUBLISHED' : 'READY';
        portfolio.snapshotId = snapshot._id;
        portfolio.lastSyncedAt = now;
        await portfolio.save();
      }

      return { snapshot, portfolio };
    },
    { jobEntry, generationDoc }
  );

  if (generationDoc) {
    generationDoc.githubCalls = githubCalls;
    generationDoc.cacheHits = cacheHits;
  }

  return {
    portfolio: persisted.portfolio,
    snapshot: persisted.snapshot,
    githubCalls,
    cacheHits,
  };
}

/**
 * Start an asynchronous portfolio generation job and emit progress for SSE streaming.
 */
export async function startGenerationJob({
  userId,
  username,
  forceRefresh = false,
}) {
  if (!userId) {
    throw new AppError('Authentication required', 401, 'UNAUTHORIZED');
  }
  if (!username || typeof username !== 'string' || !username.trim()) {
    throw new AppError('GitHub username is required', 400, 'INVALID_USERNAME');
  }

  const normalizedUsername = username.trim().toLowerCase();

  const generationDoc = await Generation.create({
    userId,
    username: normalizedUsername,
    status: 'PENDING',
    steps: [],
    startedAt: new Date(),
  });

  const jobId = generationDoc._id.toString();
  const jobEntry = {
    emitter: new EventEmitter(),
    status: 'PENDING',
    steps: [],
    result: null,
    error: null,
  };
  jobEntry.emitter.setMaxListeners(50);
  jobRegistry.set(jobId, jobEntry);

  // Mark existing portfolio as GENERATING if one already exists
  await Portfolio.updateOne(
    { ownerId: userId, status: { $ne: 'PUBLISHED' } },
    { $set: { status: 'GENERATING' } }
  );

  // Run pipeline asynchronously in background
  setImmediate(async () => {
    try {
      jobEntry.status = 'RUNNING';
      generationDoc.status = 'RUNNING';
      await generationDoc.save();

      const result = await executePipeline({
        userId,
        username: normalizedUsername,
        forceRefresh,
        preview: false,
        jobEntry,
        generationDoc,
      });

      generationDoc.status = 'COMPLETED';
      generationDoc.finishedAt = new Date();
      await generationDoc.save();

      jobEntry.status = 'COMPLETED';
      jobEntry.result = {
        portfolioId: result.portfolio._id,
        slug: result.portfolio.slug || null,
        githubCalls: result.githubCalls,
        cacheHits: result.cacheHits,
      };
      jobEntry.emitter.emit('completed', jobEntry.result);
    } catch (err) {
      generationDoc.status = 'FAILED';
      generationDoc.finishedAt = new Date();
      await generationDoc.save().catch(() => {});

      await Portfolio.updateOne(
        { ownerId: userId, status: 'GENERATING' },
        { $set: { status: 'FAILED' } }
      ).catch(() => {});

      const errorPayload = {
        code: err?.code || 'GENERATION_FAILED',
        message: err?.message || 'Portfolio generation failed',
        ...(err?.details?.resetAt ? { resetAt: err.details.resetAt } : {}),
      };

      jobEntry.status = 'FAILED';
      jobEntry.error = errorPayload;
      jobEntry.emitter.emit('failed', errorPayload);
    } finally {
      const cleanupTimer = setTimeout(() => {
        jobRegistry.delete(jobId);
      }, JOB_RETENTION_MS);
      if (typeof cleanupTimer.unref === 'function') {
        cleanupTimer.unref();
      }
    }
  });

  return { jobId, generation: generationDoc };
}

/**
 * Retrieve active/in-memory job state or fallback to persisted Generation document.
 * @param {string} jobId
 */
export async function getGenerationJob(jobId) {
  const inMemory = jobRegistry.get(jobId);
  if (inMemory) {
    return { inMemory, generation: null };
  }

  const generation = await Generation.findById(jobId);
  if (!generation) {
    return null;
  }

  return { inMemory: null, generation };
}

/**
 * Run generation pipeline in preview mode without persisting Portfolio or Generation records.
 * @param {string} username
 */
export async function runPreviewGeneration(username) {
  return executePipeline({
    username,
    forceRefresh: false,
    preview: true,
  });
}

export default {
  generationEvents,
  startGenerationJob,
  getGenerationJob,
  runPreviewGeneration,
};

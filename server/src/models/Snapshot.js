import mongoose from 'mongoose';

const SNAPSHOT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

const snapshotRepoSchema = new mongoose.Schema(
  {
    id: Number,
    name: String,
    description: String,
    homepage: String,
    stars: Number,
    forks: Number,
    language: String,
    topics: {
      type: [String],
      default: [],
    },
    isFork: Boolean,
    archived: Boolean,
    pushedAt: Date,
    readmeExcerpt: String,
    etag: String,
  },
  { _id: false }
);

const snapshotSchema = new mongoose.Schema({
  githubUsername: {
    type: String,
    required: true,
    index: true,
    lowercase: true,
    trim: true,
  },
  profile: {
    name: String,
    bio: String,
    avatarUrl: String,
    location: String,
    blog: String,
    followers: Number,
    publicRepos: Number,
  },
  repos: {
    type: [snapshotRepoSchema],
    default: [],
  },
  languages: {
    type: Object,
    default: () => ({}),
  },
  etags: {
    type: Object,
    default: () => ({}),
  },
  rateLimitFallback: {
    type: Boolean,
    default: false,
  },
  fetchedAt: {
    type: Date,
    default: Date.now,
  },
  expiresAt: {
    type: Date,
    default: () => new Date(Date.now() + SNAPSHOT_RETENTION_MS),
  },
});

snapshotSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const Snapshot = mongoose.model('Snapshot', snapshotSchema);
export default Snapshot;

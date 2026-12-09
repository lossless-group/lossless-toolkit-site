/**
 * corpus.ts — where the raw markdown comes from. The only module that reads it.
 *
 * Two layers:
 *
 *   1. BASELINE: the vendored copy under `src/content/`, bundled at build time
 *      through `import.meta.glob`. A cold instance renders from this at once,
 *      with no network.
 *   2. OVERLAY: `lossless-group/lossless-content` at the head the push ledger
 *      (github.ts) holds. Nothing is asked of GitHub until a push that touches
 *      the two content folders moves the ledger. Then the two folders are
 *      listed at the new commit, and only files whose git blob sha differs
 *      are fetched. Trees and blobs are addressed by sha, so the whole fleet
 *      fetches each once. Deleted and moved files fall out because the remote
 *      tree is the list of record.
 *
 * So a push to the vault reaches the site without a rebuild: the push goes
 * through lossless-hook-relay to `/api/content-hook`, which records the new
 * head and purges the CDN, and the next render on any instance syncs. Re-vendoring
 * (`scripts/sync-content.sh`) only shrinks the overlay a cold instance has to
 * fetch; it is never required for freshness.
 *
 * Never throws into a page. If GitHub is unreachable the last good snapshot
 * keeps serving, and a cold instance falls back to the baseline.
 *
 * Keys keep the glob shape (`../content/tooling/<path>.md`) whichever layer a
 * file came from, so `content-api.ts` and `client-tags.ts` parse both alike.
 */
import { createHash } from 'node:crypto';
import { gh, headOf, ledgerStamp, remember } from './github';

const BASELINE: Record<string, string> = {
  ...(import.meta.glob('../content/tooling/**/*.md', { query: '?raw', import: 'default', eager: true }) as Record<string, string>),
  ...(import.meta.glob('../content/vertical-toolkits/**/*.md', { query: '?raw', import: 'default', eager: true }) as Record<string, string>),
};

/** Vault folders the site publishes. Each is a top-level folder of the repo. */
const AREAS = ['tooling', 'vertical-toolkits'] as const;
export type CorpusArea = (typeof AREAS)[number];

/**
 * Site-owned fixtures with no vault counterpart. They pin behaviour the corpus
 * cannot be relied on to exhibit, so the overlay keeps them even though the
 * remote tree never lists them.
 */
const FIXTURES = new Set(
  ['Empty Tool Test.md', 'Precedence Test.md', 'Publish False Test.md'].map((f) => `../content/tooling/${f}`),
);

export const SOURCE = {
  repo: 'lossless-group/lossless-content',
  // The relay wakes subscribers on pushes to master, the tier the content repo
  // promotes to once development is in parity.
  ref: 'master',
};

const env = (k: string): string | undefined => (import.meta.env as any)[k] ?? process.env[k];
// CONTENT_SOURCE=baseline pins the vendored copy: offline dev, and the tests.
const pinned = () => env('CONTENT_SOURCE') === 'baseline';

/* ------------------------------------------------------------------ state -- */

let files: Record<string, string> = BASELINE;
let syncedSha = 'baseline';
/** Bumped whenever `files` changes, so derived memos know to rebuild. */
let version = 0;

export const corpusVersion = () => version;
export const corpusSha = () => syncedSha;

/** Every file of one area, keyed `../content/<area>/<path>`. */
export function corpusFiles(area: CorpusArea): Record<string, string> {
  const prefix = `../content/${area}/`;
  return Object.fromEntries(Object.entries(files).filter(([k]) => k.startsWith(prefix)));
}

/* ----------------------------------------------------------------- GitHub -- */

interface RemoteFile {
  key: string;
  sha: string;
}

/** Markdown blobs under one area's subtree. Fetched once for the fleet. */
function areaTree(area: CorpusArea, treeSha: string): Promise<RemoteFile[]> {
  return remember(`area:${treeSha}`, async () => {
    const res = await gh(`/repos/${SOURCE.repo}/git/trees/${treeSha}?recursive=1`);
    if (!res.ok) throw new Error(`GitHub ${res.status} listing ${area}`);
    const body = res.json();
    if (body.truncated) throw new Error(`GitHub truncated the ${area} tree`);
    return (body.tree as { type: string; path: string; sha: string }[])
      .filter((e) => e.type === 'blob' && /\.md$/i.test(e.path))
      .map((e) => ({ key: `../content/${area}/${e.path}`, sha: e.sha }));
  });
}

/** The two areas' subtree shas at a commit. Fetched once for the fleet. */
function areaShas(sha: string): Promise<Record<string, string>> {
  return remember(`areas:${sha}`, async () => {
    const root = await gh(`/repos/${SOURCE.repo}/git/trees/${sha}`);
    if (!root.ok) throw new Error(`GitHub ${root.status} reading the root tree`);
    const top = root.json().tree as { path: string; type: string; sha: string }[];
    return Object.fromEntries(
      AREAS.map((area) => {
        const t = top.find((e) => e.type === 'tree' && e.path === area);
        if (!t) throw new Error(`no ${area}/ at ${sha.slice(0, 7)}`);
        return [area, t.sha];
      }),
    );
  });
}

const blobs = new Map<string, Promise<string>>();
function blobText(sha: string): Promise<string> {
  if (!blobs.has(sha)) {
    blobs.set(
      sha,
      remember(`blob:${sha}`, async () => {
        const res = await gh(`/repos/${SOURCE.repo}/git/blobs/${sha}`, { raw: true });
        if (!res.ok) throw new Error(`GitHub ${res.status} reading blob ${sha}`);
        return res.text;
      }).catch((e) => {
        blobs.delete(sha);
        throw e;
      }),
    );
  }
  return blobs.get(sha)!;
}

/** Git's blob id for a string: sha1 of `blob <bytes>\0<content>`. */
function gitBlobSha(text: string): string {
  const buf = Buffer.from(text, 'utf8');
  return createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');
}

let baselineShas: Map<string, string> | null = null;
function baselineSha(key: string): string | undefined {
  if (!baselineShas) baselineShas = new Map(Object.entries(BASELINE).map(([k, v]) => [k, gitBlobSha(v)]));
  return baselineShas.get(key);
}

/* ------------------------------------------------------------------- sync -- */

let inflight: Promise<void> | null = null;
/** The ledger stamp this instance last synced to. */
let seen = -1;

/**
 * Bring the corpus up to the ledger's head. When no push has landed since this
 * instance last synced, this is one cache read and no GitHub call. Concurrent
 * callers share one sync. Never throws.
 */
export function syncCorpus(): Promise<void> {
  if (pinned()) return Promise.resolve();
  inflight ??= doSync()
    .catch((e) => console.warn(`[corpus] serving ${syncedSha}: ${(e as Error).message}`))
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

async function doSync() {
  const stamp = await ledgerStamp();
  if (stamp === seen) return;
  const sha = await headOf('content', SOURCE.repo, SOURCE.ref);
  if (sha === syncedSha) {
    seen = stamp;
    return;
  }

  const trees = await areaShas(sha);
  const remote = (await Promise.all(AREAS.map((area) => areaTree(area, trees[area])))).flat();

  // Reuse what we already hold (baseline or the previous snapshot) whenever the
  // blob sha matches; fetch the rest. One failed fetch abandons this sync and
  // keeps the previous snapshot whole, rather than serving a half-updated one.
  const previous = files;
  const next: Record<string, string> = {};
  const shas = new Map<string, string>();
  let fetched = 0;
  await Promise.all(
    remote.map(async ({ key, sha: blob }) => {
      if (key in previous && (previousShas.get(key) ?? baselineSha(key)) === blob) {
        next[key] = previous[key];
      } else {
        next[key] = await blobText(blob);
        fetched++;
      }
      shas.set(key, blob);
    }),
  );
  for (const k of FIXTURES) if (k in BASELINE) next[k] = BASELINE[k];

  previousShas = shas;
  files = next;
  syncedSha = sha;
  seen = stamp;
  version++;
  console.log(`[corpus] ${sha.slice(0, 7)}: ${remote.length} files, ${fetched} fetched`);
}

// Blob shas of the snapshot now serving, so the next sync can reuse unchanged
// files without hashing them again.
let previousShas = new Map<string, string>();

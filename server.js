'use strict';

/*
 * PR Map server: one static file server plus a single read-only GitHub proxy.
 *
 *   GET /api/meta      — configuration the UI needs before a scan
 *   GET /api/analyze   — one analysis (JSON, or NDJSON progress with &stream=1)
 *   GET /api/rate-limit — last seen rate-limit numbers
 *
 * No dependencies: `node server.js` is enough.
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { createClient, GithubError, normalizeRepo, normalizeFilePath } = require('./lib/github.js');
const { parseAddedLines, countHunks } = require('./lib/overlap.js');
const { detectBackports } = require('./lib/backports.js');

// ---------------------------------------------------------------- config

loadDotEnv(path.join(__dirname, '.env'));

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const DEFAULT_REPO = process.env.DEFAULT_REPO || 'mixxxdj/mixxx';
const GITHUB_TOKEN = process.env.GITHUB_TOKEN || '';
const GITHUB_API_BASE = process.env.GITHUB_API_BASE || 'https://api.github.com';
const CACHE_TTL_MINUTES =
  Number(process.env.CACHE_TTL_MINUTES) > 0 ? Number(process.env.CACHE_TTL_MINUTES) : 20;
// REPOS is an optional list for the repository picker: "owner/one, owner/two".
const REPO_LIST = parseRepoList(process.env.REPOS, DEFAULT_REPO);

const MAX_OPEN_PRS = 1000;       // hard cap from the v1 scope
const MAX_RELATED_PRS = 60;      // what the page renders at once
const FILE_FETCH_CONCURRENCY = 8;
const PATCH_SEND_LIMIT = 4000;   // characters of patch sent to the browser

const client = createClient({
  token: GITHUB_TOKEN,
  baseUrl: GITHUB_API_BASE,
  ttlMs: CACHE_TTL_MINUTES * 60 * 1000
});

const PUBLIC_DIR = path.join(__dirname, 'public');
const SHARED_FILES = new Map([
  ['/shared/overlap.js', path.join(__dirname, 'lib', 'overlap.js')],
  ['/shared/ignore.js', path.join(__dirname, 'lib', 'ignore.js')]
]);
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8'
};

/** Minimal .env reader so the app needs no dependency to start. */
function loadDotEnv(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return;
  }
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const equals = trimmed.indexOf('=');
    if (equals < 0) continue;
    const key = trimmed.slice(0, equals).trim();
    let value = trimmed.slice(equals + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (key && process.env[key] === undefined) process.env[key] = value;
  }
}

// ---------------------------------------------------------------- helpers

function sendJson(res, status, payload) {
  if (res.headersSent) {
    res.end();
    return;
  }
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function errorStatus(err) {
  if (!(err instanceof GithubError)) return 500;
  switch (err.kind) {
    case 'input':
      return 400;
    case 'not-found':
      return 404;
    case 'rate-limit':
      return 429;
    case 'auth':
      return 401;
    case 'network':
      return 502;
    default:
      return 502;
  }
}

function errorPayload(err) {
  const rateLimit = err.rateLimit || client.peekRateLimit();
  let hint = '';
  if (err.kind === 'rate-limit') {
    hint = GITHUB_TOKEN
      ? 'The token quota is used up. Wait for the reset time or use another token.'
      : 'Anonymous GitHub access allows 60 requests per hour. Create a token and save it as GITHUB_TOKEN in .env, then restart the server.';
  } else if (err.kind === 'not-found') {
    hint = 'Check the repository name and the pull request number.';
  } else if (err.kind === 'auth') {
    hint = 'Set a valid GITHUB_TOKEN in .env and restart the server.';
  } else if (err.kind === 'network') {
    hint = 'Check the network connection and the GitHub API address.';
  }
  return {
    kind: err.kind || 'error',
    message: err.message || 'Unexpected error.',
    hint,
    rateLimit
  };
}

/** Read a comma or space separated list of owner/name entries. */
function parseRepoList(raw, fallback) {
  const list = [];
  for (const entry of String(raw || '').split(/[\s,]+/)) {
    const repo = normalizeRepo(entry);
    if (repo && !list.includes(repo)) list.push(repo);
  }
  const first = normalizeRepo(fallback);
  if (first && !list.includes(first)) list.unshift(first);
  return list;
}

function parsePrNumber(input) {
  const raw = String(input || '').trim().replace(/^#/, '');
  if (!/^\d{1,7}$/.test(raw)) return null;
  const number = Number.parseInt(raw, 10);
  return number > 0 ? number : null;
}

/** Rank a branch line: higher is newer. */
function branchRank(name) {
  if (/^(main|master|trunk)$/i.test(name)) return 1000000;
  const version = /^v?(\d+)\.(\d+)/.exec(name);
  if (version) return Number.parseInt(version[1], 10) * 1000 + Number.parseInt(version[2], 10);
  return 0;
}

/** Sort branches: newest line first (main, then highest version, then name). */
function compareBranches(a, b) {
  const left = branchRank(a);
  const right = branchRank(b);
  if (left !== right) return right - left;
  return String(a).localeCompare(String(b));
}

function toPrData(pr, keepFiles, isStart) {
  const allFiles = pr.files || [];
  // Size of the whole diff, not only the files that this analysis keeps.
  const hunks = allFiles.reduce((sum, file) => sum + countHunks(file.patch), 0);
  const additions = Number.isFinite(pr.additions)
    ? pr.additions
    : allFiles.reduce((sum, file) => sum + (file.additions || 0), 0);
  const deletions = Number.isFinite(pr.deletions)
    ? pr.deletions
    : allFiles.reduce((sum, file) => sum + (file.deletions || 0), 0);
  const files = allFiles
    .filter((file) => (keepFiles ? keepFiles.has(file.filename) : true))
    .map((file) => {
      const patch = typeof file.patch === 'string' ? file.patch : null;
      return {
        filename: file.filename,
        patch: patch && patch.length > PATCH_SEND_LIMIT ? `${patch.slice(0, PATCH_SEND_LIMIT)}\n… (truncated)` : patch,
        additions: Number(file.additions) || 0,
        deletions: Number(file.deletions) || 0,
        addedLines: parseAddedLines(patch),
        hasPatch: Boolean(patch)
      };
    });
  return {
    number: pr.number,
    title: pr.title,
    author: pr.author,
    baseRef: pr.baseRef,
    isDraft: pr.isDraft,
    state: pr.state || 'open',
    url: pr.url,
    isStart: Boolean(isStart),
    labels: pr.labels || [],
    createdAt: pr.createdAt || null,
    updatedAt: pr.updatedAt || null,
    comments: Number.isFinite(pr.comments) ? pr.comments : null,
    reviewComments: Number.isFinite(pr.reviewComments) ? pr.reviewComments : null,
    hunks,
    additions,
    deletions,
    changedFiles: Number.isFinite(pr.changedFiles) ? pr.changedFiles : allFiles.length,
    files
  };
}

// ---------------------------------------------------------------- analysis

/**
 * Run one analysis.
 * @param {{repo:string, mode:string, query:string}} params
 * @param {(progress:object)=>void} onProgress
 */
async function analyze(params, onProgress) {
  const progress = (payload) => {
    if (typeof onProgress === 'function') onProgress(payload);
  };

  const repo = normalizeRepo(params.repo);
  if (!repo) {
    throw new GithubError('Enter a repository as owner/name, for example mixxxdj/mixxx.', 'input');
  }

  const mode = params.mode === 'file' ? 'file' : 'pr';
  const warnings = [];
  let startNumber = null;
  let startPath = null;

  if (mode === 'pr') {
    startNumber = parsePrNumber(params.query);
    if (!startNumber) {
      throw new GithubError('Enter a pull request number, for example 14210.', 'input');
    }
  } else {
    startPath = normalizeFilePath(params.query);
    if (!startPath) {
      throw new GithubError('Enter a repository file path, for example src/engine/bpm/bpmtap.cpp.', 'input');
    }
  }

  progress({ phase: 'listing', message: 'Reading the open pull requests…' });
  const listing = await client.listOpenPulls(repo, MAX_OPEN_PRS);
  if (listing.truncated) {
    warnings.push(
      `This repository has more than ${MAX_OPEN_PRS} open pull requests. Only the ${MAX_OPEN_PRS} most recently updated were scanned.`
    );
  }
  if (listing.pulls.length === 0) {
    warnings.push('This repository has no open pull requests.');
  }

  // The starting PR may be closed or merged; it is still the entry point.
  let startPr = null;
  if (mode === 'pr') {
    progress({ phase: 'start', message: `Reading pull request #${startNumber}…` });
    const inList = listing.pulls.find((item) => item.number === startNumber);
    try {
      startPr = inList || (await client.pull(repo, startNumber));
      startPr.files = await client.pullFiles(repo, startNumber);
    } catch (err) {
      if (err instanceof GithubError && err.kind === 'not-found') {
        throw new GithubError(`Pull request #${startNumber} was not found in ${repo}.`, 'not-found');
      }
      throw err;
    }
    if (startPr.files.length === 0) {
      warnings.push(`Pull request #${startNumber} reports no changed files.`);
    }
    if (startPr.state !== 'open') {
      warnings.push(`Pull request #${startNumber} is ${startPr.state}. It is shown as the starting point only.`);
    }
  }

  const targetFiles =
    mode === 'pr' ? new Set(startPr.files.map((file) => file.filename)) : null;

  const candidates = listing.pulls.filter((pr) => pr.number !== startNumber);
  const related = [];
  let scanned = 0;
  let failed = 0;
  let aborted = false;
  let abortError = null;

  const queue = candidates.slice();
  const total = candidates.length;

  progress({ phase: 'scan', message: 'Reading changed files of open pull requests…', done: 0, total });

  async function worker() {
    while (queue.length > 0) {
      if (aborted) return;
      const pr = queue.shift();
      try {
        const files = await client.pullFiles(repo, pr.number);
        const keep =
          mode === 'pr'
            ? files.filter((file) => targetFiles.has(file.filename))
            : files.filter((file) => file.filename === startPath);
        if (keep.length > 0) related.push({ ...pr, files: keep });
      } catch (err) {
        failed += 1;
        if (err instanceof GithubError && (err.kind === 'rate-limit' || err.kind === 'auth')) {
          aborted = true;
          abortError = err;
        }
        // One broken PR must not stop the whole scan.
      } finally {
        scanned += 1;
        progress({ phase: 'scan', done: scanned, total });
      }
    }
  }

  const workers = [];
  for (let i = 0; i < Math.min(FILE_FETCH_CONCURRENCY, Math.max(total, 1)); i += 1) {
    workers.push(worker());
  }
  await Promise.all(workers);

  // A rate limit in the middle of a scan is a partial result, not a dead end:
  // the UI shows what was found plus a banner that explains the quota.
  let notice = null;
  if (aborted && abortError) {
    notice = errorPayload(abortError);
    const remaining = total - scanned;
    warnings.push(
      `The scan stopped early. ${remaining} open pull request${remaining === 1 ? '' : 's'} could not be checked, so more files may be affected.`
    );
  }

  related.sort((a, b) => a.number - b.number);

  let shown = related;
  if (related.length > MAX_RELATED_PRS) {
    shown = related.slice(0, MAX_RELATED_PRS);
    warnings.push(
      `${related.length} open pull requests touch the same files. Showing the ${MAX_RELATED_PRS} with the lowest numbers.`
    );
  }

  const prData = [];
  if (mode === 'pr' && startPr) prData.push(toPrData(startPr, targetFiles, true));
  for (const pr of shown) prData.push(toPrData(pr, mode === 'pr' ? targetFiles : new Set([startPath]), false));

  // Backport detection uses the full data: body references, file fingerprints.
  const backportInput = [];
  if (mode === 'pr' && startPr) backportInput.push(startPr);
  for (const pr of shown) backportInput.push(pr);
  const backports = detectBackports(
    backportInput.map((pr) => ({
      number: pr.number,
      title: pr.title,
      body: pr.body,
      baseRef: pr.baseRef,
      files: pr.files
    }))
  );

  if (backports.length === 0 && backportInput.length > 1) {
    warnings.push('No backport pairs detected between the pull requests in this view.');
  }

  // The pull list carries no comment count, so ask only for the PRs in view.
  // A failure leaves the column empty; it must not stop the analysis.
  await Promise.all(
    prData.map(async (pr) => {
      try {
        const counts = await client.commentCounts(repo, pr.number);
        pr.comments = counts.comments;
        pr.reviewComments = counts.reviewComments;
      } catch (err) {
        pr.comments = null;
        pr.reviewComments = null;
      }
    })
  );

  progress({ phase: 'done', message: 'Analysis complete.' });

  const branches = [...new Set(prData.map((pr) => pr.baseRef))].sort(compareBranches);

  return {
    repo,
    mode,
    start:
      mode === 'pr'
        ? {
            number: startPr.number,
            title: startPr.title,
            author: startPr.author,
            baseRef: startPr.baseRef,
            isDraft: startPr.isDraft,
            state: startPr.state || 'open',
            url: startPr.url
          }
        : { path: startPath },
    branches,
    prs: prData,
    backports,
    stats: {
      openPulls: listing.pulls.length,
      candidates: total,
      scanned,
      failed,
      truncated: listing.truncated,
      matched: related.length,
      shown: prData.length
    },
    rateLimit: client.peekRateLimit(),
    notice,
    warnings
  };
}

// ---------------------------------------------------------------- routes

async function handleAnalyze(req, res, url) {
  const stream = url.searchParams.get('stream') === '1';
  const emit = (payload) => {
    if (stream && !res.writableEnded) res.write(`${JSON.stringify(payload)}\n`);
  };

  if (stream) {
    res.writeHead(200, {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Accel-Buffering': 'no'
    });
    res.flushHeaders();
  }

  try {
    const result = await analyze(
      {
        repo: url.searchParams.get('repo') || '',
        mode: url.searchParams.get('mode') || 'pr',
        query: url.searchParams.get('q') || url.searchParams.get('query') || ''
      },
      (progression) => emit({ type: 'progress', ...progression })
    );
    if (stream) {
      emit({ type: 'result', data: result });
      res.end();
    } else {
      sendJson(res, 200, result);
    }
  } catch (err) {
    const payload = errorPayload(err);
    if (stream) {
      emit({ type: 'error', error: payload });
      res.end();
    } else {
      sendJson(res, errorStatus(err), { error: payload });
    }
  }
}

function serveStatic(res, pathname) {
  let filePath = null;
  if (pathname === '/' || pathname === '/index.html') {
    filePath = path.join(PUBLIC_DIR, 'index.html');
  } else if (SHARED_FILES.has(pathname)) {
    filePath = SHARED_FILES.get(pathname);
  } else {
    const relative = pathname.replace(/^\/+/, '');
    const candidate = path.resolve(PUBLIC_DIR, relative);
    if (!candidate.startsWith(PUBLIC_DIR + path.sep)) {
      sendJson(res, 403, { error: { kind: 'forbidden', message: 'Path outside the public folder.' } });
      return;
    }
    filePath = candidate;
  }

  fs.readFile(filePath, (err, data) => {
    if (err) {
      if (pathname === '/favicon.ico') {
        res.writeHead(204);
        res.end();
        return;
      }
      sendJson(res, 404, { error: { kind: 'not-found', message: `Not found: ${pathname}` } });
      return;
    }
    const type = MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
    res.end(data);
  });
}

const server = http.createServer((req, res) => {
  let url;
  try {
    url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  } catch {
    sendJson(res, 400, { error: { kind: 'input', message: 'Malformed URL.' } });
    return;
  }

  // The only write route: empty the in-memory cache. It changes no GitHub data.
  if (url.pathname === '/api/cache/clear') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: { kind: 'method', message: 'Use POST to clear the cache.' } });
      return;
    }
    const cleared = client.cacheSize();
    client.clearCache();
    sendJson(res, 200, { ok: true, cleared });
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendJson(res, 405, { error: { kind: 'method', message: 'PR Map is read-only. Only GET is allowed.' } });
    return;
  }

  if (url.pathname === '/api/meta') {
    sendJson(res, 200, {
      defaultRepo: DEFAULT_REPO,
      repos: REPO_LIST,
      tokenSet: GITHUB_TOKEN !== '',
      apiBase: GITHUB_API_BASE,
      cacheTtlSeconds: Math.round(client.ttlMs / 1000),
      cacheEntries: client.cacheSize(),
      maxOpenPrs: MAX_OPEN_PRS,
      maxRelatedPrs: MAX_RELATED_PRS,
      rateLimit: client.peekRateLimit()
    });
    return;
  }

  if (url.pathname === '/api/rate-limit') {
    sendJson(res, 200, { rateLimit: client.peekRateLimit(), tokenSet: GITHUB_TOKEN !== '' });
    return;
  }

  if (url.pathname === '/api/analyze') {
    handleAnalyze(req, res, url);
    return;
  }

  if (url.pathname.startsWith('/api/')) {
    sendJson(res, 404, { error: { kind: 'not-found', message: `Unknown API route: ${url.pathname}` } });
    return;
  }

  serveStatic(res, url.pathname);
});

server.listen(PORT, HOST, () => {
  const shown = HOST === '0.0.0.0' ? 'localhost' : HOST;
  console.log(`PR Map is running at http://${shown}:${PORT}`);
  console.log(`Default repository: ${DEFAULT_REPO}`);
  if (GITHUB_TOKEN) {
    console.log('GitHub token: loaded from environment.');
  } else {
    console.log('GitHub token: not set. Anonymous access allows 60 requests per hour.');
    console.log('Create a token with the "public_repo" scope and put GITHUB_TOKEN=... in .env');
  }
});

module.exports = { server, analyze, compareBranches, branchRank };

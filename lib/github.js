'use strict';

/*
 * Small GitHub REST v3 client with an in-memory TTL cache.
 *
 * The endpoints PR Map uses:
 *   GET /repos/{owner}/{repo}/pulls?state=open
 *   GET /repos/{owner}/{repo}/pulls/{number}
 *   GET /repos/{owner}/{repo}/pulls/{number}/files
 *   GET /repos/{owner}/{repo}/issues/{number}/comments?per_page=1
 *   GET /repos/{owner}/{repo}/pulls/{number}/comments?per_page=1
 *
 * The token is never logged. Without a token the client still works, but
 * GitHub then allows only 60 requests per hour per IP.
 */

const DEFAULT_BASE_URL = 'https://api.github.com';
const DEFAULT_TTL_MS = 20 * 60 * 1000;
const MAX_FILE_PAGES = 30; // GitHub caps a PR diff at 3000 files

class GithubError extends Error {
  constructor(message, kind, extra) {
    super(message);
    this.name = 'GithubError';
    this.kind = kind || 'http';
    Object.assign(this, extra || {});
  }
}

/** Accept "owner/repo" or a full github.com URL. Returns null when invalid. */
function normalizeRepo(input) {
  const raw = String(input || '').trim();
  if (raw === '') return null;
  let value = raw.replace(/^https?:\/\/(?:www\.)?github\.com\//i, '');
  value = value.replace(/\.git$/i, '').replace(/\/+$/, '');
  const parts = value.split('/');
  if (parts.length !== 2) return null;
  const [owner, repo] = parts;
  const valid = /^[A-Za-z0-9_.-]+$/;
  if (!valid.test(owner) || !valid.test(repo)) return null;
  return `${owner}/${repo}`;
}

/**
 * Accept a repository-relative file path, or a github.com blob URL.
 * Returns null when the path looks invalid.
 */
function normalizeFilePath(input) {
  let value = String(input || '').trim();
  if (value === '') return null;
  const urlMatch = /^https?:\/\/(?:www\.)?github\.com\/[^/]+\/[^/]+\/blob\/[^/]+\/(.+)$/i.exec(value);
  if (urlMatch) value = urlMatch[1];
  value = value.replace(/^\/+/, '').replace(/^\.\//, '').trim();
  if (value === '' || value.includes('..') || /[\s]/.test(value)) return null;
  return value;
}

function parseLinkNext(header) {
  if (!header) return null;
  const parts = header.split(',');
  for (const part of parts) {
    const match = /<([^>]+)>\s*;\s*rel="next"/.exec(part);
    if (match) return match[1];
  }
  return null;
}

/** Page number of one Link relation, for example the last page of a list. */
function parseLinkPage(header, rel) {
  if (!header) return null;
  for (const part of header.split(',')) {
    const match = /<([^>]+)>\s*;\s*rel="([^"]+)"/.exec(part);
    if (!match || match[2] !== rel) continue;
    const page = /[?&]page=(\d+)/.exec(match[1]);
    if (page) return Number.parseInt(page[1], 10);
  }
  return null;
}

function readRateLimit(response, authenticated) {
  const remaining = response.headers.get('x-ratelimit-remaining');
  if (remaining === null) return null;
  const limit = Number(response.headers.get('x-ratelimit-limit'));
  const reset = Number(response.headers.get('x-ratelimit-reset'));
  return {
    remaining: Number(remaining),
    limit: Number.isFinite(limit) ? limit : null,
    reset: Number.isFinite(reset) ? reset : null,
    authenticated: Boolean(authenticated)
  };
}

function createClient(options) {
  const opts = options || {};
  const token = opts.token ? String(opts.token) : '';
  const baseUrl = String(opts.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '');
  const ttlMs = Number(opts.ttlMs) > 0 ? Number(opts.ttlMs) : DEFAULT_TTL_MS;
  const cache = new Map();
  let lastRateLimit = null;

  function cacheGet(key) {
    const hit = cache.get(key);
    if (!hit) return null;
    if (hit.expires < Date.now()) {
      cache.delete(key);
      return null;
    }
    return hit.value;
  }

  function cacheSet(key, value) {
    cache.set(key, { value, expires: Date.now() + ttlMs });
  }

  async function request(pathAndQuery) {
    const url = /^https?:\/\//.test(pathAndQuery) ? pathAndQuery : `${baseUrl}${pathAndQuery}`;
    const headers = {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'pr-map/0.1'
    };
    if (token) headers.Authorization = `Bearer ${token}`;

    let response;
    try {
      response = await fetch(url, { headers });
    } catch (cause) {
      throw new GithubError(`Cannot reach the GitHub API: ${cause.message}`, 'network');
    }

    const rateLimit = readRateLimit(response, token !== '');
    if (rateLimit) lastRateLimit = rateLimit;

    const remaining = response.headers.get('x-ratelimit-remaining');
    const exhausted = remaining !== null && Number(remaining) <= 0;

    if (response.status === 403 || response.status === 429) {
      let detail = '';
      try {
        const body = await response.json();
        detail = body && body.message ? String(body.message) : '';
      } catch (cause) {
        detail = '';
      }
      if (exhausted || response.status === 429 || /rate limit/i.test(detail)) {
        throw new GithubError(
          'GitHub API rate limit reached. Anonymous requests are limited to 60 per hour. Set GITHUB_TOKEN in .env and restart the server.',
          'rate-limit',
          { status: response.status, rateLimit: lastRateLimit }
        );
      }
      throw new GithubError(detail || 'GitHub refused the request (403).', 'forbidden', {
        status: response.status,
        rateLimit: lastRateLimit
      });
    }

    if (response.status === 401) {
      throw new GithubError(
        'GitHub rejected GITHUB_TOKEN. Check that the token is valid and has not expired.',
        'auth',
        { status: 401 }
      );
    }

    if (response.status === 404) {
      throw new GithubError('GitHub returned 404: the repository or pull request does not exist.', 'not-found', {
        status: 404
      });
    }

    if (response.status === 304) {
      return { data: null, next: null, last: null, notModified: true };
    }

    if (!response.ok) {
      throw new GithubError(`GitHub API request failed with status ${response.status}.`, 'http', {
        status: response.status,
        rateLimit: lastRateLimit
      });
    }

    let data;
    try {
      data = await response.json();
    } catch (cause) {
      throw new GithubError('GitHub returned a response that is not valid JSON.', 'http');
    }

    const link = response.headers.get('link');
    return { data, next: parseLinkNext(link), last: parseLinkPage(link, 'last') };
  }

  /** Cached GET of one page. Stores both the body and the next-page URL. */
  async function getPage(pathAndQuery) {
    const cached = cacheGet(pathAndQuery);
    if (cached) return cached;
    const result = await request(pathAndQuery);
    if (!result.notModified) cacheSet(pathAndQuery, result);
    return result;
  }

  async function getJson(pathAndQuery) {
    const page = await getPage(pathAndQuery);
    return page.data;
  }

  function toSummary(item) {
    return {
      number: item.number,
      title: item.title || '',
      body: item.body || '',
      author: item.user ? item.user.login : 'unknown',
      baseRef: item.base && item.base.ref ? item.base.ref : 'unknown',
      isDraft: Boolean(item.draft),
      state: item.state || 'open',
      url: item.html_url,
      createdAt: item.created_at || null,
      updatedAt: item.updated_at || null,
      // Tag names only: the tag filter in the page needs no colours or ids.
      labels: Array.isArray(item.labels)
        ? item.labels
            .map((label) => (typeof label === 'string' ? label : label && label.name))
            .filter((name) => typeof name === 'string' && name !== '')
        : [],
      // Totals of the whole diff. GitHub reports them on the PR and on the list.
      additions: Number.isFinite(item.additions) ? item.additions : null,
      deletions: Number.isFinite(item.deletions) ? item.deletions : null,
      changedFiles: Number.isFinite(item.changed_files) ? item.changed_files : null
    };
  }

  /**
   * List open pull requests, newest updated first.
   * @param {string} repo owner/name
   * @param {number} max maximum number of PRs to return
   */
  async function listOpenPulls(repo, max) {
    const limit = Number(max) > 0 ? Number(max) : 1000;
    const pulls = [];
    let path = `/repos/${repo}/pulls?state=open&per_page=100&sort=updated&direction=desc`;
    let truncated = false;
    while (path) {
      const page = await getPage(path);
      const items = Array.isArray(page.data) ? page.data : [];
      for (const item of items) {
        if (pulls.length >= limit) {
          truncated = true;
          break;
        }
        pulls.push(toSummary(item));
      }
      if (pulls.length >= limit) {
        truncated = true;
        break;
      }
      path = page.next;
    }
    return { pulls, truncated };
  }

  /** One pull request with body, state and branch. */
  async function pull(repo, number) {
    const data = await getJson(`/repos/${repo}/pulls/${number}`);
    return toSummary(data);
  }

  /**
   * Files of one pull request with their patches.
   * `patch` is missing for binary files and for diffs GitHub truncates; the
   * caller must treat those files as "touched, line detail unknown".
   */
  async function pullFiles(repo, number) {
    const files = [];
    let path = `/repos/${repo}/pulls/${number}/files?per_page=100`;
    let pages = 0;
    while (path && pages < MAX_FILE_PAGES) {
      const page = await getPage(path);
      const items = Array.isArray(page.data) ? page.data : [];
      for (const item of items) {
        files.push({
          filename: item.filename,
          status: item.status || null,
          additions: item.additions || 0,
          deletions: item.deletions || 0,
          patch: typeof item.patch === 'string' ? item.patch : null
        });
      }
      path = page.next;
      pages += 1;
    }
    return files;
  }

  /**
   * Number of items in a list, read from the last page of the Link header.
   * One request per call: per_page=1 keeps the body small.
   */
  async function countPages(pathAndQuery) {
    const page = await getPage(pathAndQuery);
    if (typeof page.last === 'number') return page.last;
    return Array.isArray(page.data) ? page.data.length : 0;
  }

  /** Conversation comments and review comments of one pull request. */
  async function commentCounts(repo, number) {
    const [comments, reviewComments] = await Promise.all([
      countPages(`/repos/${repo}/issues/${number}/comments?per_page=1`),
      countPages(`/repos/${repo}/pulls/${number}/comments?per_page=1`)
    ]);
    return { comments, reviewComments };
  }

  return {
    token,
    baseUrl,
    ttlMs,
    listOpenPulls,
    pull,
    pullFiles,
    countPages,
    commentCounts,
    getJson,
    peekRateLimit: () => lastRateLimit,
    clearCache: () => cache.clear(),
    cacheSize: () => cache.size
  };
}

module.exports = {
  createClient,
  GithubError,
  normalizeRepo,
  normalizeFilePath,
  parseLinkPage,
  parseLinkNext,
  DEFAULT_TTL_MS
};

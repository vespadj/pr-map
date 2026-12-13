'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createClient,
  parseLinkPage,
  parseLinkNext
} = require('../lib/github.js');

// Build a fetch-like response from a Link header and a body.
function fakeResponse(status, body, link) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get(name) {
        const lower = String(name).toLowerCase();
        if (lower === 'link') return link || null;
        if (lower === 'x-ratelimit-remaining') return '100';
        if (lower === 'x-ratelimit-limit') return '5000';
        if (lower === 'x-ratelimit-reset') return '0';
        return null;
      }
    },
    async json() {
      return body;
    }
  };
}

test('parseLinkPage reads the last page number from a Link header', () => {
  const header = [
    '<https://api.github.com/repos/o/r/issues/1/comments?per_page=1&page=2>; rel="next"',
    '<https://api.github.com/repos/o/r/issues/1/comments?per_page=1&page=42>; rel="last"'
  ].join(', ');
  assert.equal(parseLinkPage(header, 'last'), 42);
  assert.equal(parseLinkPage(header, 'next'), 2);
});

test('parseLinkPage returns null when the header or relation is missing', () => {
  assert.equal(parseLinkPage(null, 'last'), null);
  assert.equal(parseLinkPage('', 'last'), null);
  assert.equal(parseLinkPage('<https://api.github.com/x?page=3>; rel="next"', 'last'), null);
  assert.equal(parseLinkPage('<https://api.github.com/x?page=3>; rel="last"', 'prev'), null);
});

test('parseLinkNext reads the next page URL', () => {
  const header = '<https://api.github.com/repos/o/r/pulls?page=2>; rel="next", <https://api.github.com/repos/o/r/pulls?page=5>; rel="last"';
  assert.equal(parseLinkNext(header), 'https://api.github.com/repos/o/r/pulls?page=2');
  assert.equal(parseLinkNext(null), null);
});

test('countPages uses the last page number from the Link header', async () => {
  const originalFetch = global.fetch;
  global.fetch = async (url) => {
    assert.match(url, /issues\/7\/comments\?per_page=1$/);
    return fakeResponse(200, [{ id: 1 }], '<https://api.github.com/repos/o/r/issues/7/comments?per_page=1&page=2>; rel="next", <https://api.github.com/repos/o/r/issues/7/comments?per_page=1&page=12>; rel="last"');
  };
  try {
    const client = createClient({ token: 't', baseUrl: 'https://api.github.com', ttlMs: 1000 });
    const count = await client.countPages('/repos/o/r/issues/7/comments?per_page=1');
    assert.equal(count, 12);
  } finally {
    global.fetch = originalFetch;
  }
});

test('countPages falls back to the body length without a Link header', async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => fakeResponse(200, [{ id: 1 }, { id: 2 }], null);
  try {
    const client = createClient({ token: 't', baseUrl: 'https://api.github.com', ttlMs: 1000 });
    const count = await client.countPages('/repos/o/r/issues/7/comments?per_page=1');
    assert.equal(count, 2);
  } finally {
    global.fetch = originalFetch;
  }
});

test('countPages returns zero for an empty list', async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => fakeResponse(200, [], null);
  try {
    const client = createClient({ token: 't', baseUrl: 'https://api.github.com', ttlMs: 1000 });
    const count = await client.countPages('/repos/o/r/issues/7/comments?per_page=1');
    assert.equal(count, 0);
  } finally {
    global.fetch = originalFetch;
  }
});

test('commentCounts asks issues and pulls endpoints and returns both counts', async () => {
  const originalFetch = global.fetch;
  const seen = [];
  global.fetch = async (url) => {
    seen.push(url);
    if (url.includes('/issues/')) {
      return fakeResponse(200, [{ id: 1 }], '<https://api.github.com/repos/o/r/issues/9/comments?per_page=1&page=5>; rel="last"');
    }
    return fakeResponse(200, [{ id: 1 }], '<https://api.github.com/repos/o/r/pulls/9/comments?per_page=1&page=3>; rel="last"');
  };
  try {
    const client = createClient({ token: 't', baseUrl: 'https://api.github.com', ttlMs: 1000 });
    const counts = await client.commentCounts('o/r', 9);
    assert.deepEqual(counts, { comments: 5, reviewComments: 3 });
    assert.equal(seen.length, 2);
    assert.ok(seen.some((u) => u.includes('/issues/9/comments?per_page=1')));
    assert.ok(seen.some((u) => u.includes('/pulls/9/comments?per_page=1')));
  } finally {
    global.fetch = originalFetch;
  }
});

test('commentCounts propagates errors from the API', async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => fakeResponse(404, { message: 'not found' }, null);
  try {
    const client = createClient({ token: 't', baseUrl: 'https://api.github.com', ttlMs: 1000 });
    await assert.rejects(() => client.commentCounts('o/r', 9));
  } finally {
    global.fetch = originalFetch;
  }
});

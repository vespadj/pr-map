'use strict';

/*
 * File-ignore patterns for PR Map.
 *
 * Shared between the browser (served as /shared/ignore.js and exposed as
 * window.PRIgnore) and the unit tests (require('./lib/ignore.js')). No build
 * step.
 *
 * A pattern is a case-insensitive glob. `*` matches any run of characters and
 * `?` matches one character. A pattern without a slash matches the file name
 * only, so `CMakeLists.txt` hides the file in every folder. A pattern with a
 * slash matches the full path, so `src/*` hides the files in that folder.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.PRIgnore = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  /** Split the text box on spaces and commas; keep order, drop duplicates. */
  function parsePatterns(text) {
    if (typeof text !== 'string') return [];
    const seen = new Set();
    const out = [];
    for (const raw of text.split(/[\s,]+/)) {
      const pattern = raw.trim().toLowerCase();
      if (!pattern || seen.has(pattern)) continue;
      seen.add(pattern);
      out.push(pattern);
    }
    return out;
  }

  function escapeChar(ch) {
    return /[.*+?^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
  }

  /** Turn one glob into an anchored, case-insensitive regular expression. */
  function globToRegex(glob) {
    let body = '';
    for (const ch of glob) {
      if (ch === '*') body += '.*';
      else if (ch === '?') body += '.';
      else body += escapeChar(ch);
    }
    return new RegExp(`^${body}$`, 'i');
  }

  /** Does one filename match one pattern? */
  function matchesPattern(filename, pattern) {
    const name = String(filename || '');
    const glob = String(pattern || '').trim().toLowerCase();
    if (!glob) return false;
    const target = glob.includes('/') ? name : name.split('/').pop();
    return globToRegex(glob).test(target);
  }

  /** Does one filename match any of the patterns? */
  function isIgnored(filename, patterns) {
    if (!Array.isArray(patterns) || patterns.length === 0) return false;
    for (const pattern of patterns) if (matchesPattern(filename, pattern)) return true;
    return false;
  }

  return { parsePatterns, matchesPattern, isIgnored, globToRegex };
});

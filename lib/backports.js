'use strict';

/*
 * Backport (cherry-pick) detection between open pull requests.
 *
 * GitHub has no API for "this PR is the backport of that PR", so this module
 * uses three best-effort signals, all documented in README.md:
 *
 *  1. Explicit `(#1234)` / `#1234` references in the title or body.
 *  2. A normalized title match ("Backport: fix X" vs "Fix X").
 *  3. An identical diff fingerprint on at least one shared file.
 *
 * A link is only reported when both PRs target different branches. Direction
 * (which PR is the source) comes from the explicit reference, otherwise from
 * the branch rank: `main` is the newest line, then the highest version number,
 * then the lowest PR number.
 *
 * Pure functions only: no network, no file system.
 */

const STOPWORDS = new Set([
  'a', 'an', 'the', 'to', 'for', 'of', 'and', 'in', 'on', 'with', 'into', 'onto',
  'fix', 'fixes', 'fixed', 'update', 'updates', 'change', 'changes', 'add', 'adds',
  'remove', 'removes', 'use', 'uses', 'make', 'makes', 'move', 'moves'
]);

const BRANCH_WORDS = /\b(?:main|master|alpha|beta|stable|develop|development|release)\b/g;

/** Normalize a PR title for comparison. */
function normalizeTitle(title) {
  return String(title || '')
    .toLowerCase()
    .replace(/\(#\d+\)/g, ' ')
    .replace(/#\d+/g, ' ')
    .replace(/\bback-?port(s|ed|ing)?\b/g, ' ')
    .replace(/\bcherry[- ]?pick(s|ed)?\b/g, ' ')
    .replace(/\bfrom\s+(?:branch\s+)?(?:main|master|v?\d+(?:\.\d+)*)\b/g, ' ')
    .replace(/\b(?:to|into|onto)\s+(?:branch\s+)?(?:main|master|v?\d+(?:\.\d+)*)\b/g, ' ')
    .replace(/\b(?:v|version\s+)\d+(?:\.\d+)*\b/g, ' ')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(BRANCH_WORDS, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/^(?:of|for|to|into|onto|from|on|in|with|the|a|an)\s+/, '')
    .replace(/\s+(?:of|for|to|into|onto|from|on|in|with|the|a|an)$/, '')
    .trim();
}

/** Content words of a title, without filler words. */
function titleTokens(title) {
  return normalizeTitle(title)
    .split(' ')
    .filter((word) => word.length > 1 && !STOPWORDS.has(word));
}

/** Jaccard similarity of two titles, 0..1. */
function titleSimilarity(a, b) {
  const left = new Set(titleTokens(a));
  const right = new Set(titleTokens(b));
  if (left.size === 0 || right.size === 0) return 0;
  let shared = 0;
  for (const word of left) if (right.has(word)) shared += 1;
  return shared / (left.size + right.size - shared);
}

/** Pull request numbers referenced as `#1234` or `(#1234)`. */
function extractReferences(text) {
  const found = new Set();
  const source = String(text || '');
  const pattern = /(?:^|[^\w#])#(\d{2,7})\b/g;
  let match;
  while ((match = pattern.exec(source)) !== null) {
    found.add(Number.parseInt(match[1], 10));
  }
  return found;
}

/** FNV-1a 32 bit hash, so the same code works in Node and in the browser. */
function hashString(text) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/**
 * Fingerprint a patch: hunk line numbers and whitespace are removed so that
 * the same change applied to different branches compares equal.
 * @param {string} patch
 * @returns {string|null}
 */
function patchFingerprint(patch) {
  if (typeof patch !== 'string' || patch === '') return null;
  const normalized = patch
    .split('\n')
    .filter((line) => !/^@@/.test(line))
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter((line) => line.length > 0)
    .join('\n');
  if (normalized === '') return null;
  return `${hashString(normalized)}:${normalized.length}`;
}

/** Sort helper: newer branch line first. */
function branchRank(ref) {
  const name = String(ref || '');
  if (/^(main|master|trunk)$/i.test(name)) return 1000;
  const version = /^v?(\d+)\.(\d+)/.exec(name);
  if (version) return Number.parseInt(version[1], 10) * 100 + Number.parseInt(version[2], 10);
  if (/^(develop|development|next)$/i.test(name)) return 900;
  return 0;
}

/** File fingerprints of one PR: Map<filename, fingerprint>. */
function fileFingerprints(pr) {
  const map = new Map();
  for (const file of pr.files || []) {
    const print = patchFingerprint(file.patch);
    if (print) map.set(file.filename, print);
  }
  return map;
}

/**
 * Detect backport pairs.
 * @param {Array<{number:number,title:string,body?:string,baseRef:string,files:Array}>} prs
 * @returns {Array<{from:number,to:number,branchFrom:string,branchTo:string,score:number,confidence:string,reasons:string[]}>}
 */
function detectBackports(prs) {
  const list = (prs || []).slice().sort((a, b) => a.number - b.number);
  const fingerprints = new Map(list.map((pr) => [pr.number, fileFingerprints(pr)]));
  const references = new Map(
    list.map((pr) => [pr.number, extractReferences(`${pr.title || ''}\n${pr.body || ''}`)])
  );
  const links = [];

  for (let i = 0; i < list.length; i += 1) {
    for (let j = i + 1; j < list.length; j += 1) {
      const a = list[i];
      const b = list[j];
      if (a.number === b.number) continue;
      if (!a.baseRef || !b.baseRef || a.baseRef === b.baseRef) continue;

      let score = 0;
      const reasons = [];

      const refsA = references.get(a.number);
      const refsB = references.get(b.number);

      // Two backports of the same third PR are siblings, not a pair.
      let sharedSource = false;
      for (const number of refsA) {
        if (number !== a.number && number !== b.number && refsB.has(number)) sharedSource = true;
      }
      if (sharedSource) continue;

      const aRefsB = refsA.has(b.number);
      const bRefsA = refsB.has(a.number);
      if (aRefsB || bRefsA) {
        score += 60;
        reasons.push(`references #${aRefsB ? b.number : a.number}`);
      }

      const identicalFiles = [];
      const printsA = fingerprints.get(a.number);
      const printsB = fingerprints.get(b.number);
      for (const [filename, print] of printsA) {
        if (printsB.get(filename) === print) identicalFiles.push(filename);
      }
      if (identicalFiles.length > 0) {
        score += 50;
        const shown = identicalFiles.slice(0, 2).join(', ');
        reasons.push(`identical diff in ${shown}${identicalFiles.length > 2 ? ' +' + (identicalFiles.length - 2) : ''}`);
      }

      const similarity = titleSimilarity(a.title, b.title);
      if (similarity >= 0.5) {
        score += Math.round(similarity * 50);
        reasons.push(`title match ${Math.round(similarity * 100)}%`);
      }

      const strong = reasons.some((reason) => reason.startsWith('references') || reason.startsWith('identical'));
      if (score < 50 || (!strong && similarity < 0.6)) continue;

      // Direction: explicit reference wins, then branch rank, then PR number.
      let from = null;
      let to = null;
      if (aRefsB && !bRefsA) {
        from = b;
        to = a;
      } else if (bRefsA && !aRefsB) {
        from = a;
        to = b;
      } else {
        const rankA = branchRank(a.baseRef);
        const rankB = branchRank(b.baseRef);
        if (rankA !== rankB) {
          from = rankA > rankB ? a : b;
          to = rankA > rankB ? b : a;
        } else {
          from = a;
          to = b;
        }
      }

      links.push({
        from: from.number,
        to: to.number,
        branchFrom: from.baseRef,
        branchTo: to.baseRef,
        score,
        confidence: score >= 100 ? 'high' : score >= 70 ? 'medium' : 'low',
        reasons
      });
    }
  }

  return links.sort((a, b) => b.score - a.score || a.from - b.from || a.to - b.to);
}

module.exports = {
  normalizeTitle,
  titleTokens,
  titleSimilarity,
  extractReferences,
  patchFingerprint,
  branchRank,
  fileFingerprints,
  detectBackports
};

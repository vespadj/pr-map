'use strict';

/*
 * Line-range helpers for PR diffs.
 *
 * Shared between the server (parsing GitHub patches) and the browser
 * (comparing PRs). It is a plain UMD module so both can load it without a
 * build step: `require('./lib/overlap.js')` in Node and
 * `<script src="/shared/overlap.js">` in the page (exposes `window.PROverlap`).
 *
 * All ranges are inclusive `[start, end]` pairs of line numbers in the NEW
 * version of the file, exactly as the `+` side of a unified diff reports them.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.PROverlap = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  // Two hunks whose added lines are at most this many lines apart count as
  // touching: reviewers and git itself treat such hunks as one region.
  const CONTEXT_LINES = 3;

  /**
   * Merge overlapping or contiguous ranges.
   * @param {Array<[number, number]>} ranges
   * @param {number} [gap=0] extra distance that still counts as contiguous
   * @returns {Array<[number, number]>}
   */
  function mergeRanges(ranges, gap) {
    const allowed = gap || 0;
    if (!Array.isArray(ranges) || ranges.length === 0) return [];
    const sorted = ranges
      .filter((r) => Array.isArray(r) && Number.isFinite(r[0]) && Number.isFinite(r[1]))
      .map((r) => [r[0], r[1]])
      .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    if (sorted.length === 0) return [];
    const out = [sorted[0]];
    for (let i = 1; i < sorted.length; i += 1) {
      const current = out[out.length - 1];
      const next = sorted[i];
      if (next[0] <= current[1] + 1 + allowed) {
        if (next[1] > current[1]) current[1] = next[1];
      } else {
        out.push(next);
      }
    }
    return out;
  }

  /**
   * Read the line numbers of added lines from a GitHub unified diff patch.
   * Adjacent added lines become one range. Removed and context lines are used
   * only to advance the new-file line counter.
   * @param {string} patch
   * @returns {Array<[number, number]>}
   */
  function parseAddedLines(patch) {
    if (typeof patch !== 'string' || patch === '') return [];
    const added = [];
    let newLine = 0;
    let inHunk = false;
    const lines = patch.split('\n');
    for (const line of lines) {
      const header = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (header) {
        newLine = Number.parseInt(header[1], 10);
        inHunk = true;
        continue;
      }
      if (!inHunk || line === '') continue;
      if (line[0] === '\\') continue; // "\ No newline at end of file"
      if (line[0] === '+') {
        added.push([newLine, newLine]);
        newLine += 1;
        continue;
      }
      if (line[0] === '-') continue; // old side only, new counter does not move
      newLine += 1; // context line
    }
    return mergeRanges(added);
  }

  /**
   * Count the hunks of a unified diff patch: one hunk for each `@@` header.
   * @param {string} patch
   * @returns {number}
   */
  function countHunks(patch) {
    if (typeof patch !== 'string' || patch === '') return 0;
    let hunks = 0;
    for (const line of patch.split('\n')) {
      if (line.startsWith('@@')) hunks += 1;
    }
    return hunks;
  }

  /**
   * Grow every range by `context` lines on both ends, then merge.
   * Used so that hunks separated by a few untouched lines still collide.
   * @param {Array<[number, number]>} ranges
   * @param {number} [context=3]
   * @returns {Array<[number, number]>}
   */
  function expandRanges(ranges, context) {
    const ctx = context === undefined ? CONTEXT_LINES : context;
    if (!Array.isArray(ranges) || ranges.length === 0) return [];
    return mergeRanges(
      ranges.map((r) => [Math.max(1, r[0] - ctx), r[1] + ctx]),
      0
    );
  }

  /**
   * Do two sorted range lists share at least one line?
   * @param {Array<[number, number]>} a
   * @param {Array<[number, number]>} b
   * @returns {boolean}
   */
  function rangesIntersect(a, b) {
    if (!a || !b || a.length === 0 || b.length === 0) return false;
    let i = 0;
    let j = 0;
    while (i < a.length && j < b.length) {
      if (a[i][1] < b[j][0]) i += 1;
      else if (b[j][1] < a[i][0]) j += 1;
      else return true;
    }
    return false;
  }

  /**
   * Compare the added lines of two PRs for one file.
   * `intersects` is true when expanded ranges overlap, i.e. when the two PRs
   * edit the same region (or two regions fewer than 2*context lines apart).
   * @param {Array<[number, number]>} rangesA
   * @param {Array<[number, number]>} rangesB
   * @param {number} [context=3]
   * @returns {{intersects: boolean, sharedLines: number}}
   */
  function compareFile(rangesA, rangesB, context) {
    const a = expandRanges(rangesA || [], context);
    const b = expandRanges(rangesB || [], context);
    return { intersects: rangesIntersect(a, b), sharedLines: countSharedLines(a, b) };
  }

  /** Number of line positions present in both range lists. */
  function countSharedLines(a, b) {
    let shared = 0;
    let i = 0;
    let j = 0;
    while (i < a.length && j < b.length) {
      const start = Math.max(a[i][0], b[j][0]);
      const end = Math.min(a[i][1], b[j][1]);
      if (start > end) {
        if (a[i][1] < b[j][1]) i += 1;
        else j += 1;
        continue;
      }
      shared += end - start + 1;
      if (a[i][1] < b[j][1]) i += 1;
      else j += 1;
    }
    return shared;
  }

  /**
   * Group the files of a PR list by filename.
   * @param {Array<{number:number, files:Array<{filename:string, addedLines:Array}>}>} prs
   * @returns {Map<string, Array<{pr: object, ranges: Array}>>}
   */
  function groupByFile(prs) {
    const byFile = new Map();
    for (const pr of prs || []) {
      for (const file of pr.files || []) {
        if (!byFile.has(file.filename)) byFile.set(file.filename, []);
        byFile.get(file.filename).push({ pr, ranges: file.addedLines || [] });
      }
    }
    return byFile;
  }

  /**
   * Pairwise overlap between every two PRs in the list.
   *
   * `byPr` maps a PR number to its partners; each partner entry lists every
   * shared file and the subset whose line ranges really intersect.
   *
   * @param {Array<{number:number, files:Array<{filename:string, addedLines:Array}>}>} prs
   * @param {number} [context=3]
   * @returns {{pairs: Array, byPr: Map<number, Map<number, {partner:number, files:Set<string>, hotFiles:Set<string>, intersects:boolean}>>, byFile: Map, filePairs: Map}}
   */
  function computeOverlaps(prs, context) {
    const byFile = groupByFile(prs);
    const pairs = [];
    const byPr = new Map();
    const filePairs = new Map();

    const record = (prNumber, partnerNumber, filename, intersects) => {
      if (!byPr.has(prNumber)) byPr.set(prNumber, new Map());
      const map = byPr.get(prNumber);
      if (!map.has(partnerNumber)) {
        map.set(partnerNumber, { partner: partnerNumber, files: new Set(), hotFiles: new Set(), intersects: false });
      }
      const entry = map.get(partnerNumber);
      entry.files.add(filename);
      if (intersects) {
        entry.intersects = true;
        entry.hotFiles.add(filename);
      }
    };

    for (const [filename, entries] of byFile) {
      const list = [];
      for (let i = 0; i < entries.length; i += 1) {
        for (let j = i + 1; j < entries.length; j += 1) {
          const a = entries[i].pr.number;
          const b = entries[j].pr.number;
          if (a === b) continue;
          const cmp = compareFile(entries[i].ranges, entries[j].ranges, context);
          list.push({ a, b, intersects: cmp.intersects });
          pairs.push({ a: Math.min(a, b), b: Math.max(a, b), filename, intersects: cmp.intersects });
          record(a, b, filename, cmp.intersects);
          record(b, a, filename, cmp.intersects);
        }
      }
      filePairs.set(filename, list);
    }

    return { pairs, byPr, byFile, filePairs };
  }

  /** Merge the added lines of every PR on one file, for display. */
  function mergeFileRanges(entries) {
    const all = [];
    for (const entry of entries || []) {
      for (const range of entry.ranges || []) all.push(range);
    }
    return mergeRanges(all);
  }

  return {
    CONTEXT_LINES,
    mergeRanges,
    parseAddedLines,
    countHunks,
    expandRanges,
    rangesIntersect,
    countSharedLines,
    compareFile,
    groupByFile,
    computeOverlaps,
    mergeFileRanges,
    filePairs: (prs, context) => computeOverlaps(prs, context).filePairs
  };
});

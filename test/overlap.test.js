'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  parseAddedLines,
  mergeRanges,
  expandRanges,
  rangesIntersect,
  compareFile,
  computeOverlaps,
  mergeFileRanges
} = require('../lib/overlap.js');

// Realistic patch of src/engine/bpm/bpmtap.cpp: two hunks, two added lines in
// the first and one in the second.
const BPMTAP_PATCH = [
  '@@ -38,6 +38,8 @@ void BpmTap::reset() {',
  '     m_dTimes.clear();',
  '     m_iTaps = 0;',
  '+    m_dLastTap = 0.0;',
  '+    m_bWindowMoved = false;',
  '     m_dAverage = 0.0;',
  ' }',
  '@@ -88,6 +90,7 @@ void BpmTap::tap() {',
  '     const double now = Time::elapsedSeconds();',
  '+    if (now - m_dLastTap < kMinTapGap) return;',
  '     m_dTimes.push_back(now);',
  '     m_dLastTap = now;',
  '     m_dLastTapTime = now;'
].join('\n');

// Same file, one hunk far below: a different feature touching bpmtap.cpp.
const ENGINE_CACHE_PATCH = [
  '@@ -310,7 +310,9 @@ void EngineBuffer::process() {',
  '     m_pCache->clear();',
  '+    m_pCache->reserve(4);',
  '+    m_iCacheSlots = 4;',
  '     m_pCache->refill();',
  ' }'
].join('\n');

test('parseAddedLines reads both hunks and maps them to new-file line numbers', () => {
  assert.deepEqual(parseAddedLines(BPMTAP_PATCH), [[40, 41], [91, 91]]);
});

test('parseAddedLines returns no ranges for missing or empty patches', () => {
  assert.deepEqual(parseAddedLines(null), []);
  assert.deepEqual(parseAddedLines(undefined), []);
  assert.deepEqual(parseAddedLines(''), []);
  assert.deepEqual(parseAddedLines('@@ -1,3 +1,3 @@\n-old\n+new\n keep'), [[1, 1]]);
});

test('parseAddedLines ignores pure deletions', () => {
  const patch = ['@@ -10,4 +10,2 @@', '-one', '-two', ' three', ' four'].join('\n');
  assert.deepEqual(parseAddedLines(patch), []);
});

test('parseAddedLines merges contiguous added lines into one range', () => {
  const patch = ['@@ -1,2 +1,5 @@', '+a', '+b', '+c', ' keep'].join('\n');
  assert.deepEqual(parseAddedLines(patch), [[1, 3]]);
});

test('mergeRanges joins overlapping and contiguous ranges', () => {
  assert.deepEqual(mergeRanges([[10, 12], [11, 15]]), [[10, 15]]);
  assert.deepEqual(mergeRanges([[10, 12], [13, 15]]), [[10, 15]]);
  assert.deepEqual(mergeRanges([[10, 12], [16, 18]]), [[10, 12], [16, 18]]);
  assert.deepEqual(mergeRanges([[10, 12], [14, 18]], 1), [[10, 18]]);
  assert.deepEqual(mergeRanges([]), []);
});

test('expandRanges grows both ends and clamps at line 1', () => {
  assert.deepEqual(expandRanges([[1, 2]], 3), [[1, 5]]);
  assert.deepEqual(expandRanges([[40, 41]], 3), [[37, 44]]);
  assert.deepEqual(expandRanges([[10, 12], [14, 16]], 3), [[7, 19]]);
});

test('intersecting hunks on the same file collide', () => {
  const a = parseAddedLines(BPMTAP_PATCH)[0]; // L40-41
  const result = compareFile([a], [[40, 41]]);
  assert.equal(result.intersects, true);
});

test('disjoint hunks on the same file do not collide', () => {
  const a = parseAddedLines(BPMTAP_PATCH); // L40-41 and L91
  const b = parseAddedLines(ENGINE_CACHE_PATCH); // L311-312
  const result = compareFile(a, b);
  assert.equal(result.intersects, false);
  assert.equal(result.sharedLines, 0);
});

test('hunks 3 context lines apart count as touching, 8 lines apart do not', () => {
  // L41 and L45: distance 4, inside 3 + 3 context lines.
  assert.equal(compareFile([[40, 41]], [[45, 50]]).intersects, true);
  // L41 and L48: distance 7, outside the context window.
  assert.equal(compareFile([[40, 41]], [[48, 55]]).intersects, false);
});

test('rangesIntersect handles empty lists and single lines', () => {
  assert.equal(rangesIntersect([], [[1, 2]]), false);
  assert.equal(rangesIntersect([[5, 5]], [[5, 9]]), true);
  assert.equal(rangesIntersect([[1, 4]], [[6, 9]]), false);
});

test('files without a patch never collide on line level', () => {
  assert.equal(compareFile([], []).intersects, false);
});

test('computeOverlaps pairs PRs per file and keeps files separate', () => {
  const prs = [
    {
      number: 13904,
      files: [
        { filename: 'src/engine/bpm/bpmtap.cpp', addedLines: [[40, 41]] },
        { filename: 'res/skins/late/skin.xml', addedLines: [[201, 205]] }
      ]
    },
    {
      number: 14210,
      files: [
        { filename: 'src/engine/bpm/bpmtap.cpp', addedLines: [[39, 42]] },
        { filename: 'res/skins/late/skin.xml', addedLines: [[40, 44]] }
      ]
    },
    {
      number: 14235,
      files: [{ filename: 'src/engine/bpm/bpmtap.cpp', addedLines: [[310, 312]] }]
    }
  ];

  const { pairs, byPr } = computeOverlaps(prs);
  const key = (pair) => `${pair.a}-${pair.b}-${pair.filename}`;
  const map = new Map(pairs.map((pair) => [key(pair), pair.intersects]));

  assert.equal(map.get('13904-14210-src/engine/bpm/bpmtap.cpp'), true);
  assert.equal(map.get('13904-14210-res/skins/late/skin.xml'), false);
  assert.equal(map.get('13904-14235-src/engine/bpm/bpmtap.cpp'), false);
  assert.equal(map.get('14210-14235-src/engine/bpm/bpmtap.cpp'), false);

  const hot = byPr.get(13904).get(14210);
  assert.deepEqual([...hot.hotFiles], ['src/engine/bpm/bpmtap.cpp']);
  assert.equal(hot.files.size, 2);
});

test('mergeFileRanges unions every PR on one file', () => {
  const entries = [
    { ranges: [[40, 41]] },
    { ranges: [[39, 42]] },
    { ranges: [[310, 312]] }
  ];
  assert.deepEqual(mergeFileRanges(entries), [[39, 42], [310, 312]]);
});

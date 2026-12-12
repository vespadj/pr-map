'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  normalizeTitle,
  titleSimilarity,
  extractReferences,
  patchFingerprint,
  branchRank,
  detectBackports
} = require('../lib/backports.js');

// The same change applied on main and on 2.6: identical added lines, different
// hunk offsets, so the fingerprints must still be equal.
const TAP_PATCH_MAIN = [
  '@@ -88,6 +90,7 @@ void BpmTap::tap() {',
  '     const double now = Time::elapsedSeconds();',
  '+    if (now - m_dLastTap < kMinTapGap) return;',
  '     m_dTimes.push_back(now);'
].join('\n');

const TAP_PATCH_26 = [
  '@@ -84,6 +86,8 @@ void BpmTap::tap() {',
  '     const double now = Time::elapsedSeconds();',
  '+    if (now - m_dLastTap < kMinTapGap) return;',
  '+    m_bLastTapWasDouble = false;',
  '     m_dTimes.push_back(now);'
].join('\n');

const UNRELATED_PATCH = [
  '@@ -12,4 +12,5 @@ void SkinLoader::load() {',
  '+    m_pConfig->set(kSkinPath, path);',
  '     m_pWidgets.clear();'
].join('\n');

function pr(number, title, baseRef, extra) {
  return Object.assign(
    {
      number,
      title,
      body: '',
      baseRef,
      isDraft: false,
      files: []
    },
    extra || {}
  );
}

test('normalizeTitle drops backport wording, branch names and references', () => {
  assert.equal(normalizeTitle('[2.6] Backport: Fix double-tap BPM (#14210)'), 'fix double tap bpm');
  assert.equal(normalizeTitle('cherry-pick: Fix double-tap BPM to 2.5'), 'fix double tap bpm');
  assert.equal(normalizeTitle('Fix double-tap BPM (backport of #13904)'), 'fix double tap bpm');
});

test('titleSimilarity compares content words only', () => {
  const same = titleSimilarity('Backport: Fix double-tap BPM (#14210)', 'Fix double-tap BPM');
  assert.ok(same > 0.9, `expected a high similarity, got ${same}`);
  const different = titleSimilarity('Engine buffer cache for 4-deck skins', 'Fix double-tap BPM');
  assert.ok(different < 0.2, `expected a low similarity, got ${different}`);
});

test('extractReferences finds (#N) and plain #N references', () => {
  const found = extractReferences('Backport of #13904 and the follow-up (#14188). Not #0, not a#12.');
  assert.deepEqual([...found].sort((a, b) => a - b), [13904, 14188]);
});

test('patchFingerprint ignores hunk offsets and whitespace', () => {
  const left = patchFingerprint(TAP_PATCH_MAIN);
  const right = patchFingerprint(TAP_PATCH_MAIN.replace('@@ -88,6 +90,7 @@', '@@ -20,6 +22,7 @@').replace('    ', '\t'));
  assert.equal(left, right);
  assert.notEqual(patchFingerprint(TAP_PATCH_MAIN), patchFingerprint(UNRELATED_PATCH));
  assert.equal(patchFingerprint(null), null);
});

test('branchRank puts main newest and orders versions', () => {
  assert.ok(branchRank('main') > branchRank('2.6'));
  assert.ok(branchRank('2.6') > branchRank('2.5'));
  assert.ok(branchRank('2.5') > branchRank('feature-x'));
});

test('a (#N) reference in the body links two PRs across branches', () => {
  const prs = [
    pr(14188, 'Fix double-tap BPM', '2.6', { body: 'Backport of #13904.' }),
    pr(13904, 'Fix double-tap BPM', '2.5')
  ];
  const links = detectBackports(prs);
  assert.equal(links.length, 1);
  assert.equal(links[0].from, 13904);
  assert.equal(links[0].to, 14188);
  assert.equal(links[0].branchFrom, '2.5');
  assert.equal(links[0].branchTo, '2.6');
  assert.ok(links[0].reasons.some((reason) => reason.includes('#13904')));
});

test('a backport title with a reference links main to 2.6', () => {
  const prs = [
    pr(14210, 'Tempo tap: movable window and anti-double-tap filter', 'main', {
      files: [{ filename: 'src/engine/bpm/bpmtap.cpp', patch: TAP_PATCH_MAIN }]
    }),
    pr(14288, '[2.6] Backport: Tempo tap: movable window and anti-double-tap filter (#14210)', '2.6', {
      files: [{ filename: 'src/engine/bpm/bpmtap.cpp', patch: TAP_PATCH_MAIN }]
    })
  ];
  const links = detectBackports(prs);
  assert.equal(links.length, 1);
  assert.equal(links[0].from, 14210);
  assert.equal(links[0].to, 14288);
  assert.ok(links[0].score >= 100);
  assert.equal(links[0].confidence, 'high');
});

test('identical file diffs link PRs even when the titles differ', () => {
  const prs = [
    pr(13904, 'Fix double-tap BPM on Late skin', '2.5', {
      files: [{ filename: 'src/engine/bpm/bpmtap.cpp', patch: TAP_PATCH_26 }]
    }),
    pr(14188, 'Playback glitch when tapping fast', '2.6', {
      files: [{ filename: 'src/engine/bpm/bpmtap.cpp', patch: TAP_PATCH_26 }]
    })
  ];
  const links = detectBackports(prs);
  assert.equal(links.length, 1);
  assert.ok(links[0].reasons.some((reason) => reason.startsWith('identical diff')));
  // Equal branch ranks do not happen here: 2.6 > 2.5, so 2.6 is the source.
  assert.equal(links[0].from, 14188);
  assert.equal(links[0].to, 13904);
});

test('a shared file with a different diff alone is not a backport', () => {
  const prs = [
    pr(14210, 'Tempo tap: movable window', 'main', {
      files: [{ filename: 'src/engine/bpm/bpmtap.cpp', patch: TAP_PATCH_MAIN }]
    }),
    pr(14235, 'Engine buffer cache for 4-deck skins', '2.6', {
      files: [{ filename: 'src/engine/bpm/bpmtap.cpp', patch: UNRELATED_PATCH }]
    })
  ];
  assert.deepEqual(detectBackports(prs), []);
});

test('two PRs on the same branch are never a backport pair', () => {
  const prs = [
    pr(14210, 'Fix double-tap BPM', 'main', { body: 'Follow-up of #14235' }),
    pr(14235, 'Fix double-tap BPM', 'main')
  ];
  assert.deepEqual(detectBackports(prs), []);
});

test('unrelated titles without references or shared diffs stay unlinked', () => {
  const prs = [
    pr(14210, 'Tempo tap improvements', 'main'),
    pr(14301, 'Refactor EngineBuffer signals', '2.6')
  ];
  assert.deepEqual(detectBackports(prs), []);
});

test('a three-step backport chain keeps one link per pair', () => {
  const prs = [
    pr(14210, 'Tempo tap: movable window', 'main', {
      files: [{ filename: 'src/engine/bpm/bpmtap.cpp', patch: TAP_PATCH_MAIN }]
    }),
    pr(14211, 'Backport: Tempo tap movable window (#14210)', '2.6', {
      body: 'Backport of #14210',
      files: [{ filename: 'src/engine/bpm/bpmtap.cpp', patch: TAP_PATCH_MAIN }]
    }),
    pr(14212, 'Backport: Tempo tap movable window to 2.5 (#14210)', '2.5', {
      body: 'Cherry-pick of #14210'
    })
  ];
  const links = detectBackports(prs);
  const pairs = links.map((link) => `${link.from}->${link.to}`).sort();
  assert.deepEqual(pairs, ['14210->14211', '14210->14212']);
});

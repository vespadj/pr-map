'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { parsePatterns, matchesPattern, isIgnored } = require('../lib/ignore.js');

test('parsePatterns splits on spaces and commas and drops duplicates', () => {
  assert.deepEqual(
    parsePatterns('CMakeLists.txt *.cmake, *.lock'),
    ['cmakelists.txt', '*.cmake', '*.lock']
  );
  assert.deepEqual(parsePatterns('  a,,b   a '), ['a', 'b']);
});

test('parsePatterns returns an empty list for empty or missing text', () => {
  assert.deepEqual(parsePatterns(''), []);
  assert.deepEqual(parsePatterns(null), []);
  assert.deepEqual(parsePatterns(undefined), []);
});

test('a plain name matches the file in any folder', () => {
  assert.equal(matchesPattern('CMakeLists.txt', 'CMakeLists.txt'), true);
  assert.equal(matchesPattern('src/CMakeLists.txt', 'CMakeLists.txt'), true);
  assert.equal(matchesPattern('src/CMakeLists.txt.bak', 'CMakeLists.txt'), false);
});

test('matching ignores case', () => {
  assert.equal(matchesPattern('cmakelists.TXT', 'CMakeLists.txt'), true);
});

test('the star wildcard matches any run of characters', () => {
  assert.equal(matchesPattern('foo.cmake', '*.cmake'), true);
  assert.equal(matchesPattern('src/foo.cmake', '*.cmake'), true);
  assert.equal(matchesPattern('foo.cmake.txt', '*.cmake'), false);
});

test('the question mark matches one character', () => {
  assert.equal(matchesPattern('a.cpp', '?.cpp'), true);
  assert.equal(matchesPattern('ab.cpp', '?.cpp'), false);
});

test('a pattern with a slash matches the full path', () => {
  assert.equal(matchesPattern('src/CMakeLists.txt', 'src/*'), true);
  assert.equal(matchesPattern('test/CMakeLists.txt', 'src/*'), false);
  assert.equal(matchesPattern('src/a/b.cpp', 'src/*'), true);
});

test('isIgnored returns true when any pattern matches', () => {
  const patterns = parsePatterns('CMakeLists.txt *.lock');
  assert.equal(isIgnored('CMakeLists.txt', patterns), true);
  assert.equal(isIgnored('yarn.lock', patterns), true);
  assert.equal(isIgnored('src/main.cpp', patterns), false);
});

test('isIgnored returns false with no patterns', () => {
  assert.equal(isIgnored('CMakeLists.txt', []), false);
  assert.equal(isIgnored('CMakeLists.txt', undefined), false);
});

test('regex characters in a pattern are literal', () => {
  assert.equal(matchesPattern('a+b.txt', 'a+b.txt'), true);
  assert.equal(matchesPattern('aab.txt', 'a+b.txt'), false);
  assert.equal(matchesPattern('file(1).txt', 'file(1).txt'), true);
});

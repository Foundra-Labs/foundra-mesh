import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyProgress } from '../lib/policy.mjs';

const reader = { position: 7, digest: 'tag-at-seven' };
const next = { position: 8, digest: 'tag-at-eight' };
const later = { position: 9, digest: 'tag-at-nine' };

test('caught up requires all three positions and tags to agree', () => {
  const genesis = { position: 0, digest: 'initial-tag' };
  assert.equal(classifyProgress(genesis, genesis, genesis), 'caught_up');
  assert.equal(classifyProgress(reader, reader, reader), 'caught_up');
  const fork = { ...reader, digest: 'fork' };
  assert.equal(classifyProgress(fork, reader, reader), 'diverged');
  assert.equal(classifyProgress(reader, fork, reader), 'diverged');
  assert.equal(classifyProgress(reader, reader, fork), 'diverged');
});

test('source ahead with aligned reader and ledger reports lag', () => {
  assert.equal(classifyProgress(next, reader, reader), 'behind');
  assert.equal(classifyProgress(later, reader, reader), 'behind');
  assert.equal(classifyProgress(later, reader, { ...reader, digest: 'fork' }), 'diverged');
});

test('retry requires a single outstanding ledger commit compatible with the source', () => {
  assert.equal(classifyProgress(next, reader, next), 'retry_required');
  assert.equal(classifyProgress(later, reader, next), 'retry_required');
  assert.equal(classifyProgress(next, reader, { ...next, digest: 'fork' }), 'diverged');
  assert.equal(classifyProgress(reader, reader, next), 'diverged');
  assert.equal(classifyProgress(later, reader, later), 'diverged');
});

test('reader ahead of the source or ledger reports divergence', () => {
  assert.equal(classifyProgress(reader, next, next), 'diverged');
  assert.equal(classifyProgress(reader, next, later), 'diverged');
  assert.equal(classifyProgress(later, next, reader), 'diverged');
});

test('invalid checkpoint data fails before classification', () => {
  for (const position of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => classifyProgress({ ...reader, position }, reader, reader), /checkpoint/);
  }
  for (const digest of ['', null, '\ud800']) {
    assert.throws(() => classifyProgress(reader, reader, { ...reader, digest }), /checkpoint/);
  }
  assert.throws(() => classifyProgress(reader, undefined, reader), /checkpoint/);
});

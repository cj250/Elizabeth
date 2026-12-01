const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {
  buildFtsQuery,
  hasIndexableContent,
  isIndexableFile,
  isSensitiveFile,
  isSkippableDirectory
} = require('../lib/file-search');

test('builds a safe FTS query from useful search terms', () => {
  assert.equal(buildFtsQuery('Find my budget report for 2025'), '"budget"* AND "report"* AND "2025"*');
  assert.equal(buildFtsQuery('files please'), '');
  assert.equal(buildFtsQuery('budget"; DELETE FROM files'), '"budget"* AND "delete"*');
});

test('indexes supported files but excludes secrets and protected paths', () => {
  const drive = path.parse(path.resolve('.')).root;
  const root = path.join(drive, 'Users', 'HP', 'Documents');
  assert.equal(isIndexableFile(path.join(root, 'report.pdf'), root), true);
  assert.equal(isIndexableFile(path.join(root, 'archive.zip'), root), true);
  assert.equal(isIndexableFile(path.join(root, '.env'), root), false);
  assert.equal(isIndexableFile(path.join(root, 'private-key.txt'), root), false);
  assert.equal(isIndexableFile(path.join(drive, 'Windows', 'notes.txt'), root), false);
  assert.equal(hasIndexableContent(path.join(root, 'report.pdf')), true);
  assert.equal(hasIndexableContent(path.join(root, 'archive.zip')), false);
  assert.equal(isSensitiveFile('id_ed25519'), true);
});

test('skips dependency and credential directories', () => {
  assert.equal(isSkippableDirectory(path.resolve('project', 'node_modules')), true);
  assert.equal(isSkippableDirectory(path.resolve('project', '.aws')), true);
  assert.equal(isSkippableDirectory(path.resolve('project', 'Documents')), false);
});

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { isInside, isProtectedReadPath, resolveReadablePath, resolveWorkspacePath } = require('../lib/path-safety');

test('allows paths inside the workspace, including the workspace itself', () => {
  const workspace = path.resolve('ElizabethFiles');
  assert.equal(resolveWorkspacePath(workspace, 'notes\\plan.txt'), path.join(workspace, 'notes', 'plan.txt'));
  assert.equal(resolveWorkspacePath(workspace), workspace);
});

test('rejects traversal and sibling paths that share the workspace prefix', () => {
  const workspace = path.resolve('ElizabethFiles');
  assert.throws(() => resolveWorkspacePath(workspace, '..\\outside.txt'), /outside my allowed folder/);
  assert.throws(() => resolveWorkspacePath(workspace, '..\\ElizabethFiles-other\\secret.txt'), /outside my allowed folder/);
  assert.equal(isInside(path.resolve('ElizabethFiles-other'), workspace), false);
});

test('allows ordinary folders and blocks protected system and private folders', () => {
  const drive = path.parse(path.resolve('.')).root;
  const workspace = path.join(drive, 'Users', 'HP', 'ElizabethFiles');
  assert.equal(isProtectedReadPath(path.join(drive, 'Users', 'HP', 'Documents', 'notes.txt')), false);
  assert.equal(isProtectedReadPath(path.join(drive, 'Windows', 'System32')), true);
  assert.equal(isProtectedReadPath(path.join(drive, 'Program Files', 'App')), true);
  assert.equal(isProtectedReadPath(path.join(workspace, '.ssh', 'key.txt')), true);
});

test('rejects a workspace shortcut that resolves into a protected folder', async () => {
  const workspace = path.resolve('ElizabethFiles');
  const protectedPath = path.join(path.parse(workspace).root, 'Windows', 'secret.txt');
  await assert.rejects(
    resolveReadablePath('shortcut.txt', workspace, [], async () => protectedPath),
    /That location is protected/
  );
});

const path = require('path');
const fs = require('fs/promises');

const PROTECTED_DIRECTORY_NAMES = new Set([
  'windows',
  'system32',
  'syswow64',
  'winsxs',
  'program files',
  'program files (x86)',
  'programdata',
  'system volume information',
  '$recycle.bin',
  'recovery',
  'config.msi',
  'appdata',
  'application data',
  'local settings',
  '.ssh'
]);

function isInside(full, root) {
  const relative = path.relative(root, full);
  return relative === '' || (
    relative !== '..' &&
    !relative.startsWith('..' + path.sep) &&
    !path.isAbsolute(relative)
  );
}

function resolveWorkspacePath(workspace, requestedPath = '') {
  const full = path.resolve(workspace, requestedPath);
  if (!isInside(full, workspace)) throw new Error('That path is outside my allowed folder');
  return full;
}

function isProtectedReadPath(full, protectedPaths = []) {
  if (protectedPaths.some(root => isInside(full, root))) return true;
  const drive = path.parse(full).root;
  const segments = path.relative(drive, full).split(path.sep).filter(Boolean);
  return segments.some(segment => PROTECTED_DIRECTORY_NAMES.has(segment.toLowerCase()));
}

async function resolveReadablePath(requestedPath, workspace, protectedPaths = [], realpath = fs.realpath) {
  const full = path.isAbsolute(requestedPath)
    ? path.resolve(requestedPath)
    : resolveWorkspacePath(workspace, requestedPath);
  if (isProtectedReadPath(full, protectedPaths)) throw new Error('That location is protected');

  const canonical = await realpath(full);
  if (isProtectedReadPath(canonical, protectedPaths)) throw new Error('That location is protected');
  return canonical;
}

module.exports = { isInside, isProtectedReadPath, resolveReadablePath, resolveWorkspacePath };

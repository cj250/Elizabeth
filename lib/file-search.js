const path = require('path');
const { isInside, isProtectedReadPath } = require('./path-safety');

const CONTENT_EXTENSIONS = new Set([
  '',
  '.txt', '.md', '.markdown', '.csv', '.tsv', '.json', '.js', '.cjs', '.mjs',
  '.ts', '.tsx', '.jsx', '.html', '.htm', '.css', '.xml', '.yaml', '.yml',
  '.toml', '.ini', '.conf', '.log', '.py', '.java', '.c', '.h', '.cpp',
  '.hpp', '.cs', '.go', '.rs', '.sql', '.sh', '.bat', '.ps1', '.rb', '.php',
  '.swift', '.kt', '.properties', '.rst', '.tex', '.docx', '.pdf', '.xlsx', '.pptx'
]);

const SKIPPED_DIRECTORIES = new Set([
  '.git', '.svn', '.hg', 'node_modules', '.venv', 'venv', '__pycache__',
  'dist', 'build', '.next', '.cache', 'coverage', 'vendor', '.terraform',
  '.aws', '.azure', '.kube', '.gnupg', 'credential', 'credentials',
  'secret', 'secrets', 'password', 'passwords', 'token', 'tokens', 'keys'
]);

const SENSITIVE_FILE_NAMES = new Set(['.npmrc', '.pypirc', '.netrc', 'id_rsa', 'id_ed25519']);
const SENSITIVE_NAME_PARTS = new Set([
  'credential', 'credentials', 'secret', 'secrets', 'password', 'passwords',
  'token', 'tokens', 'private', 'key', 'keys'
]);
const SENSITIVE_FILE_EXTENSIONS = new Set(['.key', '.pem', '.p12', '.pfx', '.kdbx']);
const SEARCH_STOP_WORDS = new Set([
  'find', 'search', 'locate', 'file', 'files', 'document', 'documents',
  'my', 'the', 'a', 'an', 'in', 'on', 'for', 'about', 'with', 'that',
  'containing', 'contains', 'named', 'called', 'please', 'where', 'is',
  'are', 'and', 'or', 'of', 'to', 'from', 'me', 'it'
]);

function isSensitiveFile(name) {
  const lower = name.toLowerCase();
  if (/^\.env(?:\..*)?$/.test(lower) || SENSITIVE_FILE_NAMES.has(lower)) return true;
  const base = lower.replace(/\.[^.]*$/, '');
  const parts = base.split(/[._-]+/);
  return parts.some(part => SENSITIVE_NAME_PARTS.has(part)) ||
    SENSITIVE_FILE_EXTENSIONS.has(path.extname(lower));
}

function isSkippableDirectory(full, protectedPaths = []) {
  return SKIPPED_DIRECTORIES.has(path.basename(full).toLowerCase()) ||
    isProtectedReadPath(full, protectedPaths);
}

function isIndexableFile(full, root, protectedPaths = []) {
  return isInside(full, root) &&
    !isProtectedReadPath(full, protectedPaths) &&
    !isSensitiveFile(path.basename(full));
}

function hasIndexableContent(full) {
  return CONTENT_EXTENSIONS.has(path.extname(full).toLowerCase());
}

function buildFtsQuery(query) {
  const words = query.match(/[\p{L}\p{N}_]+/gu) || [];
  const terms = [...new Set(words.map(word => word.toLowerCase())
    .filter(word => word.length > 1 && !SEARCH_STOP_WORDS.has(word)))].slice(0, 8);
  return terms.map(term => `"${term.replace(/"/g, '""')}"*`).join(' AND ');
}

module.exports = {
  buildFtsQuery,
  hasIndexableContent,
  isIndexableFile,
  isSensitiveFile,
  isSkippableDirectory
};

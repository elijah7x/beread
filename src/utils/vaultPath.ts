export type CopyPathMode = 'relative' | 'absolute';

const WINDOWS_DRIVE_PREFIX = /^[A-Za-z]:[\\/]/;
const ICLOUD_PLACEHOLDER_PATTERN = /^(.*\/)?\.([^/]+)\.icloud$/;

export function toLogicalIcloudPath(placeholderPath: string): string {
  const match = placeholderPath.match(ICLOUD_PLACEHOLDER_PATTERN);
  if (match) {
    return `${match[1] ?? ''}${match[2]}`;
  }
  return placeholderPath;
}

function foldPathSegment(segment: string): string {
  return segment.normalize('NFC').toLowerCase();
}

export function normalizePosixPath(path: string): string {
  if (!path) return '';
  if (WINDOWS_DRIVE_PREFIX.test(path)) {
    return path.replace(/\/+$/, '');
  }
  const isAbsolute = path.startsWith('/');
  const stack: string[] = [];
  for (const seg of path.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (stack.length > 0 && stack[stack.length - 1] !== '..') {
        stack.pop();
      } else if (!isAbsolute) {
        stack.push('..');
      }
    } else {
      stack.push(seg);
    }
  }
  if (isAbsolute) {
    return stack.length === 0 ? '/' : `/${stack.join('/')}`;
  }
  return stack.join('/');
}

function matchVaultPrefix(
  targetPath: string,
  vaultPath: string
): { matched: boolean; relative: string; normalizedTarget: string } {
  const normalizedTarget = normalizePosixPath(targetPath);
  const normalizedVault = normalizePosixPath(vaultPath);
  if (!normalizedTarget || !normalizedVault) {
    return { matched: false, relative: normalizedTarget, normalizedTarget };
  }
  if (normalizedVault === '/') {
    if (normalizedTarget === '/') {
      return { matched: true, relative: '', normalizedTarget };
    }
    if (normalizedTarget.startsWith('/')) {
      return {
        matched: true,
        relative: normalizedTarget.slice(1),
        normalizedTarget,
      };
    }
    return { matched: false, relative: normalizedTarget, normalizedTarget };
  }

  const targetSegs = normalizedTarget.split('/');
  const vaultSegs = normalizedVault.split('/');
  if (targetSegs.length < vaultSegs.length) {
    return { matched: false, relative: normalizedTarget, normalizedTarget };
  }
  for (let i = 0; i < vaultSegs.length; i++) {
    if (foldPathSegment(targetSegs[i]) !== foldPathSegment(vaultSegs[i])) {
      return { matched: false, relative: normalizedTarget, normalizedTarget };
    }
  }
  return {
    matched: true,
    relative: targetSegs.slice(vaultSegs.length).join('/'),
    normalizedTarget,
  };
}

export function isPathWithinVault(targetPath: string, vaultPath: string): boolean {
  return matchVaultPrefix(targetPath, vaultPath).matched;
}

export function toVaultRelativePath(targetPath: string, vaultPath: string): string {
  const normalizedTarget = normalizePosixPath(targetPath);
  if (!normalizedTarget) {
    return '';
  }
  const { matched, relative } = matchVaultPrefix(normalizedTarget, vaultPath);
  return matched ? relative : normalizedTarget;
}

export function toVaultAbsolutePath(targetPath: string, vaultPath: string): string {
  const normalizedTarget = normalizePosixPath(targetPath);
  const normalizedVault = normalizePosixPath(vaultPath);
  if (!normalizedTarget) {
    return normalizedVault;
  }
  if (normalizedTarget.startsWith('/') || WINDOWS_DRIVE_PREFIX.test(normalizedTarget)) {
    return normalizedTarget;
  }
  if (!normalizedVault) {
    return normalizedTarget;
  }
  const joined =
    normalizedVault === '/'
      ? `/${normalizedTarget.replace(/^\/+/, '')}`
      : `${normalizedVault}/${normalizedTarget.replace(/^\/+/, '')}`;
  return normalizePosixPath(joined);
}

export function formatDocumentPath(
  targetPath: string,
  vaultPath: string,
  mode: CopyPathMode
): string {
  return mode === 'relative'
    ? toVaultRelativePath(targetPath, vaultPath)
    : toVaultAbsolutePath(targetPath, vaultPath);
}

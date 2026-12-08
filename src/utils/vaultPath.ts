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

export function normalizePosixPath(path: string): string {
  if (!path) return '';
  const stripped = path.replace(/\/+$/, '');
  return stripped === '' && path.startsWith('/') ? '/' : stripped;
}

export function toVaultRelativePath(targetPath: string, vaultPath: string): string {
  const normalizedTarget = normalizePosixPath(targetPath);
  const normalizedVault = normalizePosixPath(vaultPath);
  if (!normalizedTarget || normalizedTarget === normalizedVault) {
    return '';
  }
  if (normalizedVault === '/') {
    return normalizedTarget.startsWith('/')
      ? normalizedTarget.slice(1)
      : normalizedTarget;
  }
  if (normalizedVault && normalizedTarget.startsWith(`${normalizedVault}/`)) {
    return normalizedTarget.slice(normalizedVault.length + 1);
  }
  return normalizedTarget;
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
  if (normalizedVault === '/') {
    return `/${normalizedTarget.replace(/^\/+/, '')}`;
  }
  return `${normalizedVault}/${normalizedTarget.replace(/^\/+/, '')}`;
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

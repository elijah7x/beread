import { describe, expect, it } from 'vitest';
import {
  formatDocumentPath,
  normalizePosixPath,
  toVaultAbsolutePath,
  toVaultRelativePath,
} from './vaultPath';

describe('normalizePosixPath', () => {
  it('strips trailing slashes while preserving root slash and empty string', () => {
    expect(normalizePosixPath('')).toBe('');
    expect(normalizePosixPath('/')).toBe('/');
    expect(normalizePosixPath('///')).toBe('/');
    expect(normalizePosixPath('/Users/alice/vault/')).toBe('/Users/alice/vault');
    expect(normalizePosixPath('/Users/alice/vault///')).toBe('/Users/alice/vault');
    expect(normalizePosixPath('notes/daily/')).toBe('notes/daily');
    expect(normalizePosixPath('notes/daily/2026.md')).toBe('notes/daily/2026.md');
  });
});

describe('toVaultRelativePath', () => {
  it('strips vault prefix for root-level and nested documents', () => {
    expect(toVaultRelativePath('/vault/note.md', '/vault')).toBe('note.md');
    expect(
      toVaultRelativePath('/vault/notes/daily/2026.md', '/vault')
    ).toBe('notes/daily/2026.md');
  });

  it('handles trailing slashes on vaultPath and targetPath', () => {
    expect(toVaultRelativePath('/vault/notes/a.md/', '/vault/')).toBe('notes/a.md');
    expect(toVaultRelativePath('/vault/notes/', '/vault///')).toBe('notes');
  });

  it('handles vault root edge cases including empty target, equal root, and "/" vault', () => {
    expect(toVaultRelativePath('', '/vault')).toBe('');
    expect(toVaultRelativePath('/vault', '/vault')).toBe('');
    expect(toVaultRelativePath('/vault/', '/vault')).toBe('');
    expect(toVaultRelativePath('/', '/')).toBe('');
    expect(toVaultRelativePath('/notes/a.md', '/')).toBe('notes/a.md');
    expect(toVaultRelativePath('/notes/a.md/', '/')).toBe('notes/a.md');
  });

  it('formats DemoVault paths cleanly', () => {
    expect(toVaultRelativePath('/DemoVault/Welcome.md', '/DemoVault')).toBe(
      'Welcome.md'
    );
    expect(
      toVaultRelativePath('/DemoVault/guides/getting-started.md', '/DemoVault/')
    ).toBe('guides/getting-started.md');
    expect(toVaultRelativePath('/DemoVault', '/DemoVault')).toBe('');
  });

  it('falls back to normalized target when path is outside the vault', () => {
    expect(toVaultRelativePath('/other/doc.md', '/vault')).toBe('/other/doc.md');
    expect(toVaultRelativePath('/vault-sibling/doc.md/', '/vault')).toBe(
      '/vault-sibling/doc.md'
    );
    expect(toVaultRelativePath('notes/doc.md', '')).toBe('notes/doc.md');
  });
});

describe('toVaultAbsolutePath', () => {
  it('joins relative paths with vaultPath without duplicate slashes', () => {
    expect(toVaultAbsolutePath('note.md', '/vault')).toBe('/vault/note.md');
    expect(toVaultAbsolutePath('notes/nested.md/', '/vault/')).toBe(
      '/vault/notes/nested.md'
    );
    expect(toVaultAbsolutePath('notes/nested.md', '/')).toBe('/notes/nested.md');
  });

  it('preserves already absolute POSIX paths and Windows drive paths', () => {
    expect(toVaultAbsolutePath('/vault/notes/nested.md/', '/vault')).toBe(
      '/vault/notes/nested.md'
    );
    expect(toVaultAbsolutePath('/other/external.md', '/vault')).toBe(
      '/other/external.md'
    );
    expect(toVaultAbsolutePath('C:\\vault\\note.md', 'C:\\vault')).toBe(
      'C:\\vault\\note.md'
    );
    expect(toVaultAbsolutePath('D:/vault/note.md/', 'D:/vault')).toBe(
      'D:/vault/note.md'
    );
  });

  it('returns normalizedVault when targetPath is empty and handles DemoVault paths', () => {
    expect(toVaultAbsolutePath('', '/vault/')).toBe('/vault');
    expect(toVaultAbsolutePath('', '/')).toBe('/');
    expect(toVaultAbsolutePath('Welcome.md', '/DemoVault')).toBe(
      '/DemoVault/Welcome.md'
    );
    expect(toVaultAbsolutePath('/DemoVault/Welcome.md', '/DemoVault')).toBe(
      '/DemoVault/Welcome.md'
    );
  });
});

describe('formatDocumentPath', () => {
  it('dispatches to relative or absolute formatting by mode', () => {
    expect(
      formatDocumentPath('/vault/folder/note.md', '/vault', 'relative')
    ).toBe('folder/note.md');
    expect(
      formatDocumentPath('/vault/folder/note.md', '/vault', 'absolute')
    ).toBe('/vault/folder/note.md');
    expect(formatDocumentPath('folder/note.md', '/vault/', 'absolute')).toBe(
      '/vault/folder/note.md'
    );
    expect(formatDocumentPath('/outside/note.md', '/vault', 'relative')).toBe(
      '/outside/note.md'
    );
  });
});

import { describe, expect, it } from 'vitest';
import {
  formatDocumentPath,
  isPathWithinVault,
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

  it('collapses duplicate slashes, dot segments, and parent ".." segments', () => {
    expect(normalizePosixPath('/Users/alice/vault//notes/./a.md')).toBe(
      '/Users/alice/vault/notes/a.md'
    );
    expect(normalizePosixPath('/vault/notes/../a.md')).toBe('/vault/a.md');
    expect(normalizePosixPath('/vault/notes/../../outside.md')).toBe(
      '/outside.md'
    );
    expect(normalizePosixPath('/..')).toBe('/');
    expect(normalizePosixPath('./notes/sub/../a.md')).toBe('notes/a.md');
    expect(normalizePosixPath('a/../../b.md')).toBe('../b.md');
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

  it('matches vault prefix case-insensitively on APFS while preserving relative casing and guarding against ".." traversal', () => {
    expect(
      toVaultRelativePath('/Users/Alice/Vault/Notes/Hello.md', '/users/alice/vault')
    ).toBe('Notes/Hello.md');
    expect(
      toVaultRelativePath('/Users/Alice/VAULT///', '/users/alice/vault/')
    ).toBe('');
    expect(
      toVaultRelativePath(
        '/Users/Alice/Vault/caf\u0065\u0301/Note.md',
        '/users/alice/vault/caf\u00e9/'
      )
    ).toBe('Note.md');

    // ".." segments escaping the vault must NOT be treated as vault-relative
    expect(
      toVaultRelativePath('/vault/notes/../../outside.md', '/vault')
    ).toBe('/outside.md');
    expect(
      toVaultRelativePath('/VAULT/a/../b/note.md/', '/vault/sub/..///')
    ).toBe('b/note.md');
  });
});

describe('isPathWithinVault', () => {
  it('checks containment case-insensitively and safely across trailing slashes and ".." segments', () => {
    expect(
      isPathWithinVault('/Users/Alice/Vault/Notes/a.md', '/users/alice/vault/')
    ).toBe(true);
    expect(
      isPathWithinVault('/Users/Alice/VAULT', '/users/alice/vault///')
    ).toBe(true);
    expect(
      isPathWithinVault('/Users/Alice/Vault/a/../b.md', '/users/alice/vault/sub/..')
    ).toBe(true);
    expect(
      isPathWithinVault('/Users/Alice/Vault/a/../../outside.md', '/Users/Alice/Vault')
    ).toBe(false);
    expect(
      isPathWithinVault('/Users/Alice/Vault-2/a.md', '/Users/Alice/Vault')
    ).toBe(false);
    expect(isPathWithinVault('/notes/a.md', '/')).toBe(true);
    expect(isPathWithinVault('', '/vault')).toBe(false);
    expect(isPathWithinVault('/vault/a.md', '')).toBe(false);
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
    expect(toVaultAbsolutePath('notes/../Welcome.md', '/DemoVault/')).toBe(
      '/DemoVault/Welcome.md'
    );
    expect(toVaultAbsolutePath('../Outside.md', '/Users/alice/Vault')).toBe(
      '/Users/alice/Outside.md'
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

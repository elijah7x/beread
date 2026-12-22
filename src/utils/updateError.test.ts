import { describe, expect, it } from 'vitest';
import { formatUserFacingUpdateError } from './updateError';

describe('formatUserFacingUpdateError', () => {
  it('returns null for null, undefined, and blank inputs', () => {
    expect(formatUserFacingUpdateError(null)).toBeNull();
    expect(formatUserFacingUpdateError(undefined)).toBeNull();
    expect(formatUserFacingUpdateError('')).toBeNull();
    expect(formatUserFacingUpdateError('   \n\t  ')).toBeNull();
    expect(formatUserFacingUpdateError('  ', 'install')).toBeNull();
  });

  it('maps unsaved edits blockers to consumer-friendly message', () => {
    expect(
      formatUserFacingUpdateError('存在未保存的文档更改，无法重启安装', 'install')
    ).toBe('当前存在未保存的文档更改，请保存后再更新');
  });

  it('maps active AI task blockers to consumer-friendly message', () => {
    expect(
      formatUserFacingUpdateError('AI 助手正在运行，请稍后重试', 'install')
    ).toBe('AI 助手正在运行，请等待完成后再更新');
    expect(
      formatUserFacingUpdateError('检测到正在进行的 AI 对话，已取消重启', 'install')
    ).toBe('AI 助手正在运行，请等待完成后再更新');
  });

  it('maps rate limit errors without exposing GitHub API URLs or status codes', () => {
    const raw =
      'GitHub API rate limit exceeded (HTTP 429) at https://api.github.com/repos/example/beread/releases/latest';
    const result = formatUserFacingUpdateError(raw, 'check');
    expect(result).toBe('检查过于频繁，请稍后再试');
    expect(result).not.toContain('https://');
    expect(result).not.toContain('GitHub API');
    expect(result).not.toContain('429');

    expect(formatUserFacingUpdateError('检查更新频率受限')).toBe(
      '检查过于频繁，请稍后再试'
    );
  });

  it('maps missing checksum errors to manual download guidance', () => {
    const raw =
      '该版本缺少有效的 SHA-256 校验值，无法安全安装，请前往发布页手动下载';
    const result = formatUserFacingUpdateError(raw, 'install');
    expect(result).toBe('该版本无法自动安装，请点击“手动下载”获取安装包');
    expect(result).not.toContain('SHA-256');
  });

  it('distinguishes cache directory write errors from app bundle directory permission errors', () => {
    const cacheCases = [
      '创建更新缓存目录失败: Permission denied (os error 13)',
      '创建临时下载文件失败: Permission denied (os error 13)',
      '写入临时更新包失败: No space left on device',
      'Permission denied: /Users/alice/Library/Application Support/BeRead/updates/.tmp-abc',
    ];
    for (const raw of cacheCases) {
      const result = formatUserFacingUpdateError(raw, 'install');
      expect(result).toBe(
        '无法写入更新缓存，请检查当前用户的文件夹写入权限或剩余磁盘空间后重试'
      );
      expect(result).not.toContain('应用程序');
      expect(result).not.toContain('/Users/');
    }

    const appBundleCases = [
      'Permission denied: /Users/alice/Downloads/BeRead.app/Contents/MacOS/BeRead is read-only (不可写)',
      'BeRead 当前位于只读位置或磁盘映像中，请先将 BeRead.app 拖入「应用程序」文件夹后再更新',
      '无法写入应用所在目录 /Volumes/BeRead（Permission denied），请检查权限或前往发布页手动更新',
      '当前目录只读，无权限写入',
    ];
    for (const raw of appBundleCases) {
      const result = formatUserFacingUpdateError(raw, 'install');
      expect(result).toBe(
        '当前应用目录没有写入权限，请将 BeRead 移至“应用程序”文件夹后重试'
      );
      expect(result).not.toContain('/Users/');
      expect(result).not.toContain('/Volumes/');
    }

    expect(formatUserFacingUpdateError('Permission denied', 'install')).toBe(
      '当前缺少必要的写入权限，请检查系统权限设置后重试，或点击“手动下载”获取安装包'
    );
  });

  it('maps dev build and non-.app bundle errors without exposing internal codes or dev jargon', () => {
    const cases = [
      '开发构建不启用应用内更新，请检查更新日志',
      'UPDATE_NOT_ALLOWED: dev edition',
      'NOT_APP_BUNDLE: running from /Users/dev/target/debug/beread',
      '当前并非 .app 应用包，无法执行应用内更新',
    ];
    for (const raw of cases) {
      const checkResult = formatUserFacingUpdateError(raw, 'check');
      expect(checkResult).toBe('当前安装版本暂不支持应用内更新');
      expect(checkResult).not.toContain('开发构建');
      expect(checkResult).not.toContain('/Users/');
      expect(checkResult).not.toContain('请检查更新日志');

      const installResult = formatUserFacingUpdateError(raw, 'install');
      expect(installResult).toBe(
        '当前安装版本暂不支持应用内自动更新，请点击“手动下载”获取安装包'
      );
    }
  });

  it('maps integrity, signature, and archive extraction errors without leaking tool names', () => {
    const cases = [
      'SHA-256 checksum mismatch for BeRead-0.2.0.tar.gz',
      'sha256 校验失败，请检查更新日志',
      'codesign --verify failed with spctl / Gatekeeper rejection for bundle id com.beread.app',
      'Info.plist bundle id mismatch after ditto extraction',
      'hdiutil attach /Users/alice/Library/Caches/BeRead.dmg failed',
      '解压 tar 暂存目录失败，正在回滚签名包',
    ];
    for (const raw of cases) {
      const result = formatUserFacingUpdateError(raw, 'install');
      expect(result).toBe('更新包验证未通过，请稍后重试或点击“手动下载”获取安装包');
      expect(result).not.toContain('SHA-256');
      expect(result).not.toContain('codesign');
      expect(result).not.toContain('hdiutil');
      expect(result).not.toContain('/Users/');
      expect(result).not.toContain('请检查更新日志');
    }
  });

  it('maps network, feed, GitHub, HTTP, and timeout errors without leaking URLs or status codes', () => {
    const cases = [
      'GitHub API returned HTTP 500 from https://api.github.com/repos/beread/releases',
      'reqwest error: connection timed out while fetching https://updates.example.com/latest.json',
      'DNS network connect failed for 静态更新源',
      '无法连接更新源，网络超时 timeout',
    ];
    for (const raw of cases) {
      const result = formatUserFacingUpdateError(raw, 'check');
      expect(result).toBe('无法连接到更新服务，请检查网络后重试');
      expect(result).not.toContain('https://');
      expect(result).not.toContain('HTTP 500');
      expect(result).not.toContain('GitHub API');
    }
  });

  it('uses context-specific fallback messages and never returns raw sensitive strings verbatim', () => {
    const unknownWithSecrets =
      'Unexpected failure at /Users/alice/work/app (https://internal.example.com, HTTP 500, SHA-256, codesign, hdiutil, GitHub API, 开发构建) — 请检查更新日志';

    const checkFallback = formatUserFacingUpdateError(
      '未知错误：更新检查异常，请检查更新日志 /Users/alice/logs/updater.log',
      'check'
    );
    expect(checkFallback).toBe('暂时无法检查更新，请稍后重试');
    expect(checkFallback).not.toContain('/Users/');
    expect(checkFallback).not.toContain('请检查更新日志');

    const installFallback = formatUserFacingUpdateError(
      '未知错误：替换过程意外中断，请检查更新日志',
      'install'
    );
    expect(installFallback).toBe('更新未能完成，请稍后重试');
    expect(installFallback).not.toContain('请检查更新日志');

    // Even when a raw string mixes multiple forbidden fragments, output is sanitized
    const sanitized = formatUserFacingUpdateError(unknownWithSecrets, 'install');
    expect(sanitized).not.toBe(unknownWithSecrets);
    expect(sanitized).not.toContain('https://');
    expect(sanitized).not.toContain('HTTP 500');
    expect(sanitized).not.toContain('SHA-256');
    expect(sanitized).not.toContain('codesign');
    expect(sanitized).not.toContain('hdiutil');
    expect(sanitized).not.toContain('GitHub API');
    expect(sanitized).not.toContain('/Users/');
    expect(sanitized).not.toContain('开发构建');
    expect(sanitized).not.toContain('请检查更新日志');
  });
});

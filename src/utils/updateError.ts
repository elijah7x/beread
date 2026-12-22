import { t } from '../i18n';

export type UpdateErrorContext = 'check' | 'install';

interface UpdateErrorRule {
  pattern: RegExp;
  getMessage: (context: UpdateErrorContext) => string;
}

const UPDATE_ERROR_RULES: readonly UpdateErrorRule[] = [
  {
    pattern: /未保存/,
    getMessage: () =>
      t(
        '当前存在未保存的文档更改，请保存后再更新',
        'There are unsaved document changes. Save them before updating.'
      ),
  },
  {
    pattern: /AI 助手正在运行|正在进行的 AI 对话/,
    getMessage: () =>
      t(
        'AI 助手正在运行，请等待完成后再更新',
        'AI Assistant is currently running. Please wait until it finishes before updating.'
      ),
  },
  {
    pattern: /频率受限|rate\s*limit|(?:^|\D)429(?:\D|$)/i,
    getMessage: () =>
      t(
        '检查过于频繁，请稍后再试',
        'Update checks are too frequent. Please try again later.'
      ),
  },
  {
    pattern: /缺少有效.*sha-?256|前往发布页手动下载/i,
    getMessage: () =>
      t(
        '该版本无法自动安装，请点击“手动下载”获取安装包',
        'This release cannot be installed automatically. Click "Manual Download" to get the installer.'
      ),
  },
  {
    pattern:
      /更新缓存目录|临时下载文件|写入临时更新包|(?:(?:permission|权限|只读|不可写|read-only|no space|磁盘空间)[^\n]*(?:\/caches\/|application\s+support[^\n]*updates|\.tmp-)|(?:\/caches\/|application\s+support[^\n]*updates|\.tmp-)[^\n]*(?:permission|权限|只读|不可写|read-only|no space|磁盘空间))/i,
    getMessage: () =>
      t(
        '无法写入更新缓存，请检查当前用户的文件夹写入权限或剩余磁盘空间后重试',
        'Unable to write to the update cache. Check your folder write permissions or free disk space and try again.'
      ),
  },
  {
    pattern:
      /应用所在目录|应用目录|只读位置|磁盘映像|AppTranslocation|TARGET_NOT_WRITABLE|\/Volumes\/|只读|不可写|read-only/i,
    getMessage: () =>
      t(
        '当前应用目录没有写入权限，请将 BeRead 移至“应用程序”文件夹后重试',
        'The current app folder is not writable. Move BeRead to the Applications folder and try again.'
      ),
  },
  {
    pattern: /权限|permission/i,
    getMessage: () =>
      t(
        '当前缺少必要的写入权限，请检查系统权限设置后重试，或点击“手动下载”获取安装包',
        'Missing required write permissions. Check your system permissions and try again, or click "Manual Download" to get the installer.'
      ),
  },
  {
    pattern: /开发构建|UPDATE_NOT_ALLOWED|NOT_APP_BUNDLE|\.app\s*应用包/i,
    getMessage: (context) =>
      context === 'install'
        ? t(
            '当前安装版本暂不支持应用内自动更新，请点击“手动下载”获取安装包',
            'Automatic in-app updates are not supported for this installation. Click "Manual Download" to get the installer.'
          )
        : t(
            '当前安装版本暂不支持应用内更新',
            'In-app updates are not supported for this installation.'
          ),
  },
  {
    pattern:
      /\bsha-?256\b|校验|签名|\bcodesign\b|\bspctl\b|\bgatekeeper\b|\bbundle[\s_-]?id\b|\binfo\.plist\b|\bhdiutil\b|\bdmg\b|解压|\bditto\b|\btar\b|暂存|回滚/i,
    getMessage: () =>
      t(
        '更新包验证未通过，请稍后重试或点击“手动下载”获取安装包',
        'Update package verification failed. Try again later or click "Manual Download" to get the installer.'
      ),
  },
  {
    pattern:
      /https?:\/\/|\bhttp\b|github|reqwest|timed?\s*out|timeout|network|\bdns\b|connect|静态更新源|更新源|连接|网络/i,
    getMessage: () =>
      t(
        '无法连接到更新服务，请检查网络后重试',
        'Unable to connect to the update service. Check your network connection and try again.'
      ),
  },
];

export function formatUserFacingUpdateError(
  rawError: string | null | undefined,
  context: UpdateErrorContext = 'check'
): string | null {
  const trimmed = rawError?.trim();
  if (!trimmed) return null;

  for (const { pattern, getMessage } of UPDATE_ERROR_RULES) {
    if (pattern.test(trimmed)) {
      return getMessage(context);
    }
  }
  return context === 'install'
    ? t('更新未能完成，请稍后重试', 'The update could not be completed. Please try again later.')
    : t('暂时无法检查更新，请稍后重试', 'Unable to check for updates right now. Please try again later.');
}

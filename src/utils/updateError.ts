export type UpdateErrorContext = 'check' | 'install';

interface UpdateErrorRule {
  pattern: RegExp;
  message: string | Record<UpdateErrorContext, string>;
}

const UPDATE_ERROR_RULES: readonly UpdateErrorRule[] = [
  {
    pattern: /未保存/,
    message: '当前存在未保存的文档更改，请保存后再更新',
  },
  {
    pattern: /AI 助手正在运行|正在进行的 AI 对话/,
    message: 'AI 助手正在运行，请等待完成后再更新',
  },
  {
    pattern: /频率受限|rate\s*limit|(?:^|\D)429(?:\D|$)/i,
    message: '检查过于频繁，请稍后再试',
  },
  {
    pattern: /缺少有效.*sha-?256|前往发布页手动下载/i,
    message: '该版本无法自动安装，请点击“手动下载”获取安装包',
  },
  {
    pattern:
      /更新缓存目录|临时下载文件|写入临时更新包|(?:(?:permission|权限|只读|不可写|read-only|no space|磁盘空间)[^\n]*(?:\/caches\/|application\s+support[^\n]*updates|\.tmp-)|(?:\/caches\/|application\s+support[^\n]*updates|\.tmp-)[^\n]*(?:permission|权限|只读|不可写|read-only|no space|磁盘空间))/i,
    message:
      '无法写入更新缓存，请检查当前用户的文件夹写入权限或剩余磁盘空间后重试',
  },
  {
    pattern:
      /应用所在目录|应用目录|只读位置|磁盘映像|AppTranslocation|TARGET_NOT_WRITABLE|\/Volumes\/|只读|不可写|read-only/i,
    message:
      '当前应用目录没有写入权限，请将 BeRead 移至“应用程序”文件夹后重试',
  },
  {
    pattern: /权限|permission/i,
    message:
      '当前缺少必要的写入权限，请检查系统权限设置后重试，或点击“手动下载”获取安装包',
  },
  {
    pattern: /开发构建|UPDATE_NOT_ALLOWED|NOT_APP_BUNDLE|\.app\s*应用包/i,
    message: {
      check: '当前安装版本暂不支持应用内更新',
      install:
        '当前安装版本暂不支持应用内自动更新，请点击“手动下载”获取安装包',
    },
  },
  {
    pattern:
      /\bsha-?256\b|校验|签名|\bcodesign\b|\bspctl\b|\bgatekeeper\b|\bbundle[\s_-]?id\b|\binfo\.plist\b|\bhdiutil\b|\bdmg\b|解压|\bditto\b|\btar\b|暂存|回滚/i,
    message: '更新包验证未通过，请稍后重试或点击“手动下载”获取安装包',
  },
  {
    pattern:
      /https?:\/\/|\bhttp\b|github|reqwest|timed?\s*out|timeout|network|\bdns\b|connect|静态更新源|更新源|连接|网络/i,
    message: '无法连接到更新服务，请检查网络后重试',
  },
];

const FALLBACK_MESSAGES: Record<UpdateErrorContext, string> = {
  check: '暂时无法检查更新，请稍后重试',
  install: '更新未能完成，请稍后重试',
};

export function formatUserFacingUpdateError(
  rawError: string | null | undefined,
  context: UpdateErrorContext = 'check'
): string | null {
  const trimmed = rawError?.trim();
  if (!trimmed) return null;

  for (const { pattern, message } of UPDATE_ERROR_RULES) {
    if (pattern.test(trimmed)) {
      return typeof message === 'string' ? message : message[context];
    }
  }
  return FALLBACK_MESSAGES[context];
}

export type UpdateErrorContext = 'check' | 'install';

const UNSAVED_EDITS_MESSAGE = '当前存在未保存的文档更改，请保存后再更新';
const AI_RUNNING_MESSAGE = 'AI 助手正在运行，请等待完成后再更新';
const RATE_LIMIT_MESSAGE = '检查过于频繁，请稍后再试';
const MANUAL_DOWNLOAD_MESSAGE =
  '该版本无法自动安装，请点击“手动下载”获取安装包';
const CACHE_PERMISSION_MESSAGE =
  '无法写入更新缓存，请检查当前用户的文件夹写入权限或剩余磁盘空间后重试';
const APP_PERMISSION_MESSAGE =
  '当前应用目录没有写入权限，请将 BeRead 移至“应用程序”文件夹后重试';
const GENERIC_PERMISSION_MESSAGE =
  '当前缺少必要的写入权限，请检查系统权限设置后重试，或点击“手动下载”获取安装包';
const NOT_ALLOWED_CHECK_MESSAGE = '当前安装版本暂不支持应用内更新';
const NOT_ALLOWED_INSTALL_MESSAGE =
  '当前安装版本暂不支持应用内自动更新，请点击“手动下载”获取安装包';
const INTEGRITY_MESSAGE =
  '更新包验证未通过，请稍后重试或点击“手动下载”获取安装包';
const NETWORK_MESSAGE = '无法连接到更新服务，请检查网络后重试';
const CHECK_FALLBACK_MESSAGE = '暂时无法检查更新，请稍后重试';
const INSTALL_FALLBACK_MESSAGE = '更新未能完成，请稍后重试';

const RATE_LIMIT_PATTERN = /频率受限|rate\s*limit|(?:^|\D)429(?:\D|$)/i;
const MANUAL_DOWNLOAD_PATTERN =
  /缺少有效.*sha-?256|前往发布页手动下载/i;
const CACHE_WRITE_PATTERN =
  /更新缓存目录|临时下载文件|写入临时更新包|(?:(?:permission|权限|只读|不可写|read-only|no space|磁盘空间)[^\n]*(?:\/caches\/|application\s+support[^\n]*updates|\.tmp-)|(?:\/caches\/|application\s+support[^\n]*updates|\.tmp-)[^\n]*(?:permission|权限|只读|不可写|read-only|no space|磁盘空间))/i;
const APP_PERMISSION_PATTERN =
  /应用所在目录|应用目录|只读位置|磁盘映像|AppTranslocation|TARGET_NOT_WRITABLE|\/Volumes\/|只读|不可写|read-only/i;
const GENERIC_PERMISSION_PATTERN = /权限|permission/i;
const NOT_ALLOWED_PATTERN =
  /开发构建|UPDATE_NOT_ALLOWED|NOT_APP_BUNDLE|\.app\s*应用包/i;
const INTEGRITY_PATTERN =
  /\bsha-?256\b|校验|签名|\bcodesign\b|\bspctl\b|\bgatekeeper\b|\bbundle[\s_-]?id\b|\binfo\.plist\b|\bhdiutil\b|\bdmg\b|解压|\bditto\b|\btar\b|暂存|回滚/i;
const NETWORK_PATTERN =
  /https?:\/\/|\bhttp\b|github|reqwest|timed?\s*out|timeout|network|\bdns\b|connect|静态更新源|更新源|连接|网络/i;

export function formatUserFacingUpdateError(
  rawError: string | null | undefined,
  context: UpdateErrorContext = 'check'
): string | null {
  if (rawError === null || rawError === undefined) {
    return null;
  }
  const trimmed = rawError.trim();
  if (!trimmed) {
    return null;
  }

  if (trimmed.includes('未保存')) {
    return UNSAVED_EDITS_MESSAGE;
  }

  if (
    trimmed.includes('AI 助手正在运行') ||
    trimmed.includes('正在进行的 AI 对话')
  ) {
    return AI_RUNNING_MESSAGE;
  }

  if (RATE_LIMIT_PATTERN.test(trimmed)) {
    return RATE_LIMIT_MESSAGE;
  }

  if (MANUAL_DOWNLOAD_PATTERN.test(trimmed)) {
    return MANUAL_DOWNLOAD_MESSAGE;
  }

  if (CACHE_WRITE_PATTERN.test(trimmed)) {
    return CACHE_PERMISSION_MESSAGE;
  }

  if (APP_PERMISSION_PATTERN.test(trimmed)) {
    return APP_PERMISSION_MESSAGE;
  }

  if (GENERIC_PERMISSION_PATTERN.test(trimmed)) {
    return GENERIC_PERMISSION_MESSAGE;
  }

  if (NOT_ALLOWED_PATTERN.test(trimmed)) {
    return context === 'install'
      ? NOT_ALLOWED_INSTALL_MESSAGE
      : NOT_ALLOWED_CHECK_MESSAGE;
  }

  if (INTEGRITY_PATTERN.test(trimmed)) {
    return INTEGRITY_MESSAGE;
  }

  if (NETWORK_PATTERN.test(trimmed)) {
    return NETWORK_MESSAGE;
  }

  return context === 'install'
    ? INSTALL_FALLBACK_MESSAGE
    : CHECK_FALLBACK_MESSAGE;
}

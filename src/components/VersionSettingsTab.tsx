import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useAppMetaStore } from '../stores/appMetaStore';
import { useVaultStore } from '../stores/vaultStore';
import { useAgentStore } from '../stores/agentStore';
import type { UpdateChannel } from '../types';
import {
  formatBytes,
  formatCheckTimestamp,
  parseReleaseNotes,
} from '../utils/releaseNotes';
import { formatUserFacingUpdateError } from '../utils/updateError';
import {
  ChevronRightSmallIcon,
  CloseIcon,
  ExternalRevealIcon,
} from './ChromeIcons';
import BeReadAppIcon from './BeReadAppIcon';
import {
  SettingsBadge,
  SettingsBulletList,
  SettingsButton,
  SettingsEmptyState,
  SettingsNotice,
  SettingsPanel,
  SettingsRow,
  SettingsSection,
  SettingsSegmentedSelect,
  SettingsToggle,
} from './SettingsPrimitives';
import '../styles/versionPage.css';

interface VersionSettingsTabProps {
  isOpen?: boolean;
  onUnlockDiagnostics?: () => void;
}

type ReleaseCategoryKey = 'features' | 'fixes' | 'improvements';

/** Tone of the single source-of-truth update status (pill dot + row description). */
type UpdateStatusTone = 'neutral' | 'ok' | 'busy' | 'accent' | 'warn' | 'error';

interface UpdateStatusView {
  /** Short label for the top-right status capsule. */
  pill: string;
  /** Full sentence for the 软件更新 row description. Never identical to `pill`. */
  detail: string;
  tone: UpdateStatusTone;
}

const AUTO_CHECK_STALE_MS = 10 * 60 * 1000;
const AUTO_CHECK_DEFER_MS = 180;
const AUTO_CHECK_COOLDOWN_MS = 60 * 1000;
const RELATIVE_TIME_TICK_MS = 30 * 1000;
const DEV_DIAGNOSTICS_UNLOCK_CLICKS = 5;
const DEV_DIAGNOSTICS_CLICK_WINDOW_MS = 2500;

let lastAutoCheckTriggerAt = 0;
/** The colophon fades in once per app session, not on every tab switch. */
let colophonHasEntered = false;

const PROGRESS_PHASES: ReadonlySet<string> = new Set([
  'preparing',
  'downloading',
  'verifying',
  'staging',
  'handoff',
  'celebrating',
]);

/** Release published but its digest/asset is not live yet (AppUpdateKit `pendingDigest`). */
const PENDING_RELEASE_PATTERN =
  /pending[\s_-]?digest|digest[\s_-]?pending|正在发布|发布中|尚未发布完成/i;

const CHANNEL_META: Record<
  UpdateChannel,
  { label: string; desc: string; rank: number }
> = {
  stable: {
    label: '正式版',
    desc: '仅接收经过完整验证的正式版更新，适合日常主力使用。',
    rank: 0,
  },
  preview: {
    label: '预览版',
    desc: '接收正式版与候选预览版，提前体验接近发布的改进。',
    rank: 1,
  },
  beta: {
    label: '测试版',
    desc: '接收正式版、预览版与早期测试版，最快尝鲜新特性。',
    rank: 2,
  },
};

const CHANNEL_OPTIONS: Array<{ id: UpdateChannel; label: string }> = (
  ['stable', 'preview', 'beta'] as const
).map((id) => ({ id, label: CHANNEL_META[id].label }));

const CHANNEL_FOOTNOTE =
  '渠道按正式版、预览版、测试版递进。预览版用于验证即将进入正式版的改动；测试版发布最快、最不稳定，其中的实验功能可能暂不进入正式版，也可能先进入预览版。无论选择哪个渠道，只要有更新的正式版都会照常升级。';

const RELEASE_CATEGORY_META: ReadonlyArray<[ReleaseCategoryKey, string]> = [
  ['features', '新功能'],
  ['fixes', '问题修复'],
  ['improvements', '优化改进'],
];

function stripVersionPrefix(version: string | null | undefined): string {
  const trimmed = (version ?? '').trim();
  return trimmed[0] === 'v' || trimmed[0] === 'V' ? trimmed.slice(1) : trimmed;
}

function formatVersionLabel(version: string | null | undefined): string {
  const plain = stripVersionPrefix(version);
  return plain ? `v${plain}` : 'v0.1.0';
}

/** Family wording: 「版本 X.Y.Z (build)」, pre-release channels append their name. */
function formatInstalledVersion(
  version: string | null | undefined,
  build: number,
  channel: UpdateChannel
): string {
  const plain = stripVersionPrefix(version) || '0.1.0';
  const buildPart = build > 0 ? ` (${build})` : '';
  const channelPart = channel !== 'stable' ? ` · ${CHANNEL_META[channel].label}` : '';
  return `版本 ${plain}${buildPart}${channelPart}`;
}

function formatReleaseDate(value: string | null | undefined): string | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) return value;
  const d = new Date(parsed);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function parseTimestampMs(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return null;
    return value < 1e12 ? value * 1000 : value;
  }
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

function normalizeProgressPercent(
  phase: string,
  progress: number | null | undefined
): number {
  if (phase === 'celebrating') return 100;
  if (typeof progress === 'number' && Number.isFinite(progress)) {
    const scaled = progress > 0 && progress <= 1 ? progress * 100 : progress;
    return Math.max(0, Math.min(100, Math.round(scaled)));
  }
  if (phase === 'verifying') return 90;
  if (phase === 'staging' || phase === 'handoff') return 95;
  return 0;
}

function extractEntryBulletLines(body: string): string[] {
  const digest = parseReleaseNotes(body);
  const categorized = [
    ...digest.features,
    ...digest.fixes,
    ...digest.improvements,
  ];
  return categorized.length > 0 ? categorized : digest.fallbackLines;
}

export const VersionSettingsTab: React.FC<VersionSettingsTabProps> = ({
  isOpen = true,
  onUnlockDiagnostics,
}) => {
  const updateState = useAppMetaStore((s) => s.updateState);
  const isCheckingUpdate = useAppMetaStore((s) => s.isCheckingUpdate);
  const isInstallingUpdate = useAppMetaStore((s) => s.isInstallingUpdate);
  const updateActionError = useAppMetaStore((s) => s.updateActionError);

  const isDirty = useVaultStore((s) => s.isDirty);
  const hasAnyDirtyTab = useVaultStore((s) => s.hasAnyDirtyTab);
  const hasPendingBlockEdit = useAppMetaStore((s) => s.hasPendingBlockEdit);
  const hasAnyUnsavedEdits = isDirty || hasPendingBlockEdit || hasAnyDirtyTab;
  const isStreaming = useAgentStore((s) => s.isStreaming);

  const [whatsNewExpanded, setWhatsNewExpanded] = useState(false);
  const [selectedCategory, setSelectedCategory] = useState<ReleaseCategoryKey | null>(
    null
  );
  const [changelogOpen, setChangelogOpen] = useState(false);
  const [isColophonEntering] = useState(() => !colophonHasEntered);
  const [relativeNow, setRelativeNow] = useState(() => Date.now());

  useEffect(() => {
    colophonHasEntered = true;
  }, []);

  const versionClickCountRef = useRef(0);
  const versionClickResetTimerRef = useRef<number | null>(null);

  const clearVersionClickTimer = () => {
    if (versionClickResetTimerRef.current !== null) {
      window.clearTimeout(versionClickResetTimerRef.current);
      versionClickResetTimerRef.current = null;
    }
  };

  useEffect(() => {
    if (!isOpen) {
      versionClickCountRef.current = 0;
      clearVersionClickTimer();
    }
    return clearVersionClickTimer;
  }, [isOpen]);

  const handleVersionBadgeClick = () => {
    if (!onUnlockDiagnostics) return;
    clearVersionClickTimer();
    versionClickCountRef.current += 1;
    if (versionClickCountRef.current >= DEV_DIAGNOSTICS_UNLOCK_CLICKS) {
      versionClickCountRef.current = 0;
      onUnlockDiagnostics();
      return;
    }
    versionClickResetTimerRef.current = window.setTimeout(() => {
      versionClickCountRef.current = 0;
      versionClickResetTimerRef.current = null;
    }, DEV_DIAGNOSTICS_CLICK_WINDOW_MS);
  };

  const currentVersion = updateState?.currentVersion || '0.1.0';
  const currentBuild = updateState?.currentBuild ?? 0;
  const runningChannel: UpdateChannel = updateState?.runningChannel ?? 'stable';
  const updateChannel: UpdateChannel = updateState?.updateChannel ?? runningChannel;
  const allowsAppUpdates = Boolean(updateState?.allowsAppUpdates);
  const autoUpdateEnabled = Boolean(updateState?.autoUpdateEnabled);
  const checkStatus = updateState?.checkStatus ?? 'neverChecked';
  const installProgress = updateState?.installProgress;
  const installPhase = installProgress?.phase ?? 'idle';
  const availableUpdate = updateState?.availableUpdate ?? null;
  const rawWhatsNew = updateState?.whatsNew ?? null;
  const whatsNew = rawWhatsNew && !rawWhatsNew.dismissed ? rawWhatsNew : null;
  const changelogEntries = updateState?.changelogEntries ?? [];
  const lastCheckedAt = updateState?.lastCheckedAt ?? null;
  const combinedError =
    updateActionError ||
    updateState?.lastError ||
    (installPhase === 'failed' ? installProgress?.message ?? null : null);
  const userFacingError = formatUserFacingUpdateError(
    combinedError,
    availableUpdate || installPhase === 'failed' ? 'install' : 'check'
  );

  const isChecking = isCheckingUpdate || checkStatus === 'checking';
  const isInProgress = PROGRESS_PHASES.has(installPhase);
  const isChannelSwitchDisabled =
    isInstallingUpdate || (isInProgress && installPhase !== 'celebrating');
  const showBuildOrChannelBadge = runningChannel !== 'stable' || currentBuild > 0;
  const showGraduationNotice =
    CHANNEL_META[runningChannel].rank > CHANNEL_META[updateChannel].rank;
  const expectedStagedId =
    availableUpdate && availableUpdate.build && availableUpdate.build > 0
      ? `${availableUpdate.version}-b${availableUpdate.build}`
      : availableUpdate?.version ?? null;
  const isStaged =
    installPhase === 'ready' ||
    Boolean(
      availableUpdate &&
        updateState?.stagedVersion &&
        (updateState.stagedVersion === expectedStagedId ||
          (!availableUpdate.build &&
            updateState.stagedVersion === availableUpdate.version))
    );

  const blockers = useMemo(() => {
    const reasons: string[] = [];
    if (hasAnyUnsavedEdits) {
      reasons.push('当前存在未保存的文档更改，保存后再重启安装');
    }
    if (isStreaming) {
      reasons.push('AI 助手正在运行，完成后再重启安装');
    }
    return reasons;
  }, [hasAnyUnsavedEdits, isStreaming]);

  const hasBlockers = blockers.length > 0;
  const hasUpdateState = Boolean(updateState);

  // Defer background auto-check off the initial paint frame and deduplicate across tab switches
  useEffect(() => {
    if (!isOpen) return;
    if (!hasUpdateState || !allowsAppUpdates) return;
    if (isChecking || isInProgress) return;

    const now = Date.now();
    if (now - lastAutoCheckTriggerAt < AUTO_CHECK_COOLDOWN_MS) return;

    const lastMs = parseTimestampMs(lastCheckedAt);
    const isStale = lastMs === null || now - lastMs > AUTO_CHECK_STALE_MS;
    if (!isStale) return;

    const timerId = window.setTimeout(() => {
      const triggerAt = Date.now();
      if (triggerAt - lastAutoCheckTriggerAt < AUTO_CHECK_COOLDOWN_MS) return;

      const latest = useAppMetaStore.getState();
      const latestUpdateState = latest.updateState;
      const latestPhase = latestUpdateState?.installProgress?.phase ?? 'idle';
      if (
        !latestUpdateState ||
        !latestUpdateState.allowsAppUpdates ||
        latest.isCheckingUpdate ||
        latestUpdateState.checkStatus === 'checking' ||
        PROGRESS_PHASES.has(latestPhase)
      ) {
        return;
      }

      const latestLastMs = parseTimestampMs(latestUpdateState.lastCheckedAt);
      const stillStale =
        latestLastMs === null || triggerAt - latestLastMs > AUTO_CHECK_STALE_MS;
      if (!stillStale) return;

      lastAutoCheckTriggerAt = triggerAt;
      void latest.checkForUpdates(false);
    }, AUTO_CHECK_DEFER_MS);

    return () => {
      window.clearTimeout(timerId);
    };
  }, [isOpen, hasUpdateState, allowsAppUpdates, isChecking, isInProgress, lastCheckedAt]);

  // Keep 「检查于 N 分钟前」 honest while the page stays open.
  useEffect(() => {
    if (!isOpen || !lastCheckedAt) return;
    setRelativeNow(Date.now());
    const intervalId = window.setInterval(
      () => setRelativeNow(Date.now()),
      RELATIVE_TIME_TICK_MS
    );
    return () => {
      window.clearInterval(intervalId);
    };
  }, [isOpen, lastCheckedAt]);

  useEffect(() => {
    setSelectedCategory(null);
  }, [availableUpdate?.version]);

  const releaseDigest = useMemo(
    () => (availableUpdate?.body ? parseReleaseNotes(availableUpdate.body) : null),
    [availableUpdate?.body]
  );

  const whatsNewRawBody = useMemo(
    () =>
      whatsNew
        ? whatsNew.entries
            .map((entry) => entry.body.trim())
            .filter(Boolean)
            .join('\n\n')
        : '',
    [whatsNew]
  );

  const whatsNewItems = useMemo(
    () => (whatsNewRawBody ? extractEntryBulletLines(whatsNewRawBody) : []),
    [whatsNewRawBody]
  );

  const releaseCategories = useMemo(
    () =>
      releaseDigest
        ? RELEASE_CATEGORY_META.map(([key, label]) => ({
            key,
            label,
            items: releaseDigest[key],
          }))
        : [],
    [releaseDigest]
  );

  const hasCategorizedReleaseItems = releaseCategories.some(
    (cat) => cat.items.length > 0
  );

  const selectedCategoryItems = useMemo(() => {
    if (!selectedCategory) return [];
    return (
      releaseCategories.find((cat) => cat.key === selectedCategory)?.items ?? []
    );
  }, [releaseCategories, selectedCategory]);

  const fallbackReleaseItems = useMemo(() => {
    if (!releaseDigest) return [];
    if (releaseDigest.fallbackLines.length > 0) return releaseDigest.fallbackLines;
    return (availableUpdate?.body ?? '')
      .split(/\r?\n/)
      .map((line) => line.replace(/^[-*•]\s*/, '').trim())
      .filter(Boolean);
  }, [releaseDigest, availableUpdate?.body]);

  const progressPercent = normalizeProgressPercent(
    installPhase,
    installProgress?.fraction
  );
  const isDownloadPhase =
    installPhase === 'preparing' || installPhase === 'downloading';
  const releaseDateText = formatReleaseDate(availableUpdate?.publishedAt);
  const assetSizeText =
    typeof availableUpdate?.assetSize === 'number' && availableUpdate.assetSize > 0
      ? formatBytes(availableUpdate.assetSize)
      : null;
  const lastCheckedText = lastCheckedAt
    ? formatCheckTimestamp(lastCheckedAt, new Date(relativeNow))
    : null;
  const checkedPhrase =
    lastCheckedText === '刚刚' ? '刚刚检查' : lastCheckedText ? `检查于 ${lastCheckedText}` : null;
  const targetVersionText = stripVersionPrefix(
    installProgress?.targetVersion ||
      availableUpdate?.version ||
      updateState?.stagedVersion?.replace(/-b\d+$/, '') ||
      ''
  );
  const installedVersionText = formatInstalledVersion(
    currentVersion,
    currentBuild,
    runningChannel
  );

  const isPendingRelease = Boolean(
    combinedError && PENDING_RELEASE_PATTERN.test(combinedError)
  );
  const isInstallFailure = installPhase === 'failed' || Boolean(availableUpdate);
  const hasFailure =
    installPhase === 'failed' || Boolean(combinedError) || checkStatus === 'failed';
  const canInstall = allowsAppUpdates && !isInProgress;

  // Single status source, aligned with the AppUpdateKit phase → checker state order.
  const status = ((): UpdateStatusView => {
    if (isInProgress) {
      if (isDownloadPhase) {
        return {
          pill: `下载中 ${progressPercent}%`,
          detail: `正在下载更新… ${progressPercent}%`,
          tone: 'busy',
        };
      }
      if (installPhase === 'verifying' || installPhase === 'staging') {
        return { pill: '校验中', detail: '正在校验更新…', tone: 'busy' };
      }
      if (installPhase === 'handoff') {
        return { pill: '安装中', detail: '正在安装更新…', tone: 'busy' };
      }
      return {
        pill: '已更新',
        detail: `已更新到 ${stripVersionPrefix(currentVersion)}`,
        tone: 'ok',
      };
    }
    if (installPhase === 'failed') {
      return {
        pill: '更新失败',
        detail: userFacingError ?? '更新未能完成，请稍后重试',
        tone: 'error',
      };
    }
    if (isStaged) {
      return {
        pill: '可重启更新',
        detail: targetVersionText ? `${targetVersionText} 已就绪` : '新版本已就绪',
        tone: 'accent',
      };
    }
    if (isChecking) {
      return { pill: '检查中…', detail: '正在检查更新源…', tone: 'busy' };
    }
    if (isPendingRelease) {
      return {
        pill: '新版本发布中',
        detail: '新版本正在发布中，请稍后再试',
        tone: 'warn',
      };
    }
    if (hasFailure) {
      return {
        pill: isInstallFailure ? '更新失败' : '检查失败',
        detail:
          userFacingError ??
          (isInstallFailure ? '更新未能完成，请稍后重试' : '暂时无法检查更新，请稍后重试'),
        tone: 'error',
      };
    }
    if (availableUpdate) {
      return {
        pill: '有新版本',
        detail: `发现新版本 ${stripVersionPrefix(availableUpdate.version)}`,
        tone: 'accent',
      };
    }
    if (checkedPhrase || checkStatus === 'upToDate') {
      return {
        pill: '已是最新',
        detail: checkedPhrase ? `已是最新版本 · ${checkedPhrase}` : '已是最新版本',
        tone: 'ok',
      };
    }
    return { pill: '尚未检查', detail: '尚未检查更新', tone: 'neutral' };
  })();

  const installBlockedTitle = hasBlockers ? blockers.join('；') : undefined;
  const handleInstall = () => {
    void useAppMetaStore
      .getState()
      .installAvailableUpdate(hasAnyUnsavedEdits, isStreaming);
  };

  return (
    <SettingsPanel
      title="版本"
      customHeader={
        <div className="beread-colophon-top">
          <div className="beread-colophon-toolbar">
            <div className="beread-version-chrome-pills">
              <div
                className="beread-version-pill is-identity"
                title={installedVersionText}
                onClick={handleVersionBadgeClick}
              >
                <span className="beread-version-pill-icon" aria-hidden="true">
                  <BeReadAppIcon size={16} />
                </span>
                <span className="beread-version-pill-text">
                  {formatVersionLabel(currentVersion)}
                </span>
                {showBuildOrChannelBadge && (
                  <SettingsBadge
                    className={`beread-version-channel-badge is-${runningChannel}`}
                  >
                    {runningChannel !== 'stable' ? CHANNEL_META[runningChannel].label : null}
                    {runningChannel !== 'stable' && currentBuild > 0 ? ' · ' : null}
                    {currentBuild > 0 ? `b${currentBuild}` : null}
                  </SettingsBadge>
                )}
              </div>

              {isInProgress ? (
                <div
                  className="beread-version-progress-pill"
                  role="progressbar"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={progressPercent}
                  aria-label={status.detail}
                >
                  <span
                    className="beread-version-progress-fill"
                    style={{ width: `${progressPercent}%` }}
                  />
                  <span className="beread-version-progress-label">{status.pill}</span>
                </div>
              ) : (isStaged || (availableUpdate && !hasFailure)) && canInstall ? (
                <button
                  type="button"
                  className="beread-version-pill is-action"
                  disabled={hasBlockers || isInstallingUpdate}
                  title={installBlockedTitle ?? status.detail}
                  onClick={handleInstall}
                >
                  {isStaged ? status.pill : '更新并重启'}
                </button>
              ) : (
                <div
                  className={`beread-version-pill is-status${
                    status.tone === 'error' ? ' is-error' : ''
                  }`}
                  title={status.detail}
                >
                  <span
                    className={`beread-colophon-pill-dot is-${status.tone}`}
                    aria-hidden="true"
                  />
                  <span>{status.pill}</span>
                </div>
              )}
            </div>
          </div>

          <header
            className={`beread-colophon${isColophonEntering ? ' is-entering' : ''}`}
            aria-label="关于 BeRead"
          >
            <div className="beread-colophon-mark" aria-hidden="true">
              <BeReadAppIcon size={88} className="beread-colophon-icon" />
            </div>
            <h2 className="beread-colophon-name">BeRead</h2>
            <div className="beread-colophon-ornament" aria-hidden="true">
              <span />
              <span />
              <span />
            </div>
            <p className="beread-colophon-slogan">Written by AI, made to BeRead.</p>
            <p className="beread-colophon-version" onClick={handleVersionBadgeClick}>
              {installedVersionText}
            </p>
          </header>
        </div>
      }
    >
      {whatsNew && (
        <div className="beread-whats-new-banner" role="status">
          <div className="beread-whats-new-top">
            <div className="beread-whats-new-summary">
              <span className="beread-whats-new-dot" aria-hidden="true" />
              <span className="beread-whats-new-title">
                已更新到 {formatVersionLabel(whatsNew.toVersion)}
              </span>
            </div>
            <div className="beread-whats-new-actions">
              {(whatsNewItems.length > 0 || whatsNewRawBody) && (
                <button
                  type="button"
                  className="beread-whats-new-link"
                  onClick={() => setWhatsNewExpanded((v) => !v)}
                  aria-expanded={whatsNewExpanded}
                >
                  {whatsNewExpanded ? '收起内容' : '查看内容'}
                </button>
              )}
              <button
                type="button"
                className="beread-whats-new-close"
                aria-label="关闭更新提示"
                onClick={() => {
                  void useAppMetaStore.getState().dismissWhatsNew();
                }}
              >
                <CloseIcon size={12} />
              </button>
            </div>
          </div>

          {whatsNewExpanded && (
            <div className="beread-whats-new-body">
              {whatsNewItems.length > 0 ? (
                <SettingsBulletList items={whatsNewItems} keyPrefix="whats-new" />
              ) : (
                <p className="beread-whats-new-plain">{whatsNewRawBody}</p>
              )}
            </div>
          )}
        </div>
      )}

      {availableUpdate && (
        <SettingsSection title="发现新版本">
          <div className="beread-release-header">
            <div className="beread-release-header-info">
              <div className="beread-release-title-row">
                <span className="beread-release-version">
                  BeRead {formatVersionLabel(availableUpdate.version)}
                </span>
                {isStaged && (
                  <SettingsBadge className="beread-release-staged-badge">
                    已就绪
                  </SettingsBadge>
                )}
              </div>
              <div className="beread-release-meta">
                {releaseDateText && <span>发布于 {releaseDateText}</span>}
                {assetSizeText && <span>{assetSizeText}</span>}
              </div>
            </div>

            {availableUpdate.releaseUrl && (
              <SettingsButton
                onClick={() => {
                  void useAppMetaStore
                    .getState()
                    .openReleasePage(availableUpdate.releaseUrl);
                }}
              >
                <ExternalRevealIcon size={13} />
                <span>手动下载</span>
              </SettingsButton>
            )}
          </div>

          {hasCategorizedReleaseItems ? (
            <div className="beread-release-body">
              <div className="beread-release-cards-grid">
                {releaseCategories.map((cat) => {
                  const active = selectedCategory === cat.key;
                  return (
                    <button
                      key={cat.key}
                      type="button"
                      disabled={cat.items.length === 0}
                      aria-expanded={active}
                      className={`beread-release-card is-${cat.key}${
                        active ? ' is-active' : ''
                      }`}
                      onClick={() =>
                        setSelectedCategory((prev) =>
                          prev === cat.key ? null : cat.key
                        )
                      }
                    >
                      <span className="beread-release-card-label">
                        {cat.label}
                      </span>
                      <span className="beread-release-card-count">
                        {cat.items.length}
                      </span>
                    </button>
                  );
                })}
              </div>

              {selectedCategory && selectedCategoryItems.length > 0 && (
                <SettingsBulletList
                  items={selectedCategoryItems}
                  keyPrefix={selectedCategory}
                />
              )}
            </div>
          ) : fallbackReleaseItems.length > 0 ? (
            <div className="beread-release-body">
              <SettingsBulletList
                items={fallbackReleaseItems}
                keyPrefix="fallback"
              />
            </div>
          ) : null}

          <SettingsNotice lines={blockers} />
        </SettingsSection>
      )}

      <div className="beread-settings-section">
        <h3 className="beread-settings-section-title">版本信息</h3>
        <div className="beread-settings-card">
          <div className="beread-changelog-disclosure">
            <button
              type="button"
              className="beread-changelog-toggle"
              aria-expanded={changelogOpen}
              onClick={() => setChangelogOpen((v) => !v)}
            >
              <div className="beread-settings-row-info">
                <div className="beread-settings-row-label">更新日志</div>
                <div className="beread-settings-row-desc">
                  {changelogEntries.length > 0
                    ? `共 ${changelogEntries.length} 个版本记录`
                    : '查看版本变更历史'}
                </div>
              </div>
              <span
                className={`beread-changelog-chevron${
                  changelogOpen ? ' is-open' : ''
                }`}
                aria-hidden="true"
              >
                <ChevronRightSmallIcon size={12} />
              </span>
            </button>

            {changelogOpen && (
              <div className="beread-changelog-content">
                {changelogEntries.length === 0 ? (
                  <SettingsEmptyState className="beread-changelog-empty">
                    暂无更新记录
                  </SettingsEmptyState>
                ) : (
                  changelogEntries.map((entry, idx) => {
                    const entryLines = extractEntryBulletLines(entry.body);
                    return (
                      <div
                        key={`${entry.version}-${idx}`}
                        className="beread-changelog-entry"
                      >
                        <div className="beread-changelog-entry-head">
                          <span className="beread-changelog-entry-ver">
                            {formatVersionLabel(entry.version)}
                          </span>
                          {entry.date && (
                            <span className="beread-changelog-entry-date">
                              {entry.date}
                            </span>
                          )}
                        </div>
                        {entryLines.length > 0 ? (
                          <SettingsBulletList
                            items={entryLines}
                            keyPrefix={entry.version}
                          />
                        ) : entry.body ? (
                          <p className="beread-changelog-entry-notes">
                            {entry.body}
                          </p>
                        ) : null}
                      </div>
                    );
                  })
                )}
              </div>
            )}
          </div>

          <SettingsRow
            label="软件更新"
            description={
              <span className={`beread-colophon-status is-${status.tone}`}>
                {status.detail}
              </span>
            }
            extraInfo={
              isInProgress && isDownloadPhase ? (
                <div className="beread-colophon-progress" aria-hidden="true">
                  <span
                    className="beread-colophon-progress-fill"
                    style={{ width: `${progressPercent}%` }}
                  />
                </div>
              ) : null
            }
          >
            {(() => {
              const checkButton = (
                <SettingsButton
                  disabled={isChecking || isInProgress}
                  onClick={() => {
                    void useAppMetaStore.getState().checkForUpdates(true);
                  }}
                >
                  {isChecking ? '检查中…' : '立即检查'}
                </SettingsButton>
              );
              const installLabel = isStaged ? '立即重启' : availableUpdate ? '立即更新' : null;
              if (!installLabel || !canInstall) return checkButton;
              return (
                <span className="beread-colophon-actions">
                  {checkButton}
                  <SettingsButton
                    variant="primary"
                    disabled={hasBlockers || isInstallingUpdate}
                    title={installBlockedTitle}
                    onClick={handleInstall}
                  >
                    {installLabel}
                  </SettingsButton>
                </span>
              );
            })()}
          </SettingsRow>

          <SettingsRow
            alignTop
            label="更新渠道"
            description={CHANNEL_META[updateChannel].desc}
            extraInfo={
              showGraduationNotice ? (
                <div className="beread-channel-graduation-notice" role="status">
                  当前运行 {CHANNEL_META[runningChannel].label} 版本，已选择{' '}
                  {CHANNEL_META[updateChannel].label} 渠道。BeRead 不会降级，将等待该渠道出现更高版本后再平滑切换。
                </div>
              ) : null
            }
          >
            <SettingsSegmentedSelect
              options={CHANNEL_OPTIONS}
              value={updateChannel}
              ariaLabel="更新渠道"
              disabled={isChannelSwitchDisabled}
              onChange={(nextChannel) => {
                if (nextChannel === updateChannel || isChannelSwitchDisabled) return;
                void useAppMetaStore.getState().setUpdateChannel(nextChannel);
              }}
            />
          </SettingsRow>

          <SettingsRow
            label="自动更新"
            description={
              allowsAppUpdates
                ? '定期在后台检查新版本并在有更新时提醒'
                : '当前安装版本暂不支持应用内自动更新'
            }
          >
            <SettingsToggle
              checked={allowsAppUpdates && autoUpdateEnabled}
              ariaLabel="自动更新"
              disabled={!allowsAppUpdates}
              onChange={(nextEnabled) => {
                if (!allowsAppUpdates) return;
                void useAppMetaStore.getState().setAutoUpdateEnabled(nextEnabled);
              }}
            />
          </SettingsRow>
        </div>
        <p className="beread-colophon-footnote">{CHANNEL_FOOTNOTE}</p>
      </div>
    </SettingsPanel>
  );
};

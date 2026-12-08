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

interface VersionSettingsTabProps {
  isOpen?: boolean;
  onUnlockDiagnostics?: () => void;
}

type ReleaseCategoryKey = 'features' | 'fixes' | 'improvements';

const AUTO_CHECK_STALE_MS = 10 * 60 * 1000;
const DEV_DIAGNOSTICS_UNLOCK_CLICKS = 5;
const DEV_DIAGNOSTICS_CLICK_WINDOW_MS = 2500;

const PROGRESS_PHASES = new Set([
  'preparing',
  'downloading',
  'verifying',
  'staging',
  'handoff',
  'celebrating',
]);

const ACTIVE_TRANSFER_PHASES = new Set([
  'preparing',
  'downloading',
  'verifying',
  'staging',
  'handoff',
]);

const CHANNEL_OPTIONS: Array<{ id: UpdateChannel; label: string }> = [
  { id: 'stable', label: 'Stable' },
  { id: 'preview', label: 'Preview' },
  { id: 'beta', label: 'Beta' },
];

function channelIncludes(
  subscription: UpdateChannel,
  candidate: UpdateChannel
): boolean {
  if (subscription === 'beta') return true;
  if (subscription === 'preview') {
    return candidate === 'stable' || candidate === 'preview';
  }
  return candidate === 'stable';
}

function getChannelLabel(channel: UpdateChannel): string {
  switch (channel) {
    case 'beta':
      return 'Beta';
    case 'preview':
      return 'Preview';
    case 'stable':
      return 'Stable';
  }
}

function getChannelDescription(channel: UpdateChannel): string {
  switch (channel) {
    case 'stable':
      return '仅接收经过完整验证的正式版更新，适合日常主力使用。';
    case 'preview':
      return '接收正式版与候选预览版，提前体验接近发布的改进。';
    case 'beta':
      return '接收正式版、预览版与早期测试版，最快尝鲜新特性。';
  }
}

function formatVersionLabel(version: string | null | undefined): string {
  const trimmed = (version ?? '').trim();
  if (!trimmed) return 'v0.1.0';
  return trimmed.startsWith('v') || trimmed.startsWith('V')
    ? `v${trimmed.slice(1)}`
    : `v${trimmed}`;
}

function formatReleaseDate(value: string | null | undefined): string | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) return value;
  const d = new Date(parsed);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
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

function getProgressStageLabel(phase: string): string {
  switch (phase) {
    case 'preparing':
      return '准备中';
    case 'downloading':
      return '下载中';
    case 'verifying':
    case 'staging':
      return '准备安装';
    case 'handoff':
      return '准备重启';
    case 'celebrating':
      return '已更新';
    default:
      return '处理中';
  }
}

function extractEntryBulletLines(body: string): string[] {
  const digest = parseReleaseNotes(body);
  const categorized = [
    ...digest.features,
    ...digest.fixes,
    ...digest.improvements,
  ];
  if (categorized.length > 0) return categorized;
  return digest.fallbackLines;
}

export const VersionSettingsTab: React.FC<VersionSettingsTabProps> = ({
  isOpen = true,
  onUnlockDiagnostics,
}) => {
  const updateState = useAppMetaStore((s) => s.updateState);
  const isCheckingUpdate = useAppMetaStore((s) => s.isCheckingUpdate);
  const isInstallingUpdate = useAppMetaStore((s) => s.isInstallingUpdate);
  const updateActionError = useAppMetaStore((s) => s.updateActionError);
  const checkForUpdates = useAppMetaStore((s) => s.checkForUpdates);
  const installAvailableUpdate = useAppMetaStore((s) => s.installAvailableUpdate);
  const setAutoUpdateEnabled = useAppMetaStore((s) => s.setAutoUpdateEnabled);
  const setUpdateChannel = useAppMetaStore((s) => s.setUpdateChannel);
  const dismissWhatsNew = useAppMetaStore((s) => s.dismissWhatsNew);
  const openReleasePage = useAppMetaStore((s) => s.openReleasePage);

  const isDirty = useVaultStore((s) => s.isDirty);
  const hasAnyDirtyTab = useVaultStore((s) =>
    Object.values(s.tabDocs).some((doc) => Boolean(doc?.isDirty))
  );
  const hasPendingBlockEdit = useAppMetaStore((s) => s.hasPendingBlockEdit);
  const hasAnyUnsavedEdits = isDirty || hasPendingBlockEdit || hasAnyDirtyTab;
  const isStreaming = useAgentStore((s) => s.isStreaming);

  const [whatsNewExpanded, setWhatsNewExpanded] = useState(false);
  const [selectedCategory, setSelectedCategory] = useState<ReleaseCategoryKey | null>(
    null
  );
  const [changelogOpen, setChangelogOpen] = useState(false);

  const autoCheckDoneForOpenRef = useRef(false);
  const versionClickCountRef = useRef(0);
  const versionClickResetTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (!isOpen) {
      versionClickCountRef.current = 0;
      if (versionClickResetTimerRef.current !== null) {
        window.clearTimeout(versionClickResetTimerRef.current);
        versionClickResetTimerRef.current = null;
      }
    }
  }, [isOpen]);

  useEffect(() => {
    return () => {
      if (versionClickResetTimerRef.current !== null) {
        window.clearTimeout(versionClickResetTimerRef.current);
        versionClickResetTimerRef.current = null;
      }
    };
  }, []);

  const handleVersionBadgeClick = () => {
    if (!onUnlockDiagnostics) return;
    if (versionClickResetTimerRef.current !== null) {
      window.clearTimeout(versionClickResetTimerRef.current);
      versionClickResetTimerRef.current = null;
    }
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
  const combinedError = updateActionError || updateState?.lastError || null;
  const userFacingError = formatUserFacingUpdateError(
    combinedError,
    availableUpdate || installPhase === 'failed' ? 'install' : 'check'
  );

  const isChecking = isCheckingUpdate || checkStatus === 'checking';
  const isInProgress = PROGRESS_PHASES.has(installPhase);
  const isChannelSwitchDisabled =
    isInstallingUpdate || ACTIVE_TRANSFER_PHASES.has(installPhase);
  const showBuildOrChannelBadge = runningChannel !== 'stable' || currentBuild > 0;
  const showGraduationNotice = !channelIncludes(updateChannel, runningChannel);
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
  const blockerTooltip = blockers.join('；');

  // Auto-check on mount / open if updates are allowed and stale (>10m) or never checked
  useEffect(() => {
    if (!isOpen) {
      autoCheckDoneForOpenRef.current = false;
      return;
    }
    if (autoCheckDoneForOpenRef.current) return;
    if (!updateState || !allowsAppUpdates) return;
    if (isChecking || isInProgress) return;

    const lastMs = parseTimestampMs(lastCheckedAt);
    const isStale = lastMs === null || Date.now() - lastMs > AUTO_CHECK_STALE_MS;
    autoCheckDoneForOpenRef.current = true;
    if (isStale) {
      void checkForUpdates(false);
    }
  }, [
    isOpen,
    updateState,
    allowsAppUpdates,
    isChecking,
    isInProgress,
    lastCheckedAt,
    checkForUpdates,
  ]);

  // Reset selected release category when availableUpdate changes
  useEffect(() => {
    setSelectedCategory(null);
  }, [availableUpdate?.version]);

  const releaseDigest = useMemo(() => {
    if (!availableUpdate?.body) return null;
    return parseReleaseNotes(availableUpdate.body);
  }, [availableUpdate?.body]);

  const whatsNewRawBody = useMemo(() => {
    if (!whatsNew) return '';
    return whatsNew.entries
      .map((entry) => entry.body.trim())
      .filter(Boolean)
      .join('\n\n');
  }, [whatsNew]);

  const whatsNewItems = useMemo(() => {
    if (!whatsNewRawBody) return [];
    return extractEntryBulletLines(whatsNewRawBody);
  }, [whatsNewRawBody]);

  const releaseCategories = useMemo(() => {
    if (!releaseDigest) return [];
    return [
      {
        key: 'features' as const,
        label: '新功能',
        items: releaseDigest.features,
      },
      {
        key: 'fixes' as const,
        label: '问题修复',
        items: releaseDigest.fixes,
      },
      {
        key: 'improvements' as const,
        label: '优化改进',
        items: releaseDigest.improvements,
      },
    ];
  }, [releaseDigest]);

  const hasCategorizedReleaseItems = releaseCategories.some(
    (cat) => cat.items.length > 0
  );

  const selectedCategoryItems = useMemo(() => {
    if (!selectedCategory) return [];
    const match = releaseCategories.find((cat) => cat.key === selectedCategory);
    return match ? match.items : [];
  }, [releaseCategories, selectedCategory]);

  const fallbackReleaseItems = useMemo(() => {
    if (!releaseDigest) return [];
    if (releaseDigest.fallbackLines.length > 0) {
      return releaseDigest.fallbackLines;
    }
    return (availableUpdate?.body ?? '')
      .split(/\r?\n/)
      .map((line) => line.replace(/^[-*•]\s*/, '').trim())
      .filter(Boolean);
  }, [releaseDigest, availableUpdate?.body]);

  const honestStatusText = useMemo(() => {
    if (isChecking) return '检查中…';
    if (combinedError || checkStatus === 'failed') return '检查失败';
    if (availableUpdate) return `发现新版本 ${formatVersionLabel(availableUpdate.version)}`;
    if (lastCheckedAt || checkStatus === 'upToDate') return '未发现更新';
    return '尚未检查';
  }, [isChecking, combinedError, checkStatus, availableUpdate, lastCheckedAt]);

  const progressPercent = normalizeProgressPercent(
    installPhase,
    installProgress?.fraction
  );
  const progressStageLabel = getProgressStageLabel(installPhase);

  const releaseDateText = formatReleaseDate(availableUpdate?.publishedAt);
  const assetSizeText =
    typeof availableUpdate?.assetSize === 'number' && availableUpdate.assetSize > 0
      ? formatBytes(availableUpdate.assetSize)
      : null;

  const lastCheckedText = lastCheckedAt ? formatCheckTimestamp(lastCheckedAt) : null;

  return (
    <div className="beread-settings-panel" role="tabpanel">
      <div className="beread-version-header">
        <h2 className="beread-settings-page-title">版本</h2>

        <div className="beread-version-chrome-pills">
          <div
            className="beread-version-pill is-identity"
            onClick={handleVersionBadgeClick}
          >
            <span className="beread-version-pill-icon" aria-hidden="true">
              <BeReadAppIcon size={16} />
            </span>
            <span className="beread-version-pill-text">
              {formatVersionLabel(currentVersion)}
            </span>
            {showBuildOrChannelBadge && (
              <span
                className={`beread-version-channel-badge is-${runningChannel}`}
              >
                {runningChannel !== 'stable'
                  ? getChannelLabel(runningChannel)
                  : null}
                {runningChannel !== 'stable' && currentBuild > 0 ? ' · ' : null}
                {currentBuild > 0 ? `b${currentBuild}` : null}
              </span>
            )}
          </div>

          {isInProgress ? (
            <div
              className="beread-version-progress-pill"
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={progressPercent}
              aria-label={`${progressStageLabel} ${progressPercent}%`}
            >
              <span
                className="beread-version-progress-fill"
                style={{ width: `${progressPercent}%` }}
              />
              <span className="beread-version-progress-label">
                {progressStageLabel} {progressPercent}%
              </span>
            </div>
          ) : availableUpdate && allowsAppUpdates ? (
            <button
              type="button"
              className="beread-version-pill is-action"
              disabled={hasBlockers}
              title={hasBlockers ? blockerTooltip : undefined}
              onClick={() => {
                void installAvailableUpdate(hasAnyUnsavedEdits, isStreaming);
              }}
            >
              {isStaged ? '立即重启更新' : '更新并重启'}
            </button>
          ) : (
            <div
              className={`beread-version-pill is-status${
                combinedError || checkStatus === 'failed' ? ' is-error' : ''
              }`}
              title={userFacingError ?? undefined}
            >
              {honestStatusText}
            </div>
          )}
        </div>
      </div>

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
                  void dismissWhatsNew();
                }}
              >
                <CloseIcon size={12} />
              </button>
            </div>
          </div>

          {whatsNewExpanded && (
            <div className="beread-whats-new-body">
              {whatsNewItems.length > 0 ? (
                <ul className="beread-release-detail-list">
                  {whatsNewItems.map((item, idx) => (
                    <li key={`${idx}-${item}`}>{item}</li>
                  ))}
                </ul>
              ) : (
                <p className="beread-whats-new-plain">{whatsNewRawBody}</p>
              )}
            </div>
          )}
        </div>
      )}

      {availableUpdate && (
        <div className="beread-settings-section">
          <h3 className="beread-settings-section-title">发现新版本</h3>
          <div className="beread-settings-card">
            <div className="beread-release-header">
              <div className="beread-release-header-info">
                <div className="beread-release-title-row">
                  <span className="beread-release-version">
                    BeRead {formatVersionLabel(availableUpdate.version)}
                  </span>
                  {isStaged && (
                    <span className="beread-release-staged-badge">已就绪</span>
                  )}
                </div>
                <div className="beread-release-meta">
                  {releaseDateText && <span>发布于 {releaseDateText}</span>}
                  {assetSizeText && <span>{assetSizeText}</span>}
                </div>
              </div>

              {availableUpdate.releaseUrl && (
                <button
                  type="button"
                  className="beread-mac-btn"
                  onClick={() => {
                    void openReleasePage(availableUpdate.releaseUrl);
                  }}
                >
                  <ExternalRevealIcon size={13} />
                  <span>手动下载</span>
                </button>
              )}
            </div>

            {hasCategorizedReleaseItems ? (
              <div className="beread-release-body">
                <div className="beread-release-cards-grid">
                  {releaseCategories.map((cat) => {
                    const active = selectedCategory === cat.key;
                    const disabled = cat.items.length === 0;
                    return (
                      <button
                        key={cat.key}
                        type="button"
                        disabled={disabled}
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
                  <ul className="beread-release-detail-list">
                    {selectedCategoryItems.map((item, idx) => (
                      <li key={`${selectedCategory}-${idx}`}>{item}</li>
                    ))}
                  </ul>
                )}
              </div>
            ) : fallbackReleaseItems.length > 0 ? (
              <div className="beread-release-body">
                <ul className="beread-release-detail-list">
                  {fallbackReleaseItems.map((item, idx) => (
                    <li key={`fallback-${idx}`}>{item}</li>
                  ))}
                </ul>
              </div>
            ) : null}

            {hasBlockers && (
              <div className="beread-blocker-notice" role="status">
                {blockers.map((reason) => (
                  <div key={reason} className="beread-blocker-notice-line">
                    {reason}
                  </div>
                ))}
              </div>
            )}

            {userFacingError && (
              <div className="beread-blocker-notice is-error" role="alert">
                <div className="beread-blocker-notice-line">{userFacingError}</div>
              </div>
            )}
          </div>
        </div>
      )}

      <div className="beread-settings-section">
        <h3 className="beread-settings-section-title">版本信息</h3>
        <div className="beread-settings-card">
          <div className="beread-about-hero">
            <div className="beread-about-app-icon" aria-hidden="true">
              <BeReadAppIcon size={68} />
            </div>
            <h3 className="beread-about-app-name">BeRead</h3>
            <p className="beread-about-version" onClick={handleVersionBadgeClick}>
              版本 {currentVersion}
            </p>
            <p className="beread-about-tagline">Written by AI, made to BeRead.</p>
          </div>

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
                  <div className="beread-changelog-empty">暂无更新记录</div>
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
                          <ul className="beread-release-detail-list">
                            {entryLines.map((line, i) => (
                              <li key={`${entry.version}-${i}`}>{line}</li>
                            ))}
                          </ul>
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

          <div className="beread-settings-row">
            <div className="beread-settings-row-info">
              <div className="beread-settings-row-label">软件更新</div>
              <div className="beread-settings-row-desc">
                {honestStatusText}
                {lastCheckedText ? ` · 上次检查：${lastCheckedText}` : ''}
              </div>
              {!availableUpdate && userFacingError && (
                <div className="beread-settings-row-error">{userFacingError}</div>
              )}
            </div>
            <button
              type="button"
              className="beread-mac-btn"
              disabled={isChecking || isInProgress}
              onClick={() => {
                void checkForUpdates(true);
              }}
            >
              {isChecking ? '检查中…' : '立即检查'}
            </button>
          </div>

          <div className="beread-settings-row is-align-top">
            <div className="beread-settings-row-info">
              <div className="beread-settings-row-label">更新渠道</div>
              <div className="beread-settings-row-desc">
                {getChannelDescription(updateChannel)}
              </div>
              {showGraduationNotice && (
                <div className="beread-channel-graduation-notice" role="status">
                  当前运行 {getChannelLabel(runningChannel)} 版本，已选择{' '}
                  {getChannelLabel(updateChannel)} 渠道。BeRead 不会降级，待有更新的{' '}
                  {getChannelLabel(updateChannel)} 版本发布后将自动平滑切换。
                </div>
              )}
              <div className="beread-channel-footnote">
                版本渠道按 Beta → Preview → Stable 单向演进，同版本不回退。
              </div>
            </div>
            <div
              className="beread-mac-segmented"
              role="radiogroup"
              aria-label="更新渠道"
            >
              {CHANNEL_OPTIONS.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  role="radio"
                  aria-checked={updateChannel === opt.id}
                  disabled={isChannelSwitchDisabled}
                  className={`beread-mac-segmented-btn${
                    updateChannel === opt.id ? ' is-active' : ''
                  }`}
                  onClick={() => {
                    if (updateChannel === opt.id || isChannelSwitchDisabled) return;
                    void setUpdateChannel(opt.id);
                  }}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          <div className="beread-settings-row">
            <div className="beread-settings-row-info">
              <div className="beread-settings-row-label">自动更新</div>
              <div className="beread-settings-row-desc">
                {allowsAppUpdates
                  ? '定期在后台检查新版本并在有更新时提醒'
                  : '当前安装版本暂不支持应用内自动更新'}
              </div>
            </div>
            <button
              type="button"
              className="beread-mac-switch"
              role="switch"
              aria-checked={allowsAppUpdates && autoUpdateEnabled}
              aria-label="自动更新"
              disabled={!allowsAppUpdates}
              onClick={() => {
                if (!allowsAppUpdates) return;
                void setAutoUpdateEnabled(!autoUpdateEnabled);
              }}
            >
              <span className="beread-mac-switch-knob" />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

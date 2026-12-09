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

interface VersionSettingsTabProps {
  isOpen?: boolean;
  onUnlockDiagnostics?: () => void;
}

type ReleaseCategoryKey = 'features' | 'fixes' | 'improvements';

const AUTO_CHECK_STALE_MS = 10 * 60 * 1000;
const AUTO_CHECK_DEFER_MS = 180;
const AUTO_CHECK_COOLDOWN_MS = 60 * 1000;
const DEV_DIAGNOSTICS_UNLOCK_CLICKS = 5;
const DEV_DIAGNOSTICS_CLICK_WINDOW_MS = 2500;

let lastAutoCheckTriggerAt = 0;

const PROGRESS_STAGE_LABELS: Record<string, string> = {
  preparing: '准备中',
  downloading: '下载中',
  verifying: '准备安装',
  staging: '准备安装',
  handoff: '准备重启',
  celebrating: '已更新',
};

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

const RELEASE_CATEGORY_META: ReadonlyArray<[ReleaseCategoryKey, string]> = [
  ['features', '新功能'],
  ['fixes', '问题修复'],
  ['improvements', '优化改进'],
];

function formatVersionLabel(version: string | null | undefined): string {
  const trimmed = (version ?? '').trim();
  if (!trimmed) return 'v0.1.0';
  return trimmed[0] === 'v' || trimmed[0] === 'V'
    ? `v${trimmed.slice(1)}`
    : `v${trimmed}`;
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
  const combinedError = updateActionError || updateState?.lastError || null;
  const userFacingError = formatUserFacingUpdateError(
    combinedError,
    availableUpdate || installPhase === 'failed' ? 'install' : 'check'
  );

  const isChecking = isCheckingUpdate || checkStatus === 'checking';
  const isInProgress = installPhase in PROGRESS_STAGE_LABELS;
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
        latestPhase in PROGRESS_STAGE_LABELS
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

  const honestStatusText = isChecking
    ? '检查中…'
    : combinedError || checkStatus === 'failed'
      ? '检查失败'
      : availableUpdate
        ? `发现新版本 ${formatVersionLabel(availableUpdate.version)}`
        : lastCheckedAt || checkStatus === 'upToDate'
          ? '未发现更新'
          : '尚未检查';

  const progressPercent = normalizeProgressPercent(
    installPhase,
    installProgress?.fraction
  );
  const progressStageLabel = PROGRESS_STAGE_LABELS[installPhase] ?? '处理中';
  const releaseDateText = formatReleaseDate(availableUpdate?.publishedAt);
  const assetSizeText =
    typeof availableUpdate?.assetSize === 'number' && availableUpdate.assetSize > 0
      ? formatBytes(availableUpdate.assetSize)
      : null;
  const lastCheckedText = lastCheckedAt ? formatCheckTimestamp(lastCheckedAt) : null;

  return (
    <SettingsPanel
      title="版本"
      headerExtra={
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
              title={hasBlockers ? blockers.join('；') : undefined}
              onClick={() => {
                void useAppMetaStore
                  .getState()
                  .installAvailableUpdate(hasAnyUnsavedEdits, isStreaming);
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
          <SettingsNotice tone="error" lines={userFacingError} />
        </SettingsSection>
      )}

      <SettingsSection title="版本信息">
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
          description={`${honestStatusText}${lastCheckedText ? ` · 上次检查：${lastCheckedText}` : ''}`}
          extraInfo={
            !availableUpdate && userFacingError ? (
              <div className="beread-settings-row-error">{userFacingError}</div>
            ) : null
          }
        >
          <SettingsButton
            disabled={isChecking || isInProgress}
            onClick={() => {
              void useAppMetaStore.getState().checkForUpdates(true);
            }}
          >
            {isChecking ? '检查中…' : '立即检查'}
          </SettingsButton>
        </SettingsRow>

        <SettingsRow
          alignTop
          label="更新渠道"
          description={CHANNEL_META[updateChannel].desc}
          extraInfo={
            <>
              {showGraduationNotice && (
                <div className="beread-channel-graduation-notice" role="status">
                  当前运行 {CHANNEL_META[runningChannel].label} 版本，已选择{' '}
                  {CHANNEL_META[updateChannel].label} 渠道。BeRead 不会降级，待有更新的{' '}
                  {CHANNEL_META[updateChannel].label} 版本发布后将自动平滑切换。
                </div>
              )}
              <div className="beread-channel-footnote">
                版本渠道按 测试版 → 预览版 → 正式版 单向演进，同版本不回退。
              </div>
            </>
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
      </SettingsSection>
    </SettingsPanel>
  );
};

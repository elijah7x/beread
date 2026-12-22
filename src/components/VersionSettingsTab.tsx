import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import licenseText from '../../LICENSE?raw';
import { t as translate, useI18n } from '../i18n';
import { useAppMetaStore } from '../stores/appMetaStore';
import { useVaultStore } from '../stores/vaultStore';
import { useAgentStore } from '../stores/agentStore';
import type { UpdateChannel } from '../types';
import {
  formatBytes,
  formatCheckTimestamp,
  parseReleaseNotes,
  type ReleaseNotesDigest,
} from '../utils/releaseNotes';
import { formatUserFacingUpdateError } from '../utils/updateError';
import {
  CheckmarkIcon,
  ChevronRightSmallIcon,
  CloseIcon,
  SyncIcon,
} from './ChromeIcons';
import {
  ColophonTotem,
  HushwoodMaskIcon,
} from './HushwoodStudioTab';
import {
  SettingsPanel,
  SettingsSegmentedSelect,
  SettingsToggle,
} from './SettingsPrimitives';
import totemBeReadMono from '../assets/hushwood-brand/family-totem-beread.svg';
import totemBeReadColor from '../assets/hushwood-brand/family-totem-beread-color.svg';
import hushwoodCircleGoSvg from '../assets/hushwood-brand/hushwood-circle-go.svg';
import '../styles/versionPage.css';

interface VersionSettingsTabProps {
  isOpen?: boolean;
  onUnlockDiagnostics?: () => void;
}

type ReleaseCategoryKey = 'features' | 'fixes' | 'improvements';
type NotesViewMode = 'incoming' | 'installed';

const GITHUB_RELEASES_URL = 'https://github.com/elijah7x/beread/releases';

const AUTO_CHECK_STALE_MS = 10 * 60 * 1000;
const AUTO_CHECK_DEFER_MS = 180;
const AUTO_CHECK_COOLDOWN_MS = 60 * 1000;
const RELATIVE_TIME_TICK_MS = 30 * 1000;
const DEV_DIAGNOSTICS_UNLOCK_CLICKS = 5;
const DEV_DIAGNOSTICS_CLICK_WINDOW_MS = 2500;

let lastAutoCheckTriggerAt = 0;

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
  { readonly label: string; readonly desc: string; readonly rank: number }
> = {
  stable: {
    get label() {
      return translate('正式版', 'Stable');
    },
    get desc() {
      return translate(
        '仅接收经过完整验证的正式版更新，适合日常主力使用。',
        'Receive only fully verified Stable updates, recommended for everyday use.'
      );
    },
    rank: 0,
  },
  preview: {
    get label() {
      return translate('预览版', 'Preview');
    },
    get desc() {
      return translate(
        '接收正式版与候选预览版，提前体验接近发布的改进。',
        'Receive Stable and release-candidate Preview updates to try upcoming refinements early.'
      );
    },
    rank: 1,
  },
  beta: {
    get label() {
      return translate('测试版', 'Beta');
    },
    get desc() {
      return translate(
        '接收正式版、预览版与早期测试版，最快尝鲜新特性。',
        'Receive Stable, Preview, and early Beta builds for the fastest access to new features.'
      );
    },
    rank: 2,
  },
};

const RELEASE_CATEGORY_META: ReadonlyArray<{
  key: ReleaseCategoryKey;
  readonly label: string;
  formatCount: (count: number) => string;
  color: string;
}> = [
  {
    key: 'features',
    get label() {
      return translate('新功能', 'New Features');
    },
    formatCount: (count) =>
      translate(
        '{count} 项新功能',
        count === 1 ? '{count} new feature' : '{count} new features',
        { count }
      ),
    color: '#1770D9',
  },
  {
    key: 'fixes',
    get label() {
      return translate('问题修复', 'Bug Fixes');
    },
    formatCount: (count) =>
      translate(
        '{count} 项修复',
        count === 1 ? '{count} fix' : '{count} fixes',
        { count }
      ),
    color: '#E64D3D',
  },
  {
    key: 'improvements',
    get label() {
      return translate('优化改进', 'Improvements');
    },
    formatCount: (count) =>
      translate(
        '{count} 项优化',
        count === 1 ? '{count} improvement' : '{count} improvements',
        { count }
      ),
    color: '#6E3AB8',
  },
];

function stripVersionPrefix(version: string | null | undefined): string {
  const trimmed = (version ?? '').trim();
  return trimmed[0] === 'v' || trimmed[0] === 'V' ? trimmed.slice(1) : trimmed;
}

function formatInstalledVersion(
  version: string | null | undefined,
  build: number,
  channel: UpdateChannel
): string {
  const plain = stripVersionPrefix(version) || '0.1.0';
  const buildPart = build > 0 ? ` (${build})` : '';
  const channelPart = channel !== 'stable' ? ` · ${CHANNEL_META[channel].label}` : '';
  return translate('版本 {detail}', 'Version {detail}', {
    detail: `${plain}${buildPart}${channelPart}`,
  });
}

function formatReleaseDate(value: string | null | undefined): string | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) return value;
  const d = new Date(parsed);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(
    d.getDate()
  ).padStart(2, '0')}`;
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

function summarizeDigest(
  digest: ReleaseNotesDigest | null,
  versionSpanCount = 0
): string {
  const parts: string[] = [];
  if (versionSpanCount > 1) {
    parts.push(
      translate('{count} 个版本', '{count} versions', {
        count: versionSpanCount,
      })
    );
  }
  if (digest) {
    for (const meta of RELEASE_CATEGORY_META) {
      const count = digest[meta.key].length;
      if (count > 0) {
        parts.push(meta.formatCount(count));
      }
    }
    if (parts.length === 0 && digest.fallbackLines.length > 0) {
      const count = digest.fallbackLines.length;
      parts.push(
        translate(
          '{count} 条变更',
          count === 1 ? '{count} change' : '{count} changes',
          { count }
        )
      );
    }
  }
  return parts.join(' · ');
}

function extractFallbackItems(
  digest: ReleaseNotesDigest | null,
  rawBody: string
): string[] {
  if (digest && digest.fallbackLines.length > 0) {
    return digest.fallbackLines;
  }
  return rawBody
    .split(/\r?\n/)
    .map((line) => line.replace(/^[-*•]\s*/, '').trim())
    .filter(Boolean);
}

interface ColophonMistDisclosureTrayProps {
  title: string;
  summary?: string;
  expanded: boolean;
  onToggle: () => void;
  children: React.ReactNode;
}

const ColophonMistDisclosureTray: React.FC<ColophonMistDisclosureTrayProps> = ({
  title,
  summary,
  expanded,
  onToggle,
  children,
}) => {
  const handleKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    if (e.key === 'ArrowRight' && !expanded) {
      e.preventDefault();
      onToggle();
    } else if (e.key === 'ArrowLeft' && expanded) {
      e.preventDefault();
      onToggle();
    }
  };

  return (
    <section className={`beread-mist-tray${expanded ? ' is-open' : ''}`}>
      <button
        type="button"
        className="beread-mist-tray-header"
        aria-expanded={expanded}
        onClick={onToggle}
        onKeyDown={handleKeyDown}
      >
        <span className="beread-mist-tray-title">{title}</span>
        <span className="beread-mist-tray-trailing">
          {summary ? (
            <span className="beread-mist-tray-summary">{summary}</span>
          ) : null}
          <span
            className={`beread-mist-tray-chevron${expanded ? ' is-open' : ''}`}
            aria-hidden="true"
          >
            <ChevronRightSmallIcon size={13} />
          </span>
        </span>
      </button>

      <div
        className={`beread-mist-tray-collapse${expanded ? ' is-open' : ''}`}
        aria-hidden={!expanded}
      >
        <div className="beread-mist-tray-collapse-inner">
          <div className="beread-mist-tray-body">{children}</div>
        </div>
      </div>
    </section>
  );
};

interface ReleaseNotesStreamProps {
  digest: ReleaseNotesDigest | null;
  rawBody: string;
  selectedCategory: ReleaseCategoryKey | null;
  onSelectCategory: (next: ReleaseCategoryKey | null) => void;
}

const ReleaseNotesStream: React.FC<ReleaseNotesStreamProps> = ({
  digest,
  rawBody,
  selectedCategory,
  onSelectCategory,
}) => {
  const { t, resolvedLocale } = useI18n();
  const populatedCategories = useMemo(() => {
    if (!digest) return [];
    return RELEASE_CATEGORY_META.map((meta) => ({
      key: meta.key,
      label: meta.label,
      color: meta.color,
      items: digest[meta.key],
    })).filter((cat) => cat.items.length > 0);
  }, [digest, resolvedLocale]);

  const showFilterBar = populatedCategories.length >= 2;
  const effectiveCategory =
    selectedCategory &&
    populatedCategories.some((cat) => cat.key === selectedCategory)
      ? selectedCategory
      : null;

  const visibleCategories = effectiveCategory
    ? populatedCategories.filter((cat) => cat.key === effectiveCategory)
    : populatedCategories;

  if (populatedCategories.length > 0) {
    return (
      <div className="beread-notes-stream">
        {showFilterBar && (
          <div
            className="beread-notes-filter-bar"
            role="tablist"
            aria-label={t('变更分类筛选', 'Filter release notes by category')}
          >
            <button
              type="button"
              role="tab"
              aria-selected={effectiveCategory === null}
              className={`beread-notes-filter-tab${
                effectiveCategory === null ? ' is-active' : ''
              }`}
              onClick={() => onSelectCategory(null)}
            >
              <span>{t('全部', 'All')}</span>
            </button>
            {populatedCategories.map((cat) => {
              const active = effectiveCategory === cat.key;
              return (
                <button
                  key={cat.key}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  className={`beread-notes-filter-tab${active ? ' is-active' : ''}`}
                  onClick={() => onSelectCategory(cat.key)}
                >
                  <span>{cat.label}</span>
                  <span className="beread-notes-filter-count">{cat.items.length}</span>
                </button>
              );
            })}
          </div>
        )}

        <div className="beread-notes-sections">
          {visibleCategories.map((cat) => {
            const showHeading = effectiveCategory === null;
            return (
              <div key={cat.key} className="beread-notes-group">
                {showHeading && (
                  <div className="beread-notes-group-head">
                    <span
                      className="beread-notes-cat-dot"
                      style={{ backgroundColor: cat.color }}
                      aria-hidden="true"
                    />
                    <span className="beread-notes-group-title">{cat.label}</span>
                  </div>
                )}
                <ul
                  className={`beread-notes-list${
                    showHeading ? ' is-indented' : ' is-flat'
                  }`}
                >
                  {cat.items.map((item, idx) => (
                    <li key={`${cat.key}-${idx}`} className="beread-notes-item">
                      <span
                        className={
                          showHeading
                            ? 'beread-notes-bullet-neutral'
                            : 'beread-notes-bullet-colored'
                        }
                        style={showHeading ? undefined : { backgroundColor: cat.color }}
                        aria-hidden="true"
                      />
                      <span className="beread-notes-item-text">{item}</span>
                    </li>
                  ))}
                </ul>
              </div>
            );
          })}
        </div>
      </div>
    );
  }

  const fallbackLines = extractFallbackItems(digest, rawBody);
  if (fallbackLines.length === 0) {
    return (
      <p className="beread-notes-empty">
        {t(
          '暂无本地发行说明，可前往 GitHub 查看全部版本历史。',
          'No local release notes available. Visit GitHub to view the full release history.'
        )}
      </p>
    );
  }

  return (
    <div className="beread-notes-stream">
      <ul className="beread-notes-list is-flat">
        {fallbackLines.map((line, idx) => (
          <li key={`fallback-${idx}`} className="beread-notes-item">
            <span className="beread-notes-bullet-neutral" aria-hidden="true" />
            <span className="beread-notes-item-text">{line}</span>
          </li>
        ))}
      </ul>
    </div>
  );
};

export const VersionSettingsTab: React.FC<VersionSettingsTabProps> = ({
  isOpen = true,
  onUnlockDiagnostics,
}) => {
  const { t, resolvedLocale } = useI18n();
  const preferReleaseLang = resolvedLocale === 'en-US' ? 'en' : 'zh';

  const updateState = useAppMetaStore((s) => s.updateState);
  const isCheckingUpdate = useAppMetaStore((s) => s.isCheckingUpdate);
  const isInstallingUpdate = useAppMetaStore((s) => s.isInstallingUpdate);
  const updateActionError = useAppMetaStore((s) => s.updateActionError);

  const isDirty = useVaultStore((s) => s.isDirty);
  const hasAnyDirtyTab = useVaultStore((s) => s.hasAnyDirtyTab);
  const hasPendingBlockEdit = useAppMetaStore((s) => s.hasPendingBlockEdit);
  const hasAnyUnsavedEdits = isDirty || hasPendingBlockEdit || hasAnyDirtyTab;
  const isStreaming = useAgentStore((s) => s.isStreaming);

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

  const channelOptions = useMemo<Array<{ id: UpdateChannel; label: string }>>(
    () =>
      (['stable', 'preview', 'beta'] as const).map((id) => ({
        id,
        label: CHANNEL_META[id].label,
      })),
    [resolvedLocale]
  );

  const channelFootnote = t(
    '渠道按正式版、预览版、测试版递进。预览版用于验证即将进入正式版的改动；测试版发布最快、最不稳定，其中的实验功能可能暂不进入正式版，也可能先进入预览版。无论选择哪个渠道，只要有更新的正式版都会照常升级。',
    'Channels progress from Stable to Preview to Beta. Preview validates changes approaching Stable; Beta ships fastest and is least stable, with experimental features that may pause before reaching Preview or Stable. Regardless of channel, any newer Stable release always upgrades normally.'
  );

  const hasAutoExpandReason = Boolean(availableUpdate || whatsNew);
  const [notesExpanded, setNotesExpanded] = useState<boolean>(hasAutoExpandReason);
  const [notesViewMode, setNotesViewMode] = useState<NotesViewMode>(
    availableUpdate ? 'incoming' : 'installed'
  );
  const [selectedCategory, setSelectedCategory] = useState<ReleaseCategoryKey | null>(
    null
  );
  const [showEarlierChangelog, setShowEarlierChangelog] = useState(false);
  const [prefsExpanded, setPrefsExpanded] = useState(false);
  const [creditsExpanded, setCreditsExpanded] = useState(false);
  const [licenseModalOpen, setLicenseModalOpen] = useState(false);
  const [relativeNow, setRelativeNow] = useState(() => Date.now());

  const versionClickCountRef = useRef(0);
  const versionClickResetTimerRef = useRef<number | null>(null);
  const prevAvailableVersionRef = useRef<string | null>(
    availableUpdate?.version ?? null
  );
  const prevWhatsNewVersionRef = useRef<string | null>(
    whatsNew?.toVersion ?? null
  );
  const wasOpenRef = useRef<boolean>(isOpen);
  const shouldDismissWhatsNewOnLeaveRef = useRef<boolean>(false);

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
      setLicenseModalOpen(false);
    }
    return clearVersionClickTimer;
  }, [isOpen]);

  // Auto-expand 2A when an available update or unread whatsNew appears
  useEffect(() => {
    const nextAvail = availableUpdate?.version ?? null;
    const nextWhatsNew = whatsNew?.toVersion ?? null;

    if (nextAvail && nextAvail !== prevAvailableVersionRef.current) {
      setNotesViewMode('incoming');
      setNotesExpanded(true);
      setSelectedCategory(null);
    } else if (!nextAvail && prevAvailableVersionRef.current) {
      setNotesViewMode('installed');
      setSelectedCategory(null);
    }

    if (nextWhatsNew && nextWhatsNew !== prevWhatsNewVersionRef.current) {
      if (!nextAvail) {
        setNotesViewMode('installed');
      }
      setNotesExpanded(true);
      setSelectedCategory(null);
    }

    prevAvailableVersionRef.current = nextAvail;
    prevWhatsNewVersionRef.current = nextWhatsNew;
  }, [availableUpdate?.version, whatsNew?.toVersion]);

  // Escape closes the in-app LICENSE modal without closing Settings
  useEffect(() => {
    if (!licenseModalOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setLicenseModalOpen(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [licenseModalOpen]);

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
      reasons.push(
        t(
          '当前存在未保存的文档更改，保存后再重启安装',
          'Unsaved document changes detected. Save them before restarting to install.'
        )
      );
    }
    if (isStreaming) {
      reasons.push(
        t(
          'AI 助手正在运行，完成后再重启安装',
          'AI Assistant is running. Wait until it finishes before restarting to install.'
        )
      );
    }
    return reasons;
  }, [hasAnyUnsavedEdits, isStreaming, resolvedLocale, t]);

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

  // Keep relative check time honest while the page stays open.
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

  const incomingDigest = useMemo(
    () =>
      availableUpdate?.body
        ? parseReleaseNotes(availableUpdate.body, preferReleaseLang)
        : null,
    [availableUpdate?.body, preferReleaseLang]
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

  const whatsNewDigest = useMemo(
    () =>
      whatsNewRawBody
        ? parseReleaseNotes(whatsNewRawBody, preferReleaseLang)
        : null,
    [whatsNewRawBody, preferReleaseLang]
  );

  const latestChangelogEntry = changelogEntries[0] ?? null;
  const earlierChangelogEntries = useMemo(
    () => changelogEntries.slice(1),
    [changelogEntries]
  );
  const latestChangelogDigest = useMemo(
    () =>
      latestChangelogEntry?.body
        ? parseReleaseNotes(latestChangelogEntry.body, preferReleaseLang)
        : null,
    [latestChangelogEntry?.body, preferReleaseLang]
  );

  const activeNotesMode: NotesViewMode =
    availableUpdate && notesViewMode === 'incoming' ? 'incoming' : 'installed';

  const viewingUnreadInstalledNotes = Boolean(
    isOpen && whatsNew && notesExpanded && activeNotesMode === 'installed'
  );

  // Sync ref while mounted so both closing Settings and switching away from the tab
  // (which unmounts VersionSettingsTab) mark unread installed notes as read — and only
  // when installed notes were actually being viewed rather than incoming update notes.
  useEffect(() => {
    if (
      wasOpenRef.current &&
      !isOpen &&
      shouldDismissWhatsNewOnLeaveRef.current
    ) {
      shouldDismissWhatsNewOnLeaveRef.current = false;
      void useAppMetaStore.getState().dismissWhatsNew();
    }
    wasOpenRef.current = isOpen;
    shouldDismissWhatsNewOnLeaveRef.current = viewingUnreadInstalledNotes;
  }, [isOpen, viewingUnreadInstalledNotes]);

  useEffect(() => {
    return () => {
      if (shouldDismissWhatsNewOnLeaveRef.current) {
        shouldDismissWhatsNewOnLeaveRef.current = false;
        void useAppMetaStore.getState().dismissWhatsNew();
      }
    };
  }, []);

  const progressPercent = normalizeProgressPercent(
    installPhase,
    installProgress?.fraction
  );
  const releaseDateText = formatReleaseDate(availableUpdate?.publishedAt);
  const assetSizeText =
    typeof availableUpdate?.assetSize === 'number' && availableUpdate.assetSize > 0
      ? formatBytes(availableUpdate.assetSize)
      : null;
  const lastCheckedText = lastCheckedAt
    ? formatCheckTimestamp(lastCheckedAt, new Date(relativeNow))
    : null;
  const checkedPhrase =
    lastCheckedText === '刚刚' || lastCheckedText === 'Just now'
      ? t('刚刚检查', 'Checked just now')
      : lastCheckedText
        ? t('检查于 {time}', 'Checked {time}', { time: lastCheckedText })
        : null;
  const targetVersionText = stripVersionPrefix(
    installProgress?.targetVersion ||
      availableUpdate?.version ||
      updateState?.stagedVersion?.replace(/-b\d+$/, '') ||
      ''
  );
  const plainCurrentVersion = stripVersionPrefix(currentVersion) || '0.1.0';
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
  const installBlockedTitle = hasBlockers
    ? blockers.join(t('；', '; '))
    : undefined;

  const handleInstall = useCallback(() => {
    void useAppMetaStore
      .getState()
      .installAvailableUpdate(hasAnyUnsavedEdits, isStreaming);
  }, [hasAnyUnsavedEdits, isStreaming]);

  const handleManualCheck = useCallback(() => {
    void useAppMetaStore.getState().checkForUpdates(true);
  }, []);

  const handleOpenReleaseUrl = useCallback((url: string) => {
    void useAppMetaStore.getState().openReleasePage(url);
  }, []);

  const handleToggleNotesTray = useCallback(() => {
    setNotesExpanded((prev) => {
      const next = !prev;
      if (!next && whatsNew && activeNotesMode === 'installed') {
        shouldDismissWhatsNewOnLeaveRef.current = false;
        void useAppMetaStore.getState().dismissWhatsNew();
      }
      return next;
    });
  }, [whatsNew, activeNotesMode]);

  const handleSwitchNotesMode = useCallback(
    (mode: NotesViewMode) => {
      if (mode === 'incoming' && whatsNew) {
        shouldDismissWhatsNewOnLeaveRef.current = false;
        void useAppMetaStore.getState().dismissWhatsNew();
      }
      setNotesViewMode(mode);
      setSelectedCategory(null);
      setShowEarlierChangelog(false);
    },
    [whatsNew]
  );

  // Layer 1 live status line
  const liveStatusContent = (() => {
    if (isInProgress) {
      if (installPhase === 'celebrating') {
        return (
          <div className="beread-colophon-status-stack">
            <div className="beread-colophon-status-row">
              <span
                className="beread-colophon-status-dot is-success"
                aria-hidden="true"
              />
              <span>
                {t('已更新至 {version}', 'Updated to {version}', {
                  version: plainCurrentVersion,
                })}
              </span>
            </div>
          </div>
        );
      }
      const stageLabel =
        installPhase === 'preparing'
          ? t('正在准备更新…', 'Preparing update…')
          : installPhase === 'downloading'
            ? t('正在下载更新…', 'Downloading update…')
            : installPhase === 'verifying'
              ? t('正在校验更新…', 'Verifying update…')
              : installPhase === 'staging'
                ? t('正在暂存更新…', 'Staging update…')
                : t('正在重启 BeRead…', 'Restarting BeRead…');
      const isIndeterminate = installPhase === 'preparing' && progressPercent === 0;
      return (
        <div className="beread-colophon-status-stack">
          <div className="beread-colophon-status-row">
            <span>{stageLabel}</span>
          </div>
          <div
            className={`beread-colophon-slim-bar${
              isIndeterminate ? ' is-indeterminate' : ''
            }`}
            role="progressbar"
            aria-label={stageLabel}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={progressPercent}
          >
            <span
              className="beread-colophon-slim-bar-fill"
              style={isIndeterminate ? undefined : { width: `${progressPercent}%` }}
            />
          </div>
        </div>
      );
    }

    if (isStaged) {
      return (
        <div className="beread-colophon-status-row">
          <span
            className="beread-colophon-status-dot is-success"
            aria-hidden="true"
          />
          <span>
            {targetVersionText
              ? t(
                  '版本 {version} 已就绪，可立即重启安装',
                  'Version {version} is ready. Restart now to install.',
                  { version: targetVersionText }
                )
              : t(
                  '新版本已就绪，可立即重启安装',
                  'Update is ready. Restart now to install.'
                )}
          </span>
        </div>
      );
    }

    if (isChecking) {
      return (
        <div className="beread-colophon-status-row">
          <span className="beread-colophon-spinner" aria-hidden="true" />
          <span>{t('正在检查更新…', 'Checking for updates…')}</span>
        </div>
      );
    }

    if (isPendingRelease) {
      return (
        <div className="beread-colophon-status-row">
          <span
            className="beread-colophon-status-dot is-warn"
            aria-hidden="true"
          />
          <span>
            {t(
              '新版本正在发布中，请稍后再试',
              'A new release is being published. Please try again shortly.'
            )}
          </span>
        </div>
      );
    }

    if (hasFailure) {
      return (
        <div className="beread-colophon-status-row is-error">
          <span
            className="beread-colophon-status-dot is-error"
            aria-hidden="true"
          />
          <span className="beread-colophon-status-error-text">
            {userFacingError ??
              (isInstallFailure
                ? t(
                    '更新未能完成，请稍后重试',
                    'The update could not be completed. Please try again later.'
                  )
                : t(
                    '暂时无法检查更新，请稍后重试',
                    'Unable to check for updates right now. Please try again later.'
                  ))}
          </span>
        </div>
      );
    }

    if (availableUpdate) {
      const metaParts = [
        t('发现新版本 {version}', 'Update {version} available', {
          version: stripVersionPrefix(availableUpdate.version),
        }),
        releaseDateText,
        assetSizeText,
      ].filter(Boolean);
      return (
        <div className="beread-colophon-status-row">
          <span
            className="beread-colophon-status-dot is-accent"
            aria-hidden="true"
          />
          <span>{metaParts.join(' · ')}</span>
        </div>
      );
    }

    if (whatsNew) {
      return (
        <div className="beread-colophon-status-row">
          <span
            className="beread-colophon-status-dot is-success"
            aria-hidden="true"
          />
          <span>
            {t('已更新至 {version}', 'Updated to {version}', {
              version: stripVersionPrefix(whatsNew.toVersion),
            })}
          </span>
        </div>
      );
    }

    if (checkedPhrase || checkStatus === 'upToDate') {
      return (
        <div className="beread-colophon-status-row">
          <span>
            {checkedPhrase
              ? t('已是最新 · {checked}', 'Up to date · {checked}', {
                  checked: checkedPhrase,
                })
              : t('已是最新', 'Up to date')}
          </span>
        </div>
      );
    }

    return (
      <div className="beread-colophon-status-row">
        <span>{t('尚未检查', 'Not checked yet')}</span>
      </div>
    );
  })();

  // Layer 1 right-aligned action slot
  const actionSlotContent = (() => {
    if (isInProgress) {
      if (installPhase === 'celebrating') {
        return (
          <span
            className="beread-colophon-celebrating-mark"
            aria-label={t('更新完成', 'Update complete')}
          >
            <CheckmarkIcon size={16} />
          </span>
        );
      }
      return (
        <span className="beread-colophon-progress-pct">
          {progressPercent}%
        </span>
      );
    }

    const showInstallPrimary =
      (isStaged || (availableUpdate && !hasFailure)) && canInstall;
    if (showInstallPrimary) {
      return (
        <>
          <button
            type="button"
            className="beread-colophon-recheck-btn"
            disabled={isChecking || isInstallingUpdate}
            aria-label={t('重新检查更新', 'Check for updates again')}
            title={t('重新检查更新', 'Check for updates again')}
            onClick={handleManualCheck}
          >
            {isChecking ? (
              <span className="beread-colophon-spinner" aria-hidden="true" />
            ) : (
              <SyncIcon size={13} />
            )}
          </button>
          <button
            type="button"
            className="beread-colophon-action-capsule is-primary"
            disabled={hasBlockers || isInstallingUpdate}
            title={installBlockedTitle}
            onClick={handleInstall}
          >
            {isStaged
              ? t('立即重启', 'Restart Now')
              : t('立即更新', 'Update Now')}
          </button>
        </>
      );
    }

    return (
      <button
        type="button"
        className="beread-colophon-action-capsule"
        disabled={isChecking || isInProgress}
        onClick={handleManualCheck}
      >
        {isChecking
          ? t('检查中…', 'Checking…')
          : t('检查更新', 'Check Now')}
      </button>
    );
  })();

  // Layer 2A title, summary, content, and footer
  const hasInstalledNotes = Boolean(whatsNew || changelogEntries.length > 0);
  const canToggleNotesView = Boolean(availableUpdate && hasInstalledNotes);

  const notesTrayTitle = (() => {
    if (activeNotesMode === 'incoming' && availableUpdate) {
      return t('{version} 更新内容', "What's in {version}", {
        version: stripVersionPrefix(availableUpdate.version),
      });
    }
    if (whatsNew) {
      return t('{version} 新增内容', "What's New in {version}", {
        version: stripVersionPrefix(whatsNew.toVersion),
      });
    }
    return t('发行说明', 'Release Notes');
  })();

  const notesTraySummary = (() => {
    if (activeNotesMode === 'incoming' && availableUpdate) {
      return summarizeDigest(incomingDigest) || t('查看详情', 'View details');
    }
    if (whatsNew) {
      return (
        summarizeDigest(whatsNewDigest, whatsNew.entries.length) ||
        t('查看详情', 'View details')
      );
    }
    if (changelogEntries.length > 0) {
      const latestSummary = summarizeDigest(latestChangelogDigest);
      if (changelogEntries.length > 1) {
        return latestSummary
          ? t('共 {count} 个版本 · {summary}', '{count} versions · {summary}', {
              count: changelogEntries.length,
              summary: latestSummary,
            })
          : t('共 {count} 个版本', '{count} versions', {
              count: changelogEntries.length,
            });
      }
      return (
        latestSummary ||
        t('版本 {version}', 'Version {version}', {
          version: stripVersionPrefix(latestChangelogEntry?.version),
        })
      );
    }
    return t('查看变更历史', 'View changelog');
  })();

  const activeDigest =
    activeNotesMode === 'incoming' && availableUpdate
      ? incomingDigest
      : whatsNew
        ? whatsNewDigest
        : latestChangelogDigest;

  const activeRawBody =
    activeNotesMode === 'incoming' && availableUpdate
      ? availableUpdate.body
      : whatsNew
        ? whatsNewRawBody
        : latestChangelogEntry?.body ?? '';

  const notesFooterMeta = (() => {
    if (activeNotesMode === 'incoming' && availableUpdate) {
      const parts: string[] = [];
      if (isStaged) {
        parts.push(
          availableUpdate.sha256
            ? t('签名与 SHA-256 校验通过', 'Signature & SHA-256 verified')
            : t('签名校验通过', 'Signature verified')
        );
      } else {
        parts.push(
          availableUpdate.sha256
            ? t('安装时校验签名与 SHA-256', 'Signature & SHA-256 verified on install')
            : t('安装时校验签名', 'Signature verified on install')
        );
      }
      if (assetSizeText) {
        parts.push(assetSizeText);
      }
      if (releaseDateText) {
        parts.push(
          t('发布于 {date}', 'Published {date}', { date: releaseDateText })
        );
      }
      return parts.join(' · ');
    }
    if (whatsNew && whatsNew.entries.length > 1 && whatsNew.fromVersion) {
      return t(
        '包含自 {from} 起的 {count} 个版本',
        'Includes {count} releases since {from}',
        {
          from: stripVersionPrefix(whatsNew.fromVersion),
          count: whatsNew.entries.length,
        }
      );
    }
    if (latestChangelogEntry) {
      const parts = [
        t('版本 {version}', 'Version {version}', {
          version: stripVersionPrefix(latestChangelogEntry.version),
        }),
      ];
      if (latestChangelogEntry.date) parts.push(latestChangelogEntry.date);
      return parts.join(' · ');
    }
    return '';
  })();

  const releaseLinkUrl =
    activeNotesMode === 'incoming' && availableUpdate?.releaseUrl
      ? availableUpdate.releaseUrl
      : GITHUB_RELEASES_URL;
  const releaseLinkLabel =
    activeNotesMode === 'incoming' && availableUpdate
      ? t('发行说明', 'Release Notes')
      : t('全部发行说明', 'All Release Notes');

  const prefsSummary = `${
    allowsAppUpdates && autoUpdateEnabled
      ? t('自动更新', 'Auto-Update')
      : t('手动安装', 'Manual Install')
  } · ${CHANNEL_META[updateChannel].label}`;

  return (
    <SettingsPanel title={t('关于', 'About')} className="beread-about-panel">
      {/* Layer 1: Colophon Identity & Live Update Header */}
      <header
        className="beread-about-header"
        aria-label={t('关于 BeRead', 'About BeRead')}
      >
        <div className="beread-about-header-main">
          <ColophonTotem
            monochromeSrc={totemBeReadMono}
            colorSrc={totemBeReadColor}
            size={58}
            className="beread-about-totem"
          />

          <div className="beread-about-identity">
            <div className="beread-about-title-row">
              <h2 className="beread-about-app-name">BeRead</h2>
              <span
                className="beread-about-version-trigger"
                title={installedVersionText}
                onClick={handleVersionBadgeClick}
              >
                <span className="beread-about-version-num">
                  {plainCurrentVersion}
                </span>
                {currentBuild > 0 && (
                  <span className="beread-about-build-num">
                    ({currentBuild})
                  </span>
                )}
              </span>
              {runningChannel !== 'stable' && (
                <>
                  <span className="beread-about-channel-sep" aria-hidden="true">
                    ·
                  </span>
                  <span className="beread-about-channel-tag">
                    {CHANNEL_META[runningChannel].label}
                  </span>
                </>
              )}
            </div>

            <div className="beread-about-live-status">{liveStatusContent}</div>
          </div>

          <div className="beread-about-action-slot">{actionSlotContent}</div>
        </div>

        {(isStaged || availableUpdate) && hasBlockers && (
          <div className="beread-about-blockers-tray" role="status">
            <div className="beread-about-blockers-heading">
              {t(
                '存在未完成的操作，完成后即可重启安装',
                'Finish pending tasks to restart and install'
              )}
            </div>
            <ul className="beread-about-blockers-list">
              {blockers.map((reason) => (
                <li key={reason}>{reason}</li>
              ))}
            </ul>
          </div>
        )}
      </header>

      {/* Layer 2: Three Cardless Mist Disclosure Trays */}
      <div className="beread-about-trays">
        {/* 2A: Unified Full-Width Release Notes Stream */}
        <ColophonMistDisclosureTray
          title={notesTrayTitle}
          summary={notesTraySummary}
          expanded={notesExpanded}
          onToggle={handleToggleNotesTray}
        >
          <ReleaseNotesStream
            digest={activeDigest}
            rawBody={activeRawBody}
            selectedCategory={selectedCategory}
            onSelectCategory={setSelectedCategory}
          />

          {activeNotesMode === 'installed' &&
            !whatsNew &&
            earlierChangelogEntries.length > 0 && (
              <div className="beread-notes-earlier">
                <button
                  type="button"
                  className="beread-notes-inline-link"
                  aria-expanded={showEarlierChangelog}
                  onClick={() => setShowEarlierChangelog((v) => !v)}
                >
                  {showEarlierChangelog
                    ? t('收起更早版本', 'Hide earlier releases')
                    : t(
                        '查看更早的 {count} 个版本',
                        earlierChangelogEntries.length === 1
                          ? 'View {count} earlier release'
                          : 'View {count} earlier releases',
                        { count: earlierChangelogEntries.length }
                      )}
                </button>

                {showEarlierChangelog && (
                  <div className="beread-notes-earlier-list">
                    {earlierChangelogEntries.map((entry, idx) => {
                      const entryDigest = parseReleaseNotes(
                        entry.body,
                        preferReleaseLang
                      );
                      const entryBullets = [
                        ...entryDigest.features,
                        ...entryDigest.fixes,
                        ...entryDigest.improvements,
                      ];
                      const lines =
                        entryBullets.length > 0
                          ? entryBullets
                          : extractFallbackItems(entryDigest, entry.body);
                      return (
                        <div
                          key={`${entry.version}-${idx}`}
                          className="beread-notes-earlier-entry"
                        >
                          <div className="beread-notes-earlier-head">
                            <span className="beread-notes-earlier-ver">
                              {stripVersionPrefix(entry.version)}
                            </span>
                            {entry.date && (
                              <span className="beread-notes-earlier-date">
                                {entry.date}
                              </span>
                            )}
                          </div>
                          {lines.length > 0 && (
                            <ul className="beread-notes-list is-flat">
                              {lines.map((line, lineIdx) => (
                                <li
                                  key={`${entry.version}-${lineIdx}`}
                                  className="beread-notes-item"
                                >
                                  <span
                                    className="beread-notes-bullet-neutral"
                                    aria-hidden="true"
                                  />
                                  <span className="beread-notes-item-text">
                                    {line}
                                  </span>
                                </li>
                              ))}
                            </ul>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

          <div className="beread-notes-footer">
            <span className="beread-notes-footer-meta">{notesFooterMeta}</span>
            <div className="beread-notes-footer-links">
              {canToggleNotesView && (
                <button
                  type="button"
                  className="beread-notes-inline-link"
                  onClick={() =>
                    handleSwitchNotesMode(
                      activeNotesMode === 'incoming' ? 'installed' : 'incoming'
                    )
                  }
                >
                  {activeNotesMode === 'incoming'
                    ? whatsNew
                      ? t(
                          '查看 {version} 新增内容',
                          "View what's new in {version}",
                          { version: stripVersionPrefix(whatsNew.toVersion) }
                        )
                      : t('查看已安装版本日志', 'View installed changelog')
                    : t('返回 {version}', 'Back to {version}', {
                        version: stripVersionPrefix(availableUpdate?.version),
                      })}
                </button>
              )}

              <button
                type="button"
                className="beread-circle-go-link"
                onClick={() => handleOpenReleaseUrl(releaseLinkUrl)}
              >
                <span>{releaseLinkLabel}</span>
                <HushwoodMaskIcon
                  src={hushwoodCircleGoSvg}
                  width={14}
                  height={14}
                  className="beread-circle-go-link-icon"
                />
              </button>
            </div>
          </div>
        </ColophonMistDisclosureTray>

        {/* 2B: Update Preferences Tray */}
        <ColophonMistDisclosureTray
          title={t('更新偏好', 'Update Preferences')}
          summary={prefsSummary}
          expanded={prefsExpanded}
          onToggle={() => setPrefsExpanded((v) => !v)}
        >
          <div className="beread-about-prefs-stack">
            <div className="beread-about-pref-row">
              <div className="beread-about-pref-info">
                <div className="beread-about-pref-label">
                  {t('自动更新', 'Automatic Updates')}
                </div>
                <div className="beread-about-pref-desc">
                  {!allowsAppUpdates
                    ? t(
                        '当前安装版本暂不支持应用内自动更新',
                        'Automatic in-app updates are not supported for this installation'
                      )
                    : autoUpdateEnabled
                      ? t(
                          '定期在后台检查并预下载新版本，退出应用时自动安装已就绪的更新',
                          'Periodically check and pre-download updates in the background, installing staged updates on quit'
                        )
                      : t(
                          '关闭后台定期检查与自动下载，仅在你手动检查时获取并安装更新',
                          'Turn off background checks and downloads; only fetch and install updates when you check manually'
                        )}
                </div>
              </div>
              <SettingsToggle
                checked={allowsAppUpdates && autoUpdateEnabled}
                ariaLabel={t('自动更新', 'Automatic Updates')}
                disabled={!allowsAppUpdates}
                onChange={(nextEnabled) => {
                  if (!allowsAppUpdates) return;
                  void useAppMetaStore
                    .getState()
                    .setAutoUpdateEnabled(nextEnabled);
                }}
              />
            </div>

            <div className="beread-about-pref-block">
              <div className="beread-about-pref-row">
                <div className="beread-about-pref-info">
                  <div className="beread-about-pref-label">
                    {t('更新通道', 'Update Channel')}
                  </div>
                  <div className="beread-about-pref-desc">
                    {CHANNEL_META[updateChannel].desc}
                  </div>
                </div>
                <SettingsSegmentedSelect
                  options={channelOptions}
                  value={updateChannel}
                  ariaLabel={t('更新渠道', 'Update Channel')}
                  disabled={isChannelSwitchDisabled}
                  onChange={(nextChannel) => {
                    if (nextChannel === updateChannel || isChannelSwitchDisabled) {
                      return;
                    }
                    void useAppMetaStore
                      .getState()
                      .setUpdateChannel(nextChannel);
                  }}
                />
              </div>

              {showGraduationNotice && (
                <div className="beread-channel-graduation-notice" role="status">
                  {t(
                    '当前运行 {running} 版本，已选择 {target} 渠道。BeRead 不会降级，将等待该渠道出现更高版本后再平滑切换。',
                    'Currently running a {running} build with the {target} channel selected. BeRead will not downgrade and will transition smoothly once a newer version ships on {target}.',
                    {
                      running: CHANNEL_META[runningChannel].label,
                      target: CHANNEL_META[updateChannel].label,
                    }
                  )}
                </div>
              )}

              <p className="beread-about-channel-footnote">{channelFootnote}</p>
            </div>
          </div>
        </ColophonMistDisclosureTray>

        {/* 2C: License Tray */}
        <ColophonMistDisclosureTray
          title={t('许可', 'License')}
          summary="MITNC-1.0"
          expanded={creditsExpanded}
          onToggle={() => setCreditsExpanded((v) => !v)}
        >
          <div className="beread-about-credits-stack">
            <div className="beread-about-license-row">
              <div className="beread-about-pref-info">
                <div className="beread-about-pref-label">
                  MIT + NO CLAUDE License (MITNC-1.0)
                </div>
                <div className="beread-about-pref-desc">
                  {t(
                    'BeRead 源代码遵循 MITNC-1.0 源码开放许可协议发布',
                    'BeRead source code is released under the MITNC-1.0 Source-Available license'
                  )}
                </div>
              </div>
              <button
                type="button"
                className="beread-about-license-view-btn"
                onClick={() => setLicenseModalOpen(true)}
              >
                {t('查看', 'View')}
              </button>
            </div>
          </div>
        </ColophonMistDisclosureTray>
      </div>

      {licenseModalOpen && (
        <div
          className="beread-modal-backdrop beread-license-modal-backdrop"
          role="presentation"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) {
              setLicenseModalOpen(false);
            }
          }}
        >
          <div
            className="beread-license-modal"
            role="dialog"
            aria-modal="true"
            aria-label={t(
              'MITNC-1.0 源码开放许可协议',
              'MITNC-1.0 Source-Available License'
            )}
          >
            <div className="beread-license-modal-header">
              <div className="beread-license-modal-title">
                MIT + NO CLAUDE License (MITNC-1.0)
              </div>
              <button
                type="button"
                className="beread-license-modal-close"
                aria-label={t('关闭许可协议', 'Close license')}
                onClick={() => setLicenseModalOpen(false)}
              >
                <CloseIcon size={13} />
              </button>
            </div>
            <pre className="beread-license-modal-body">{licenseText.trim()}</pre>
          </div>
        </div>
      )}
    </SettingsPanel>
  );
};

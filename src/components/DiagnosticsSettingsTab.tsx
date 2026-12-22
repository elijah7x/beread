import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useI18n } from '../i18n';
import { setCachedFrontendLogLevel } from '../services/logger';
import { useAppMetaStore } from '../stores/appMetaStore';
import { formatBytes } from '../utils/releaseNotes';
import {
  CheckmarkIcon,
  ExternalRevealIcon,
  ResetCounterClockwiseIcon,
} from './ChromeIcons';
import {
  SettingsBadge,
  SettingsButton,
  SettingsEmptyState,
  SettingsInlineConfirmAction,
  SettingsNotice,
  SettingsPanel,
  SettingsRow,
  SettingsSection,
  SettingsSegmentedSelect,
  SettingsStorageRow,
  formatErrorMessage,
} from './SettingsPrimitives';

interface DiagnosticsSettingsTabProps {
  isOpen?: boolean;
}

type LogLevelOption = 'warn' | 'info' | 'debug';
type LogFilterLevel = 'all' | 'error' | 'warn' | 'info' | 'debug';

function formatCompactLogTime(timestamp: string | null | undefined): string {
  if (!timestamp) return '--:--:--';
  const match = timestamp.match(/(\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?)/);
  if (match) return match[1];
  const parsed = Date.parse(timestamp);
  if (!Number.isNaN(parsed)) {
    const d = new Date(parsed);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }
  return timestamp;
}

function normalizeLevelTag(level: string | null | undefined): string {
  const upper = (level ?? 'INFO').trim().toUpperCase();
  if (upper.startsWith('ERR')) return 'ERROR';
  if (upper.startsWith('WARN')) return 'WARN';
  if (upper.startsWith('DBG') || upper.startsWith('DEBUG')) return 'DEBUG';
  if (upper.startsWith('TRACE')) return 'TRACE';
  return 'INFO';
}

function useTransientFlag(durationMs: number): [boolean, () => void] {
  const [active, setActive] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    },
    []
  );

  const trigger = () => {
    setActive(true);
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      setActive(false);
      timerRef.current = null;
    }, durationMs);
  };

  return [active, trigger];
}

export const DiagnosticsSettingsTab: React.FC<DiagnosticsSettingsTabProps> = ({
  isOpen = true,
}) => {
  const { t, resolvedLocale } = useI18n();

  const logLevelOptions = useMemo<Array<{ id: LogLevelOption; label: string }>>(
    () => [
      { id: 'warn', label: t('警告', 'Warn') },
      { id: 'info', label: t('信息', 'Info') },
      { id: 'debug', label: t('调试', 'Debug') },
    ],
    [resolvedLocale, t]
  );

  const logFilterOptions = useMemo<Array<{ id: LogFilterLevel; label: string }>>(
    () => [
      { id: 'all', label: t('全部', 'All') },
      { id: 'error', label: 'ERROR' },
      { id: 'warn', label: 'WARN' },
      { id: 'info', label: 'INFO' },
      { id: 'debug', label: 'DEBUG' },
    ],
    [resolvedLocale, t]
  );

  const logInfo = useAppMetaStore((s) => s.logInfo);
  const updateCacheUsage = useAppMetaStore((s) => s.updateCacheUsage);
  const recentLogs = useAppMetaStore((s) => s.recentLogs);
  const isLoadingLogs = useAppMetaStore((s) => s.isLoadingLogs);

  const [confirmClearLogs, setConfirmClearLogs] = useState(false);
  const [confirmClearCache, setConfirmClearCache] = useState(false);
  const [isClearingLogs, setIsClearingLogs] = useState(false);
  const [isClearingCache, setIsClearingCache] = useState(false);
  const [isExportingDiagnostics, setIsExportingDiagnostics] = useState(false);
  const [exportedDiagnostics, triggerExported] = useTransientFlag(2500);
  const [copiedSummary, triggerCopied] = useTransientFlag(2000);
  const [actionFeedback, setActionFeedback] = useState<string | null>(null);

  const [levelFilter, setLevelFilter] = useState<LogFilterLevel>('all');
  const [searchQuery, setSearchQuery] = useState('');

  useEffect(() => {
    if (!isOpen) {
      setConfirmClearLogs(false);
      setConfirmClearCache(false);
      setActionFeedback(null);
      return;
    }
    const meta = useAppMetaStore.getState();
    void meta.refreshDiagnostics();
    void meta.loadRecentLogs();
  }, [isOpen]);

  useEffect(() => {
    if (logInfo?.level) setCachedFrontendLogLevel(logInfo.level);
  }, [logInfo?.level]);

  const logDir = logInfo?.logDir ?? '';
  const logTotalBytes = logInfo?.totalBytes ?? 0;
  const logCleanableBytes = logInfo?.cleanableBytes ?? 0;
  const cacheTotalBytes = updateCacheUsage?.totalBytes ?? 0;
  const cacheCleanableBytes = updateCacheUsage?.cleanableBytes ?? 0;

  const currentLogLevel: LogLevelOption =
    logInfo?.level === 'warn' ||
    logInfo?.level === 'info' ||
    logInfo?.level === 'debug'
      ? logInfo.level
      : 'info';

  const filteredLogs = useMemo(() => {
    const keyword = searchQuery.trim().toLowerCase();
    return recentLogs.filter((entry) => {
      const normalized = normalizeLevelTag(entry.level);
      if (levelFilter !== 'all' && normalized !== levelFilter.toUpperCase()) {
        return false;
      }
      if (!keyword) return true;
      return (
        (entry.target ?? '').toLowerCase().includes(keyword) ||
        (entry.message ?? '').toLowerCase().includes(keyword) ||
        normalized.toLowerCase().includes(keyword)
      );
    });
  }, [recentLogs, levelFilter, searchQuery]);

  const runClearAction = async (
    busy: boolean,
    setBusy: (v: boolean) => void,
    setConfirm: (v: boolean) => void,
    errorPrefix: string,
    task: () => Promise<unknown>
  ) => {
    if (busy) return;
    setBusy(true);
    setActionFeedback(null);
    try {
      await task();
      setConfirm(false);
    } catch (err) {
      setActionFeedback(
        t('{prefix}：{err}', '{prefix}: {err}', {
          prefix: errorPrefix,
          err: formatErrorMessage(err),
        })
      );
    } finally {
      setBusy(false);
    }
  };

  const handleCopySummary = async () => {
    setActionFeedback(null);
    try {
      const ok = await useAppMetaStore.getState().copyDiagnosticsSummary();
      if (!ok) {
        setActionFeedback(
          t(
            '复制诊断摘要失败：剪贴板不可用',
            'Failed to copy diagnostics summary: clipboard unavailable'
          )
        );
        return;
      }
      triggerCopied();
    } catch (err) {
      setActionFeedback(
        t('复制诊断摘要失败：{err}', 'Failed to copy diagnostics summary: {err}', {
          err: formatErrorMessage(err),
        })
      );
    }
  };

  const handleExportDiagnostics = async () => {
    if (isExportingDiagnostics) return;
    setIsExportingDiagnostics(true);
    setActionFeedback(null);
    try {
      if (await useAppMetaStore.getState().exportDiagnosticsLog()) {
        triggerExported();
      }
    } catch (err) {
      setActionFeedback(
        t('导出脱敏诊断失败：{err}', 'Failed to export redacted diagnostics: {err}', {
          err: formatErrorMessage(err),
        })
      );
    } finally {
      setIsExportingDiagnostics(false);
    }
  };

  const handleRefreshAll = () => {
    setActionFeedback(null);
    const meta = useAppMetaStore.getState();
    void meta.refreshDiagnostics();
    void meta.loadRecentLogs();
  };

  return (
    <SettingsPanel title={t('日志与诊断', 'Logs & Diagnostics')}>
      <SettingsSection title={t('存储与清理', 'Storage & Cleanup')}>
        <SettingsStorageRow
          alignTop
          label={t('诊断日志', 'Diagnostic Logs')}
          prefix={
            <div className="beread-settings-row-desc is-chip-wrap">
              <span className="beread-vault-path-chip" title={logDir}>
                {logDir || t('正在读取日志目录…', 'Reading log directory…')}
              </span>
            </div>
          }
          stat={t(
            '共 {total} · 可清理 {cleanable}',
            'Total {total} · Cleanable {cleanable}',
            {
              total: formatBytes(logTotalBytes),
              cleanable: formatBytes(logCleanableBytes),
            }
          )}
          note={t(
            '1 MB × 2 自动轮转与隐私脱敏（上限 2 MB）',
            '1 MB × 2 automatic rotation with privacy redaction (2 MB cap)'
          )}
        >
          <SettingsButton
            onClick={() => {
              void useAppMetaStore.getState().openLogDir();
            }}
          >
            <ExternalRevealIcon size={13} />
            <span>{t('打开日志文件夹', 'Open Log Folder')}</span>
          </SettingsButton>

          <SettingsInlineConfirmAction
            confirming={confirmClearLogs}
            busy={isClearingLogs}
            triggerLabel={t('清理日志', 'Clean Logs')}
            triggerDisabled={
              (logCleanableBytes === 0 &&
                logTotalBytes === 0 &&
                recentLogs.length === 0) ||
              isClearingLogs
            }
            onRequestConfirm={() => setConfirmClearLogs(true)}
            onConfirm={() => {
              void runClearAction(
                isClearingLogs,
                setIsClearingLogs,
                setConfirmClearLogs,
                t('清理日志失败', 'Failed to clean logs'),
                () => useAppMetaStore.getState().clearOldLogs()
              );
            }}
            onCancel={() => setConfirmClearLogs(false)}
          />
        </SettingsStorageRow>

        <SettingsStorageRow
          label={t('更新缓存', 'Update Cache')}
          stat={t(
            '暂存更新包占用：共 {total} · 可清理 {cleanable}',
            'Staged update packages: Total {total} · Cleanable {cleanable}',
            {
              total: formatBytes(cacheTotalBytes),
              cleanable: formatBytes(cacheCleanableBytes),
            }
          )}
        >
          <SettingsInlineConfirmAction
            confirming={confirmClearCache}
            busy={isClearingCache}
            triggerLabel={t('清理缓存', 'Clean Cache')}
            triggerDisabled={cacheCleanableBytes === 0 || isClearingCache}
            onRequestConfirm={() => setConfirmClearCache(true)}
            onConfirm={() => {
              void runClearAction(
                isClearingCache,
                setIsClearingCache,
                setConfirmClearCache,
                t('清理更新缓存失败', 'Failed to clean update cache'),
                () => useAppMetaStore.getState().clearUpdateCache()
              );
            }}
            onCancel={() => setConfirmClearCache(false)}
          />
        </SettingsStorageRow>

        <SettingsNotice tone="error" lines={actionFeedback} />
      </SettingsSection>

      <SettingsSection title={t('日志记录', 'Logging')}>
        <SettingsRow
          label={t('日志级别', 'Log Level')}
          description={t(
            '控制本地滚动日志的记录粒度，调试模式仅建议排查问题时开启',
            'Control local rolling log verbosity; enable Debug only when troubleshooting'
          )}
        >
          <SettingsSegmentedSelect
            options={logLevelOptions}
            value={currentLogLevel}
            ariaLabel={t('日志级别', 'Log Level')}
            onChange={(nextLevel) => {
              setCachedFrontendLogLevel(nextLevel);
              void useAppMetaStore.getState().setLogLevel(nextLevel);
            }}
          />
        </SettingsRow>

        <SettingsRow
          label={t('诊断报告', 'Diagnostic Report')}
          description={t(
            '导出不含笔记内容与密钥的脱敏系统信息、滚动日志与内存缓冲',
            'Export redacted system info, rolling logs, and memory buffers without note contents or secrets'
          )}
        >
          <div className="beread-diag-row-actions">
            <SettingsButton
              variant={exportedDiagnostics ? 'primary' : 'default'}
              disabled={isExportingDiagnostics}
              onClick={() => {
                void handleExportDiagnostics();
              }}
            >
              {exportedDiagnostics ? (
                <>
                  <CheckmarkIcon size={13} />
                  <span>{t('已导出', 'Exported')}</span>
                </>
              ) : isExportingDiagnostics ? (
                t('导出中…', 'Exporting…')
              ) : (
                t('导出脱敏诊断…', 'Export Redacted Diagnostics…')
              )}
            </SettingsButton>
            <SettingsButton
              variant={copiedSummary ? 'primary' : 'default'}
              onClick={() => {
                void handleCopySummary();
              }}
            >
              {copiedSummary ? (
                <>
                  <CheckmarkIcon size={13} />
                  <span>{t('已复制', 'Copied')}</span>
                </>
              ) : (
                t('复制诊断摘要', 'Copy Diagnostics Summary')
              )}
            </SettingsButton>
          </div>
        </SettingsRow>
      </SettingsSection>

      <SettingsSection title={t('近期日志', 'Recent Logs')}>
        <div className="beread-log-toolbar">
          <SettingsSegmentedSelect
            options={logFilterOptions}
            value={levelFilter}
            ariaLabel={t('日志级别筛选', 'Filter by log level')}
            compact
            onChange={setLevelFilter}
          />

          <div className="beread-log-toolbar-right">
            <input
              type="search"
              className="beread-log-search-input"
              placeholder={t('搜索关键词或模块…', 'Search keywords or module…')}
              aria-label={t('搜索日志', 'Search logs')}
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
            <SettingsButton disabled={isLoadingLogs} onClick={handleRefreshAll}>
              <ResetCounterClockwiseIcon size={13} />
              <span>
                {isLoadingLogs ? t('刷新中…', 'Refreshing…') : t('刷新', 'Refresh')}
              </span>
            </SettingsButton>
          </div>
        </div>

        <div
          className="beread-log-viewer"
          role="log"
          aria-label={t('近期日志列表', 'Recent logs list')}
        >
          {isLoadingLogs && recentLogs.length === 0 ? (
            <SettingsEmptyState className="beread-log-empty">
              {t('正在加载近期日志…', 'Loading recent logs…')}
            </SettingsEmptyState>
          ) : filteredLogs.length === 0 ? (
            <SettingsEmptyState className="beread-log-empty">
              {recentLogs.length === 0
                ? t('暂无日志记录', 'No log entries yet')
                : t('没有匹配当前筛选条件的日志', 'No logs match the current filter')}
            </SettingsEmptyState>
          ) : (
            filteredLogs.map((entry, idx) => {
              const levelTag = normalizeLevelTag(entry.level);
              return (
                <div
                  key={`${entry.timestamp}-${idx}`}
                  className="beread-log-row"
                >
                  <span className="beread-log-time" title={entry.timestamp}>
                    {formatCompactLogTime(entry.timestamp)}
                  </span>
                  <SettingsBadge
                    className={`beread-log-level is-${levelTag.toLowerCase()}`}
                  >
                    {levelTag}
                  </SettingsBadge>
                  <span className="beread-log-target" title={entry.target}>
                    {entry.target || 'app'}
                  </span>
                  <span className="beread-log-message">{entry.message}</span>
                </div>
              );
            })
          )}
        </div>
      </SettingsSection>
    </SettingsPanel>
  );
};

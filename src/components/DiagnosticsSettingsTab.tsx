import React, { useEffect, useMemo, useRef, useState } from 'react';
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

const LOG_LEVEL_OPTIONS: Array<{ id: LogLevelOption; label: string }> = [
  { id: 'warn', label: '警告' },
  { id: 'info', label: '信息' },
  { id: 'debug', label: '调试' },
];

const LOG_FILTER_OPTIONS: Array<{ id: LogFilterLevel; label: string }> = [
  { id: 'all', label: '全部' },
  { id: 'error', label: 'ERROR' },
  { id: 'warn', label: 'WARN' },
  { id: 'info', label: 'INFO' },
  { id: 'debug', label: 'DEBUG' },
];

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
      setActionFeedback(`${errorPrefix}：${formatErrorMessage(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const handleCopySummary = async () => {
    setActionFeedback(null);
    try {
      const ok = await useAppMetaStore.getState().copyDiagnosticsSummary();
      if (!ok) {
        setActionFeedback('复制诊断摘要失败：剪贴板不可用');
        return;
      }
      triggerCopied();
    } catch (err) {
      setActionFeedback(`复制诊断摘要失败：${formatErrorMessage(err)}`);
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
      setActionFeedback(`导出脱敏诊断失败：${formatErrorMessage(err)}`);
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
    <SettingsPanel title="日志与诊断">
      <SettingsSection title="存储与清理">
        <SettingsStorageRow
          alignTop
          label="诊断日志"
          prefix={
            <div className="beread-settings-row-desc is-chip-wrap">
              <span className="beread-vault-path-chip" title={logDir}>
                {logDir || '正在读取日志目录…'}
              </span>
            </div>
          }
          stat={`共 ${formatBytes(logTotalBytes)} · 可清理 ${formatBytes(logCleanableBytes)}`}
          note="1 MB × 2 自动轮转与隐私脱敏（上限 2 MB）"
        >
          <SettingsButton
            onClick={() => {
              void useAppMetaStore.getState().openLogDir();
            }}
          >
            <ExternalRevealIcon size={13} />
            <span>打开日志文件夹</span>
          </SettingsButton>

          <SettingsInlineConfirmAction
            confirming={confirmClearLogs}
            busy={isClearingLogs}
            triggerLabel="清理日志"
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
                '清理日志失败',
                () => useAppMetaStore.getState().clearOldLogs()
              );
            }}
            onCancel={() => setConfirmClearLogs(false)}
          />
        </SettingsStorageRow>

        <SettingsStorageRow
          label="更新缓存"
          stat={`暂存更新包占用：共 ${formatBytes(cacheTotalBytes)} · 可清理 ${formatBytes(cacheCleanableBytes)}`}
        >
          <SettingsInlineConfirmAction
            confirming={confirmClearCache}
            busy={isClearingCache}
            triggerLabel="清理缓存"
            triggerDisabled={cacheCleanableBytes === 0 || isClearingCache}
            onRequestConfirm={() => setConfirmClearCache(true)}
            onConfirm={() => {
              void runClearAction(
                isClearingCache,
                setIsClearingCache,
                setConfirmClearCache,
                '清理更新缓存失败',
                () => useAppMetaStore.getState().clearUpdateCache()
              );
            }}
            onCancel={() => setConfirmClearCache(false)}
          />
        </SettingsStorageRow>

        <SettingsNotice tone="error" lines={actionFeedback} />
      </SettingsSection>

      <SettingsSection title="日志记录">
        <SettingsRow
          label="日志级别"
          description="控制本地滚动日志的记录粒度，调试模式仅建议排查问题时开启"
        >
          <SettingsSegmentedSelect
            options={LOG_LEVEL_OPTIONS}
            value={currentLogLevel}
            ariaLabel="日志级别"
            onChange={(nextLevel) => {
              setCachedFrontendLogLevel(nextLevel);
              void useAppMetaStore.getState().setLogLevel(nextLevel);
            }}
          />
        </SettingsRow>

        <SettingsRow
          label="诊断报告"
          description="导出不含笔记内容与密钥的脱敏系统信息、滚动日志与内存缓冲"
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
                  <span>已导出</span>
                </>
              ) : isExportingDiagnostics ? (
                '导出中…'
              ) : (
                '导出脱敏诊断…'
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
                  <span>已复制</span>
                </>
              ) : (
                '复制诊断摘要'
              )}
            </SettingsButton>
          </div>
        </SettingsRow>
      </SettingsSection>

      <SettingsSection title="近期日志">
        <div className="beread-log-toolbar">
          <SettingsSegmentedSelect
            options={LOG_FILTER_OPTIONS}
            value={levelFilter}
            ariaLabel="日志级别筛选"
            compact
            onChange={setLevelFilter}
          />

          <div className="beread-log-toolbar-right">
            <input
              type="search"
              className="beread-log-search-input"
              placeholder="搜索关键词或模块…"
              aria-label="搜索日志"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
            <SettingsButton disabled={isLoadingLogs} onClick={handleRefreshAll}>
              <ResetCounterClockwiseIcon size={13} />
              <span>{isLoadingLogs ? '刷新中…' : '刷新'}</span>
            </SettingsButton>
          </div>
        </div>

        <div className="beread-log-viewer" role="log" aria-label="近期日志列表">
          {isLoadingLogs && recentLogs.length === 0 ? (
            <SettingsEmptyState className="beread-log-empty">
              正在加载近期日志…
            </SettingsEmptyState>
          ) : filteredLogs.length === 0 ? (
            <SettingsEmptyState className="beread-log-empty">
              {recentLogs.length === 0
                ? '暂无日志记录'
                : '没有匹配当前筛选条件的日志'}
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

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { setCachedFrontendLogLevel } from '../services/logger';
import { useAppMetaStore } from '../stores/appMetaStore';
import { formatBytes } from '../utils/releaseNotes';
import {
  CheckmarkIcon,
  ExternalRevealIcon,
  ResetCounterClockwiseIcon,
} from './ChromeIcons';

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
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    const ss = String(d.getSeconds()).padStart(2, '0');
    return `${hh}:${mm}:${ss}`;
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

export const DiagnosticsSettingsTab: React.FC<DiagnosticsSettingsTabProps> = ({
  isOpen = true,
}) => {
  const logInfo = useAppMetaStore((s) => s.logInfo);
  const updateCacheUsage = useAppMetaStore((s) => s.updateCacheUsage);
  const recentLogs = useAppMetaStore((s) => s.recentLogs);
  const isLoadingLogs = useAppMetaStore((s) => s.isLoadingLogs);
  const refreshDiagnostics = useAppMetaStore((s) => s.refreshDiagnostics);
  const loadRecentLogs = useAppMetaStore((s) => s.loadRecentLogs);
  const openLogDir = useAppMetaStore((s) => s.openLogDir);
  const clearOldLogs = useAppMetaStore((s) => s.clearOldLogs);
  const clearUpdateCache = useAppMetaStore((s) => s.clearUpdateCache);
  const setLogLevel = useAppMetaStore((s) => s.setLogLevel);
  const copyDiagnosticsSummary = useAppMetaStore((s) => s.copyDiagnosticsSummary);
  const exportDiagnosticsLog = useAppMetaStore((s) => s.exportDiagnosticsLog);

  const [confirmClearLogs, setConfirmClearLogs] = useState(false);
  const [confirmClearCache, setConfirmClearCache] = useState(false);
  const [isClearingLogs, setIsClearingLogs] = useState(false);
  const [isClearingCache, setIsClearingCache] = useState(false);
  const [isExportingDiagnostics, setIsExportingDiagnostics] = useState(false);
  const [exportedDiagnostics, setExportedDiagnostics] = useState(false);
  const [copiedSummary, setCopiedSummary] = useState(false);
  const [actionFeedback, setActionFeedback] = useState<string | null>(null);

  const [levelFilter, setLevelFilter] = useState<LogFilterLevel>('all');
  const [searchQuery, setSearchQuery] = useState('');

  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const exportTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (!isOpen) {
      setConfirmClearLogs(false);
      setConfirmClearCache(false);
      setActionFeedback(null);
      return;
    }
    void refreshDiagnostics();
    void loadRecentLogs();
  }, [isOpen, refreshDiagnostics, loadRecentLogs]);

  useEffect(() => {
    if (logInfo?.level) {
      setCachedFrontendLogLevel(logInfo.level);
    }
  }, [logInfo?.level]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
      if (exportTimerRef.current !== null) {
        clearTimeout(exportTimerRef.current);
      }
    };
  }, []);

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
      const target = (entry.target ?? '').toLowerCase();
      const message = (entry.message ?? '').toLowerCase();
      return (
        target.includes(keyword) ||
        message.includes(keyword) ||
        normalized.toLowerCase().includes(keyword)
      );
    });
  }, [recentLogs, levelFilter, searchQuery]);

  const handleConfirmClearLogs = async () => {
    if (isClearingLogs) return;
    setIsClearingLogs(true);
    setActionFeedback(null);
    try {
      await clearOldLogs();
      setConfirmClearLogs(false);
    } catch (err) {
      const detail = err instanceof Error && err.message ? err.message : String(err);
      setActionFeedback(`清理日志失败：${detail}`);
    } finally {
      setIsClearingLogs(false);
    }
  };

  const handleConfirmClearCache = async () => {
    if (isClearingCache) return;
    setIsClearingCache(true);
    setActionFeedback(null);
    try {
      await clearUpdateCache();
      setConfirmClearCache(false);
    } catch (err) {
      const detail = err instanceof Error && err.message ? err.message : String(err);
      setActionFeedback(`清理更新缓存失败：${detail}`);
    } finally {
      setIsClearingCache(false);
    }
  };

  const handleCopySummary = async () => {
    setActionFeedback(null);
    try {
      const ok = await copyDiagnosticsSummary();
      if (!ok) {
        setActionFeedback('复制诊断摘要失败：剪贴板不可用');
        return;
      }
      setCopiedSummary(true);
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = setTimeout(() => {
        setCopiedSummary(false);
        copyTimerRef.current = null;
      }, 2000);
    } catch (err) {
      setActionFeedback(
        `复制诊断摘要失败：${err instanceof Error ? err.message : String(err)}`
      );
    }
  };

  const handleExportDiagnostics = async () => {
    if (isExportingDiagnostics) return;
    setIsExportingDiagnostics(true);
    setActionFeedback(null);
    try {
      const savedPath = await exportDiagnosticsLog();
      if (savedPath) {
        setExportedDiagnostics(true);
        if (exportTimerRef.current !== null) {
          clearTimeout(exportTimerRef.current);
        }
        exportTimerRef.current = setTimeout(() => {
          setExportedDiagnostics(false);
          exportTimerRef.current = null;
        }, 2500);
      }
    } catch (err) {
      setActionFeedback(
        `导出脱敏诊断失败：${err instanceof Error ? err.message : String(err)}`
      );
    } finally {
      setIsExportingDiagnostics(false);
    }
  };

  const handleRefreshAll = () => {
    setActionFeedback(null);
    void refreshDiagnostics();
    void loadRecentLogs();
  };

  return (
    <div className="beread-settings-panel" role="tabpanel">
      <h2 className="beread-settings-page-title">日志与诊断</h2>

      <div className="beread-settings-section">
        <h3 className="beread-settings-section-title">存储与清理</h3>
        <div className="beread-settings-card">
          <div className="beread-settings-row is-align-top">
            <div className="beread-settings-row-info">
              <div className="beread-settings-row-label">诊断日志</div>
              <div className="beread-settings-row-desc is-chip-wrap">
                <span className="beread-vault-path-chip" title={logDir}>
                  {logDir || '正在读取日志目录…'}
                </span>
              </div>
              <div className="beread-settings-row-desc is-storage-stat">
                共 {formatBytes(logTotalBytes)} · 可清理{' '}
                {formatBytes(logCleanableBytes)}
              </div>
              <div className="beread-settings-row-desc">
                1 MB × 2 自动轮转与隐私脱敏（上限 2 MB）
              </div>
            </div>

            <div className="beread-diag-row-actions">
              <button
                type="button"
                className="beread-mac-btn"
                onClick={() => {
                  void openLogDir();
                }}
              >
                <ExternalRevealIcon size={13} />
                <span>打开日志文件夹</span>
              </button>

              {confirmClearLogs ? (
                <div className="beread-inline-confirm">
                  <button
                    type="button"
                    className="beread-mac-btn is-danger"
                    disabled={isClearingLogs}
                    onClick={() => {
                      void handleConfirmClearLogs();
                    }}
                  >
                    {isClearingLogs ? '清理中…' : '确认清理'}
                  </button>
                  <button
                    type="button"
                    className="beread-mac-btn"
                    disabled={isClearingLogs}
                    onClick={() => setConfirmClearLogs(false)}
                  >
                    取消
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  className="beread-mac-btn"
                  disabled={
                    (logCleanableBytes === 0 &&
                      logTotalBytes === 0 &&
                      recentLogs.length === 0) ||
                    isClearingLogs
                  }
                  onClick={() => setConfirmClearLogs(true)}
                >
                  清理日志
                </button>
              )}
            </div>
          </div>

          <div className="beread-settings-row">
            <div className="beread-settings-row-info">
              <div className="beread-settings-row-label">更新缓存</div>
              <div className="beread-settings-row-desc is-storage-stat">
                暂存更新包占用：共 {formatBytes(cacheTotalBytes)} · 可清理{' '}
                {formatBytes(cacheCleanableBytes)}
              </div>
            </div>

            <div className="beread-diag-row-actions">
              {confirmClearCache ? (
                <div className="beread-inline-confirm">
                  <button
                    type="button"
                    className="beread-mac-btn is-danger"
                    disabled={isClearingCache}
                    onClick={() => {
                      void handleConfirmClearCache();
                    }}
                  >
                    {isClearingCache ? '清理中…' : '确认清理'}
                  </button>
                  <button
                    type="button"
                    className="beread-mac-btn"
                    disabled={isClearingCache}
                    onClick={() => setConfirmClearCache(false)}
                  >
                    取消
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  className="beread-mac-btn"
                  disabled={cacheCleanableBytes === 0 || isClearingCache}
                  onClick={() => setConfirmClearCache(true)}
                >
                  清理缓存
                </button>
              )}
            </div>
          </div>

          {actionFeedback && (
            <div className="beread-blocker-notice is-error" role="alert">
              <div className="beread-blocker-notice-line">{actionFeedback}</div>
            </div>
          )}
        </div>
      </div>

      <div className="beread-settings-section">
        <h3 className="beread-settings-section-title">日志记录</h3>
        <div className="beread-settings-card">
          <div className="beread-settings-row">
            <div className="beread-settings-row-info">
              <div className="beread-settings-row-label">日志级别</div>
              <div className="beread-settings-row-desc">
                控制本地滚动日志的记录粒度，调试模式仅建议排查问题时开启
              </div>
            </div>
            <div
              className="beread-mac-segmented"
              role="radiogroup"
              aria-label="日志级别"
            >
              {LOG_LEVEL_OPTIONS.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  role="radio"
                  aria-checked={currentLogLevel === opt.id}
                  className={`beread-mac-segmented-btn${
                    currentLogLevel === opt.id ? ' is-active' : ''
                  }`}
                  onClick={() => {
                    setCachedFrontendLogLevel(opt.id);
                    void setLogLevel(opt.id);
                  }}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          <div className="beread-settings-row">
            <div className="beread-settings-row-info">
              <div className="beread-settings-row-label">诊断报告</div>
              <div className="beread-settings-row-desc">
                导出不含笔记内容与密钥的脱敏系统信息、滚动日志与内存缓冲
              </div>
            </div>
            <div className="beread-diag-row-actions">
              <button
                type="button"
                className={`beread-mac-btn${exportedDiagnostics ? ' is-primary' : ''}`}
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
              </button>
              <button
                type="button"
                className={`beread-mac-btn${copiedSummary ? ' is-primary' : ''}`}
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
              </button>
            </div>
          </div>
        </div>
      </div>

      <div className="beread-settings-section">
        <h3 className="beread-settings-section-title">近期日志</h3>
        <div className="beread-settings-card">
          <div className="beread-log-toolbar">
            <div
              className="beread-mac-segmented is-compact"
              role="radiogroup"
              aria-label="日志级别筛选"
            >
              {LOG_FILTER_OPTIONS.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  role="radio"
                  aria-checked={levelFilter === opt.id}
                  className={`beread-mac-segmented-btn${
                    levelFilter === opt.id ? ' is-active' : ''
                  }`}
                  onClick={() => setLevelFilter(opt.id)}
                >
                  {opt.label}
                </button>
              ))}
            </div>

            <div className="beread-log-toolbar-right">
              <input
                type="search"
                className="beread-log-search-input"
                placeholder="搜索关键词或模块…"
                aria-label="搜索日志"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
              />
              <button
                type="button"
                className="beread-mac-btn"
                disabled={isLoadingLogs}
                onClick={handleRefreshAll}
              >
                <ResetCounterClockwiseIcon size={13} />
                <span>{isLoadingLogs ? '刷新中…' : '刷新'}</span>
              </button>
            </div>
          </div>

          <div
            className="beread-log-viewer"
            role="log"
            aria-label="近期日志列表"
          >
            {isLoadingLogs && recentLogs.length === 0 ? (
              <div className="beread-log-empty">正在加载近期日志…</div>
            ) : filteredLogs.length === 0 ? (
              <div className="beread-log-empty">
                {recentLogs.length === 0
                  ? '暂无日志记录'
                  : '没有匹配当前筛选条件的日志'}
              </div>
            ) : (
              filteredLogs.map((entry, idx) => {
                const levelTag = normalizeLevelTag(entry.level);
                const levelClass = levelTag.toLowerCase();
                return (
                  <div
                    key={`${entry.timestamp}-${idx}`}
                    className="beread-log-row"
                  >
                    <span
                      className="beread-log-time"
                      title={entry.timestamp}
                    >
                      {formatCompactLogTime(entry.timestamp)}
                    </span>
                    <span className={`beread-log-level is-${levelClass}`}>
                      {levelTag}
                    </span>
                    <span
                      className="beread-log-target"
                      title={entry.target}
                    >
                      {entry.target || 'app'}
                    </span>
                    <span className="beread-log-message">{entry.message}</span>
                  </div>
                );
              })
            )}
          </div>
        </div>
      </div>
    </div>
  );
};

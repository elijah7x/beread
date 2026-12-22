import React from 'react';
import { useI18n } from '../i18n';
import { ChevronDownIcon, ChevronRightSmallIcon } from './ChromeIcons';

export function formatErrorMessage(err: unknown): string {
  return err instanceof Error && err.message ? err.message : String(err);
}

export interface SettingsPanelProps {
  title: string;
  className?: string;
  customHeader?: React.ReactNode;
  children: React.ReactNode;
}

export const SettingsPanel: React.FC<SettingsPanelProps> = ({
  title,
  className,
  customHeader,
  children,
}) => (
  <div
    className={`beread-settings-panel${className ? ` ${className}` : ''}`}
    role="tabpanel"
    aria-label={title}
  >
    {customHeader}
    {children}
  </div>
);

export interface SettingsSectionProps {
  title: string;
  headerAction?: React.ReactNode;
  useSectionHead?: boolean;
  cardRole?: React.AriaRole;
  cardAriaLabel?: string;
  children: React.ReactNode;
}

export const SettingsSection: React.FC<SettingsSectionProps> = ({
  title,
  headerAction,
  useSectionHead = false,
  cardRole,
  cardAriaLabel,
  children,
}) => (
  <div className="beread-settings-section">
    {useSectionHead || headerAction !== undefined ? (
      <div className="beread-settings-section-head">
        <h3 className="beread-settings-section-title">{title}</h3>
        {headerAction}
      </div>
    ) : (
      <h3 className="beread-settings-section-title">{title}</h3>
    )}
    <div
      className="beread-settings-card"
      role={cardRole}
      aria-label={cardAriaLabel}
    >
      {children}
    </div>
  </div>
);

export interface SettingsRowProps {
  label: React.ReactNode;
  description?: React.ReactNode;
  extraInfo?: React.ReactNode;
  alignTop?: boolean;
  children?: React.ReactNode;
}

export const SettingsRow: React.FC<SettingsRowProps> = ({
  label,
  description,
  extraInfo,
  alignTop = false,
  children,
}) => (
  <div className={`beread-settings-row${alignTop ? ' is-align-top' : ''}`}>
    <div className="beread-settings-row-info">
      <div className="beread-settings-row-label">{label}</div>
      {description != null && (
        <div className="beread-settings-row-desc">{description}</div>
      )}
      {extraInfo}
    </div>
    {children}
  </div>
);

export interface SettingsStorageRowProps {
  label: React.ReactNode;
  stat: React.ReactNode;
  note?: React.ReactNode;
  prefix?: React.ReactNode;
  alignTop?: boolean;
  children: React.ReactNode;
}

export const SettingsStorageRow: React.FC<SettingsStorageRowProps> = ({
  label,
  stat,
  note,
  prefix,
  alignTop = false,
  children,
}) => (
  <SettingsRow
    alignTop={alignTop}
    label={label}
    extraInfo={
      <>
        {prefix}
        <div className="beread-settings-row-desc is-storage-stat">{stat}</div>
        {note != null && <div className="beread-settings-row-desc">{note}</div>}
      </>
    }
  >
    <div className="beread-diag-row-actions">{children}</div>
  </SettingsRow>
);

export interface SettingsButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: 'default' | 'primary' | 'danger';
  dangerHover?: boolean;
}

export const SettingsButton: React.FC<SettingsButtonProps> = ({
  variant = 'default',
  dangerHover = false,
  className,
  type = 'button',
  ...rest
}) => (
  <button
    type={type}
    className={`beread-mac-btn${variant !== 'default' ? ` is-${variant}` : ''}${dangerHover ? ' is-danger-hover' : ''}${className ? ` ${className}` : ''}`}
    {...rest}
  />
);

export type SettingsDisclosureSummaryTone =
  | 'default'
  | 'syncing'
  | 'warning'
  | 'error';

export interface SettingsDisclosureTrayProps {
  title: React.ReactNode;
  subtitle?: React.ReactNode;
  summary?: React.ReactNode;
  summaryTone?: SettingsDisclosureSummaryTone;
  expanded: boolean;
  lockedOpen?: boolean;
  onToggle: () => void;
  children: React.ReactNode;
  ariaLabel?: string;
}

export const SettingsDisclosureTray: React.FC<SettingsDisclosureTrayProps> = ({
  title,
  subtitle,
  summary,
  summaryTone = 'default',
  expanded,
  lockedOpen = false,
  onToggle,
  children,
  ariaLabel,
}) => {
  const isExpanded = Boolean(lockedOpen || expanded);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    if (lockedOpen) return;
    if (e.key === 'ArrowRight' && !isExpanded) {
      e.preventDefault();
      onToggle();
    } else if (e.key === 'ArrowLeft' && isExpanded) {
      e.preventDefault();
      onToggle();
    }
  };

  const hasSummary = summary != null && summary !== '';

  return (
    <div
      className={`beread-disclosure-tray${isExpanded ? ' is-open' : ''}${lockedOpen ? ' is-locked' : ''}`}
    >
      <button
        type="button"
        className="beread-disclosure-header"
        aria-expanded={isExpanded}
        aria-label={ariaLabel}
        onClick={() => {
          if (!lockedOpen) onToggle();
        }}
        onKeyDown={handleKeyDown}
      >
        <span className="beread-disclosure-heading">
          <span className="beread-disclosure-title">{title}</span>
          {subtitle != null && subtitle !== '' && (
            <span className="beread-disclosure-subtitle">{subtitle}</span>
          )}
        </span>
        {hasSummary || !lockedOpen ? (
          <span className="beread-disclosure-trailing">
            {hasSummary && (
              <span
                className={`beread-disclosure-summary${
                  summaryTone !== 'default' ? ` is-${summaryTone}` : ''
                }`}
              >
                {summary}
              </span>
            )}
            {!lockedOpen && (
              <span
                className={`beread-disclosure-chevron${isExpanded ? ' is-open' : ''}`}
                aria-hidden="true"
              >
                <ChevronRightSmallIcon size={12} />
              </span>
            )}
          </span>
        ) : null}
      </button>

      {isExpanded && <div className="beread-disclosure-body">{children}</div>}
    </div>
  );
};

export interface SettingsBadgeProps {
  className: string;
  children: React.ReactNode;
}

export const SettingsBadge: React.FC<SettingsBadgeProps> = ({
  className,
  children,
}) => <span className={`beread-settings-badge ${className}`}>{children}</span>;

export interface SettingsNoticeProps {
  lines: string | ReadonlyArray<string> | null | undefined;
  tone?: 'warning' | 'error';
}

export const SettingsNotice: React.FC<SettingsNoticeProps> = ({
  lines,
  tone = 'warning',
}) => {
  const items = !lines ? [] : typeof lines === 'string' ? [lines] : lines;
  if (items.length === 0) return null;
  return (
    <div
      className={`beread-blocker-notice${tone === 'error' ? ' is-error' : ''}`}
      role={tone === 'error' ? 'alert' : 'status'}
    >
      {items.map((line) => (
        <div key={line} className="beread-blocker-notice-line">
          {line}
        </div>
      ))}
    </div>
  );
};

export interface SettingsEmptyStateProps {
  className: string;
  children: React.ReactNode;
}

export const SettingsEmptyState: React.FC<SettingsEmptyStateProps> = ({
  className,
  children,
}) => <div className={`beread-settings-empty ${className}`}>{children}</div>;

export interface SettingsBulletListProps {
  items: ReadonlyArray<string>;
  keyPrefix?: string;
}

export const SettingsBulletList: React.FC<SettingsBulletListProps> = ({
  items,
  keyPrefix = 'item',
}) => (
  <ul className="beread-release-detail-list">
    {items.map((item, idx) => (
      <li key={`${keyPrefix}-${idx}`}>{item}</li>
    ))}
  </ul>
);

export interface SettingsToggleProps {
  checked: boolean;
  ariaLabel: string;
  compact?: boolean;
  disabled?: boolean;
  onChange: (nextChecked: boolean) => void;
}

export const SettingsToggle: React.FC<SettingsToggleProps> = ({
  checked,
  ariaLabel,
  compact = false,
  disabled = false,
  onChange,
}) => (
  <button
    type="button"
    className={`beread-mac-switch${compact ? ' is-compact' : ''}`}
    role="switch"
    aria-checked={checked}
    aria-label={ariaLabel}
    disabled={disabled}
    onClick={() => {
      if (!disabled) onChange(!checked);
    }}
  >
    <span className="beread-mac-switch-knob" />
  </button>
);

export interface SettingsSegmentedOption<T extends string> {
  id: T;
  label: string;
}

export interface SettingsSegmentedSelectProps<T extends string> {
  options: ReadonlyArray<SettingsSegmentedOption<T>>;
  value: T;
  ariaLabel: string;
  compact?: boolean;
  disabled?: boolean;
  onChange: (nextValue: T) => void;
}

export function SettingsSegmentedSelect<T extends string>({
  options,
  value,
  ariaLabel,
  compact = false,
  disabled = false,
  onChange,
}: SettingsSegmentedSelectProps<T>): React.ReactElement {
  return (
    <div
      className={`beread-mac-segmented${compact ? ' is-compact' : ''}`}
      role="radiogroup"
      aria-label={ariaLabel}
    >
      {options.map((opt) => {
        const active = value === opt.id;
        return (
          <button
            key={opt.id}
            type="button"
            role="radio"
            aria-checked={active}
            disabled={disabled}
            className={`beread-mac-segmented-btn${active ? ' is-active' : ''}`}
            onClick={() => {
              if (!disabled) onChange(opt.id);
            }}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

export interface SettingsSelectButtonProps {
  buttonRef?: React.Ref<HTMLButtonElement>;
  label: string;
  ariaLabel: string;
  open: boolean;
  disabled?: boolean;
  title?: string;
  onClick: (e: React.MouseEvent<HTMLButtonElement>) => void;
}

export const SettingsSelectButton: React.FC<SettingsSelectButtonProps> = ({
  buttonRef,
  label,
  ariaLabel,
  open,
  disabled = false,
  title,
  onClick,
}) => (
  <button
    type="button"
    ref={buttonRef}
    className={`beread-provider-picker-btn${open ? ' is-open' : ''}`}
    aria-label={ariaLabel}
    aria-haspopup="menu"
    aria-expanded={open}
    disabled={disabled}
    title={title}
    onClick={onClick}
  >
    <span>{label}</span>
    <ChevronDownIcon size={12} />
  </button>
);

export interface SettingsInlineConfirmActionProps {
  confirming: boolean;
  busy?: boolean;
  triggerLabel: string;
  confirmLabel?: string;
  busyLabel?: string;
  cancelLabel?: string;
  triggerDisabled?: boolean;
  confirmDisabled?: boolean;
  cancelDisabled?: boolean;
  title?: string;
  onRequestConfirm: () => void;
  onConfirm: () => void;
  onCancel: () => void;
}

export const SettingsInlineConfirmAction: React.FC<
  SettingsInlineConfirmActionProps
> = ({
  confirming,
  busy = false,
  triggerLabel,
  confirmLabel,
  busyLabel,
  cancelLabel,
  triggerDisabled = false,
  confirmDisabled = busy,
  cancelDisabled = busy,
  title,
  onRequestConfirm,
  onConfirm,
  onCancel,
}) => {
  const { t } = useI18n();
  const resolvedConfirmLabel = confirmLabel ?? t('确认清理', 'Confirm Clean');
  const resolvedBusyLabel = busyLabel ?? t('清理中…', 'Cleaning…');
  const resolvedCancelLabel = cancelLabel ?? t('取消', 'Cancel');

  return confirming ? (
    <div className="beread-inline-confirm">
      <SettingsButton
        dangerHover
        disabled={confirmDisabled}
        title={title}
        onClick={onConfirm}
      >
        {busy ? resolvedBusyLabel : resolvedConfirmLabel}
      </SettingsButton>
      <SettingsButton disabled={cancelDisabled} onClick={onCancel}>
        {resolvedCancelLabel}
      </SettingsButton>
    </div>
  ) : (
    <SettingsButton
      dangerHover
      disabled={triggerDisabled}
      title={title}
      onClick={onRequestConfirm}
    >
      {triggerLabel}
    </SettingsButton>
  );
};

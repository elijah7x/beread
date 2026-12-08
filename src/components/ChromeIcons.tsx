import React from 'react';

export interface ChromeIconProps {
  size?: number;
  className?: string;
  style?: React.CSSProperties;
}

const BASE_SVG_PROPS = {
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.6,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
  'aria-hidden': true as const,
};

const TONE_PROPS = {
  className: 'beread-ic-tone',
  fill: 'currentColor',
  stroke: 'none',
  fillOpacity: 0.16,
};

const TONE_SUBTLE_PROPS = {
  className: 'beread-ic-tone beread-ic-tone-subtle',
  fill: 'currentColor',
  stroke: 'none',
  fillOpacity: 0.12,
};

const TONE_STRONG_PROPS = {
  className: 'beread-ic-tone beread-ic-tone-strong',
  fill: 'currentColor',
  stroke: 'none',
  fillOpacity: 0.22,
};

const HIER_PROPS = {
  className: 'beread-ic-hier',
  opacity: 0.5,
};

export const SidebarToggleIcon: React.FC<ChromeIconProps> = ({ size = 16, className }) => (
  <svg width={size} height={size} className={className} {...BASE_SVG_PROPS}>
    <path
      {...TONE_PROPS}
      d="M6 4H8.8V20H6C4.07 20 2.5 18.43 2.5 16.5V7.5C2.5 5.57 4.07 4 6 4Z"
    />
    <rect x="2.5" y="4" width="19" height="16" rx="3.5" />
    <path d="M8.8 4.2V19.8" />
    <path d="M4.65 8.5H6.65" />
    <path {...HIER_PROPS} d="M4.65 11.75H6.15" />
  </svg>
);

export const NewNoteIcon: React.FC<ChromeIconProps> = ({ size = 15, className }) => (
  <svg width={size} height={size} className={className} {...BASE_SVG_PROPS}>
    <path
      {...TONE_SUBTLE_PROPS}
      d="M7.2 3.5H15.3C17.07 3.5 18.5 4.93 18.5 6.7V11.3C18.08 11.18 17.65 11.1 17.2 11.1C13.83 11.1 11.1 13.83 11.1 17.2C11.1 18.48 11.49 19.66 12.16 20.5H7.2C5.43 20.5 4 19.07 4 17.3V6.7C4 4.93 5.43 3.5 7.2 3.5Z"
    />
    <circle {...TONE_STRONG_PROPS} cx="17.2" cy="17.2" r="4.3" />
    <path d="M12.2 20.5H7.2C5.43 20.5 4 19.07 4 17.3V6.7C4 4.93 5.43 3.5 7.2 3.5H15.3C17.07 3.5 18.5 4.93 18.5 6.7V11.1" />
    <path {...HIER_PROPS} d="M7.7 8.4H14.2" />
    <path {...HIER_PROPS} d="M7.7 12H11.2" />
    <path d="M17.2 14.5V19.9" />
    <path d="M14.5 17.2H19.9" />
  </svg>
);

export const NewFolderIcon: React.FC<ChromeIconProps> = ({ size = 15, className }) => (
  <svg width={size} height={size} className={className} {...BASE_SVG_PROPS}>
    <path
      {...TONE_PROPS}
      d="M2.5 9.4H21.5V16.75C21.5 18.52 20.22 19.8 18.45 19.8H5.55C3.78 19.8 2.5 18.52 2.5 16.75V9.4Z"
    />
    <path d="M2.5 7.4C2.5 5.63 3.78 4.4 5.55 4.4H8.05C9.02 4.4 9.65 4.74 10.32 5.42C10.95 6.06 11.42 6.4 12.45 6.4H18.45C20.22 6.4 21.5 7.68 21.5 9.45V16.75C21.5 18.52 20.22 19.8 18.45 19.8H5.55C3.78 19.8 2.5 18.52 2.5 16.75V7.4Z" />
    <path d="M12 10.5V15.9" />
    <path d="M9.3 13.2H14.7" />
  </svg>
);

export const CopyIcon: React.FC<ChromeIconProps> = ({ size = 15, className }) => (
  <svg width={size} height={size} className={className} {...BASE_SVG_PROPS}>
    <path
      {...TONE_PROPS}
      d="M6.3 3.3H12.2C13.86 3.3 15.2 4.64 15.2 6.3V8.2H11.2C9.54 8.2 8.2 9.54 8.2 11.2V16.2H6.3C4.64 16.2 3.3 14.86 3.3 13.2V6.3C3.3 4.64 4.64 3.3 6.3 3.3Z"
    />
    <path d="M15.2 8.2V6.3C15.2 4.64 13.86 3.3 12.2 3.3H6.3C4.64 3.3 3.3 4.64 3.3 6.3V13.2C3.3 14.86 4.64 16.2 6.3 16.2H8.2" />
    <rect x="8.2" y="8.2" width="12.5" height="12.5" rx="3" />
  </svg>
);

export const CopyRichTextIcon: React.FC<ChromeIconProps> = ({ size = 15, className }) => (
  <svg width={size} height={size} className={className} {...BASE_SVG_PROPS}>
    <path
      {...TONE_PROPS}
      d="M6.3 3.3H12.2C13.86 3.3 15.2 4.64 15.2 6.3V8.2H11.2C9.54 8.2 8.2 9.54 8.2 11.2V16.2H6.3C4.64 16.2 3.3 14.86 3.3 13.2V6.3C3.3 4.64 4.64 3.3 6.3 3.3Z"
    />
    <path d="M15.2 8.2V6.3C15.2 4.64 13.86 3.3 12.2 3.3H6.3C4.64 3.3 3.3 4.64 3.3 6.3V13.2C3.3 14.86 4.64 16.2 6.3 16.2H8.2" />
    <rect x="8.2" y="8.2" width="12.5" height="12.5" rx="3" />
    <path {...HIER_PROPS} d="M11.4 12.8H17.5" />
    <path {...HIER_PROPS} d="M11.4 16.2H15.3" />
  </svg>
);

export const MoveToFolderIcon: React.FC<ChromeIconProps> = ({ size = 15, className }) => (
  <svg width={size} height={size} className={className} {...BASE_SVG_PROPS}>
    <path
      {...TONE_PROPS}
      d="M2.5 9.4H21.5V16.75C21.5 18.52 20.22 19.8 18.45 19.8H5.55C3.78 19.8 2.5 18.52 2.5 16.75V9.4Z"
    />
    <path d="M2.5 7.4C2.5 5.63 3.78 4.4 5.55 4.4H8.05C9.02 4.4 9.65 4.74 10.32 5.42C10.95 6.06 11.42 6.4 12.45 6.4H18.45C20.22 6.4 21.5 7.68 21.5 9.45V16.75C21.5 18.52 20.22 19.8 18.45 19.8H5.55C3.78 19.8 2.5 18.52 2.5 16.75V7.4Z" />
    <path d="M8.4 13.2H15.4" />
    <path d="M12.7 10.5L15.4 13.2L12.7 15.9" />
  </svg>
);

export const OpenFolderIcon: React.FC<ChromeIconProps> = ({ size = 15, className }) => (
  <svg width={size} height={size} className={className} {...BASE_SVG_PROPS}>
    <path
      {...TONE_PROPS}
      d="M2.5 17.2L4.25 11.45C4.56 10.42 5.48 9.75 6.55 9.75H19.45C20.78 9.75 21.74 11.02 21.38 12.3L19.88 17.65C19.58 18.72 18.62 19.5 17.5 19.5H4.9C3.35 19.5 2.08 18.58 2.5 17.2Z"
    />
    <path d="M2.5 17.1V7.4C2.5 5.63 3.78 4.4 5.55 4.4H8.05C9.02 4.4 9.65 4.74 10.32 5.42C10.95 6.06 11.42 6.4 12.45 6.4H17.6C19.15 6.4 20.2 7.45 20.2 9V9.75" />
    <path d="M2.5 17.2L4.25 11.45C4.56 10.42 5.48 9.75 6.55 9.75H19.45C20.78 9.75 21.74 11.02 21.38 12.3L19.88 17.65C19.58 18.72 18.62 19.5 17.5 19.5H4.9C3.35 19.5 2.08 18.58 2.5 17.2Z" />
  </svg>
);

export const SearchIcon: React.FC<ChromeIconProps> = ({ size = 16, className }) => (
  <svg width={size} height={size} className={className} {...BASE_SVG_PROPS}>
    <circle {...TONE_SUBTLE_PROPS} cx="10.8" cy="10.8" r="6.8" />
    <circle cx="10.8" cy="10.8" r="6.8" />
    <path d="M15.85 15.85L20.4 20.4" />
  </svg>
);

export const CodeSourceIcon: React.FC<ChromeIconProps> = ({ size = 16, className }) => (
  <svg width={size} height={size} className={className} {...BASE_SVG_PROPS}>
    <path {...TONE_SUBTLE_PROPS} d="M7.6 8.2L3.9 12L7.6 15.8Z" />
    <path {...TONE_SUBTLE_PROPS} d="M16.4 8.2L20.1 12L16.4 15.8Z" />
    <path d="M7.75 7.4L3.65 11.25C3.22 11.66 3.22 12.34 3.65 12.75L7.75 16.6" />
    <path d="M16.25 7.4L20.35 11.25C20.78 11.66 20.78 12.34 20.35 12.75L16.25 16.6" />
    <path d="M13.85 5.5L10.15 18.5" />
  </svg>
);

export const ReadingBookIcon: React.FC<ChromeIconProps> = ({ size = 16, className }) => (
  <svg width={size} height={size} className={className} {...BASE_SVG_PROPS}>
    <path
      {...TONE_SUBTLE_PROPS}
      d="M12 6.8C10.5 5.15 8.35 4.4 5.5 4.4H4.6C3.44 4.4 2.5 5.34 2.5 6.5V16.9C2.5 18.06 3.44 19 4.6 19H6.2C8.75 19 10.65 19.65 12 21V6.8Z"
    />
    <path d="M12 6.8C10.5 5.15 8.35 4.4 5.5 4.4H4.6C3.44 4.4 2.5 5.34 2.5 6.5V16.9C2.5 18.06 3.44 19 4.6 19H6.2C8.75 19 10.65 19.65 12 21" />
    <path d="M12 6.8C13.5 5.15 15.65 4.4 18.5 4.4H19.4C20.56 4.4 21.5 5.34 21.5 6.5V16.9C21.5 18.06 20.56 19 19.4 19H17.8C15.25 19 13.35 19.65 12 21" />
    <path d="M12 6.8V20.8" />
  </svg>
);

export const SettingsGearIcon: React.FC<ChromeIconProps> = ({ size = 16, className }) => (
  <svg width={size} height={size} className={className} {...BASE_SVG_PROPS}>
    <path
      {...TONE_PROPS}
      fillRule="evenodd"
      d="M12.22 2.4h-.44a1.9 1.9 0 0 0-1.9 1.9v.17a1.9 1.9 0 0 1-.96 1.66l-.41.24a1.9 1.9 0 0 1-1.92 0l-.14-.08a1.9 1.9 0 0 0-2.62.7l-.21.36a1.9 1.9 0 0 0 .7 2.62l.14.09a1.9 1.9 0 0 1 .96 1.65v.49a1.9 1.9 0 0 1-.96 1.67l-.14.09a1.9 1.9 0 0 0-.7 2.62l.21.36a1.9 1.9 0 0 0 2.62.7l.14-.08a1.9 1.9 0 0 1 1.92 0l.41.24a1.9 1.9 0 0 1 .96 1.66v.17a1.9 1.9 0 0 0 1.9 1.9h.44a1.9 1.9 0 0 0 1.9-1.9v-.17a1.9 1.9 0 0 1 .96-1.66l.41-.24a1.9 1.9 0 0 1 1.92 0l.14.08a1.9 1.9 0 0 0 2.62-.7l.21-.37a1.9 1.9 0 0 0-.7-2.62l-.14-.08a1.9 1.9 0 0 1-.96-1.67v-.48a1.9 1.9 0 0 1 .96-1.67l.14-.09a1.9 1.9 0 0 0 .7-2.62l-.21-.36a1.9 1.9 0 0 0-2.62-.7l-.14.08a1.9 1.9 0 0 1-1.92 0l-.41-.24a1.9 1.9 0 0 1-.96-1.66V4.3a1.9 1.9 0 0 0-1.9-1.9ZM12 9A3 3 0 1 0 12 15A3 3 0 1 0 12 9Z"
    />
    <path d="M12.22 2.4h-.44a1.9 1.9 0 0 0-1.9 1.9v.17a1.9 1.9 0 0 1-.96 1.66l-.41.24a1.9 1.9 0 0 1-1.92 0l-.14-.08a1.9 1.9 0 0 0-2.62.7l-.21.36a1.9 1.9 0 0 0 .7 2.62l.14.09a1.9 1.9 0 0 1 .96 1.65v.49a1.9 1.9 0 0 1-.96 1.67l-.14.09a1.9 1.9 0 0 0-.7 2.62l.21.36a1.9 1.9 0 0 0 2.62.7l.14-.08a1.9 1.9 0 0 1 1.92 0l.41.24a1.9 1.9 0 0 1 .96 1.66v.17a1.9 1.9 0 0 0 1.9 1.9h.44a1.9 1.9 0 0 0 1.9-1.9v-.17a1.9 1.9 0 0 1 .96-1.66l.41-.24a1.9 1.9 0 0 1 1.92 0l.14.08a1.9 1.9 0 0 0 2.62-.7l.21-.37a1.9 1.9 0 0 0-.7-2.62l-.14-.08a1.9 1.9 0 0 1-.96-1.67v-.48a1.9 1.9 0 0 1 .96-1.67l.14-.09a1.9 1.9 0 0 0 .7-2.62l-.21-.36a1.9 1.9 0 0 0-2.62-.7l-.14.08a1.9 1.9 0 0 1-1.92 0l-.41-.24a1.9 1.9 0 0 1-.96-1.66V4.3a1.9 1.9 0 0 0-1.9-1.9Z" />
    <circle cx="12" cy="12" r="3" />
  </svg>
);

export const TivanoFolderIcon: React.FC<ChromeIconProps> = ({ size = 16, className }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    className={className}
    aria-hidden="true"
  >
    <path
      fill="currentColor"
      fillOpacity={0.84}
      fillRule="evenodd"
      d="M1.3 8.59V6.25C1.3 4.48 2.28 3.4 3.98 3.4H6.37C7.29 3.4 7.83 3.65 8.48 4.24C9.17 4.87 9.56 5.14 10.5 5.14H19.77C21.68 5.14 22.7 6.19 22.7 8.08V8.59ZM3.06 8.59H20.94V8.04C20.94 7.47 20.54 7.1 19.94 7.1H4.06C3.46 7.1 3.06 7.47 3.06 8.04Z"
    />
    <path
      fill="currentColor"
      fillOpacity={0.48}
      d="M1.3 8.59H22.7V17.67C22.7 19.57 21.68 20.6 19.77 20.6H4.23C2.33 20.6 1.3 19.57 1.3 17.67Z"
    />
  </svg>
);

export const CloudBadgeIcon: React.FC<ChromeIconProps> = ({ size = 12, className }) => (
  <svg width={size} height={size} className={className} {...BASE_SVG_PROPS}>
    <path
      {...TONE_PROPS}
      d="M7.2 18.5H17.2C19.58 18.5 21.5 16.65 21.5 14.35C21.5 12.2 19.85 10.45 17.75 10.22C17.15 7.25 14.55 5 11.45 5C7.9 5 5.05 7.85 5.05 11.4C5.05 11.55 5.06 11.7 5.08 11.85C3.55 12.42 2.5 13.88 2.5 15.55C2.5 17.2 3.85 18.5 5.5 18.5H7.2Z"
    />
    <path d="M7.2 18.5H17.2C19.58 18.5 21.5 16.65 21.5 14.35C21.5 12.2 19.85 10.45 17.75 10.22C17.15 7.25 14.55 5 11.45 5C7.9 5 5.05 7.85 5.05 11.4C5.05 11.55 5.06 11.7 5.08 11.85C3.55 12.42 2.5 13.88 2.5 15.55C2.5 17.2 3.85 18.5 5.5 18.5H7.2Z" />
  </svg>
);

export const PinIcon: React.FC<ChromeIconProps> = ({ size = 12, className }) => (
  <svg width={size} height={size} className={className} {...BASE_SVG_PROPS}>
    <path
      {...TONE_PROPS}
      d="M9.2 10.6a2 2 0 0 1-1.08 1.76l-1.56.82a1.8 1.8 0 0 0-.96 1.6v.42a1.2 1.2 0 0 0 1.2 1.2h10.4a1.2 1.2 0 0 0 1.2-1.2v-.42a1.8 1.8 0 0 0-.96-1.6l-1.56-.82a2 2 0 0 1-1.08-1.76V6.8a1 1 0 0 1 1-1 1.7 1.7 0 0 0 0-3.4H8.2a1.7 1.7 0 0 0 0 3.4 1 1 0 0 1 1 1Z"
    />
    <path d="M12 16.4V21.5" />
    <path d="M9.2 10.6a2 2 0 0 1-1.08 1.76l-1.56.82a1.8 1.8 0 0 0-.96 1.6v.42a1.2 1.2 0 0 0 1.2 1.2h10.4a1.2 1.2 0 0 0 1.2-1.2v-.42a1.8 1.8 0 0 0-.96-1.6l-1.56-.82a2 2 0 0 1-1.08-1.76V6.8a1 1 0 0 1 1-1 1.7 1.7 0 0 0 0-3.4H8.2a1.7 1.7 0 0 0 0 3.4 1 1 0 0 1 1 1Z" />
  </svg>
);

export const TabPinIcon: React.FC<ChromeIconProps> = ({ size = 12, className }) => (
  <PinIcon size={size} className={className} />
);

export const CloseIcon: React.FC<ChromeIconProps> = ({ size = 12, className }) => (
  <svg width={size} height={size} className={className} {...BASE_SVG_PROPS}>
    <path d="M6.5 6.5L17.5 17.5" />
    <path d="M17.5 6.5L6.5 17.5" />
  </svg>
);

export const PlusSmallIcon: React.FC<ChromeIconProps> = ({ size = 13, className }) => (
  <svg width={size} height={size} className={className} {...BASE_SVG_PROPS}>
    <path d="M12 5.2V18.8" />
    <path d="M5.2 12H18.8" />
  </svg>
);

export const TabPlusIcon: React.FC<ChromeIconProps> = ({ size = 13, className }) => (
  <PlusSmallIcon size={size} className={className} />
);

export const ChevronDownIcon: React.FC<ChromeIconProps> = ({ size = 12, className }) => (
  <svg width={size} height={size} className={className} {...BASE_SVG_PROPS}>
    <path d="M6.2 9.2L11.35 14.35C11.71 14.71 12.29 14.71 12.65 14.35L17.8 9.2" />
  </svg>
);

export const TabChevronDownIcon: React.FC<ChromeIconProps> = ({ size = 12, className }) => (
  <ChevronDownIcon size={size} className={className} />
);

export const TabsOverviewIcon: React.FC<ChromeIconProps> = ({ size = 15, className, style }) => (
  <svg width={size} height={size} className={className} style={style} {...BASE_SVG_PROPS}>
    <rect {...TONE_SUBTLE_PROPS} x="4" y="7.5" width="13" height="12" rx="2.8" />
    <path d="M8.2 4.5H17.2C18.75 4.5 20 5.75 20 7.3V15.2" />
    <rect x="4" y="7.5" width="13" height="12" rx="2.8" />
    <path {...HIER_PROPS} d="M7 11.2H14" />
  </svg>
);

export const CollapseAllIcon: React.FC<ChromeIconProps> = ({ size = 16, className }) => (
  <svg width={size} height={size} className={className} {...BASE_SVG_PROPS}>
    <path d="M7.2 5.2L11.4 9.3C11.73 9.63 12.27 9.63 12.6 9.3L16.8 5.2" />
    <path
      {...HIER_PROPS}
      d="M7.2 18.8L11.4 14.7C11.73 14.37 12.27 14.37 12.6 14.7L16.8 18.8"
    />
  </svg>
);

export const SortOrderIcon: React.FC<ChromeIconProps> = ({ size = 16, className }) => (
  <svg width={size} height={size} className={className} {...BASE_SVG_PROPS}>
    <path d="M7.5 19V5" />
    <path d="M4.2 8.3L7.5 5L10.8 8.3" />
    <path {...HIER_PROPS} d="M16.5 5V19" />
    <path {...HIER_PROPS} d="M13.2 15.7L16.5 19L19.8 15.7" />
  </svg>
);

export const NavBackIcon: React.FC<ChromeIconProps> = ({ size = 16, className }) => (
  <svg width={size} height={size} className={className} {...BASE_SVG_PROPS}>
    <path d="M14.75 6L9.15 11.35C8.78 11.71 8.78 12.29 9.15 12.65L14.75 18" />
  </svg>
);

export const NavForwardIcon: React.FC<ChromeIconProps> = ({ size = 16, className }) => (
  <svg width={size} height={size} className={className} {...BASE_SVG_PROPS}>
    <path d="M9.25 6L14.85 11.35C15.22 11.71 15.22 12.29 14.85 12.65L9.25 18" />
  </svg>
);

export const FocusModeIcon: React.FC<ChromeIconProps> = ({ size = 16, className }) => (
  <svg width={size} height={size} className={className} {...BASE_SVG_PROPS}>
    <circle {...TONE_STRONG_PROPS} cx="12" cy="12" r="2.7" />
    <circle cx="12" cy="12" r="2.7" />
    <path d="M3.8 8.4V6.8C3.8 5.14 5.14 3.8 6.8 3.8H8.4" />
    <path d="M15.6 3.8H17.2C18.86 3.8 20.2 5.14 20.2 6.8V8.4" />
    <path d="M20.2 15.6V17.2C20.2 18.86 18.86 20.2 17.2 20.2H15.6" />
    <path d="M8.4 20.2H6.8C5.14 20.2 3.8 18.86 3.8 17.2V15.6" />
  </svg>
);

export const ShareExportIcon: React.FC<ChromeIconProps> = ({ size = 16, className }) => (
  <svg width={size} height={size} className={className} {...BASE_SVG_PROPS}>
    <path
      {...TONE_PROPS}
      d="M4.5 13.8H19.5V17.2C19.5 19.02 18.02 20.5 16.2 20.5H7.8C5.98 20.5 4.5 19.02 4.5 17.2V13.8Z"
    />
    <path d="M12 14.4V3.8" />
    <path d="M8.1 7.6L11.55 4.15C11.8 3.9 12.2 3.9 12.45 4.15L15.9 7.6" />
    <path d="M4.5 12V17.2C4.5 19.02 5.98 20.5 7.8 20.5H16.2C18.02 20.5 19.5 19.02 19.5 17.2V12" />
  </svg>
);

export const ExportHtmlIcon: React.FC<ChromeIconProps> = ({ size = 15, className }) => (
  <ShareExportIcon size={size} className={className} />
);

export const ExportPdfIcon: React.FC<ChromeIconProps> = ({ size = 15, className }) => (
  <svg width={size} height={size} className={className} {...BASE_SVG_PROPS}>
    <rect {...TONE_SUBTLE_PROPS} x="4.5" y="3" width="15" height="18" rx="3.2" />
    <rect x="4.5" y="3" width="15" height="18" rx="3.2" />
    <path d="M12 7.8V15.4" />
    <path d="M8.85 12.45L11.55 15.15C11.8 15.4 12.2 15.4 12.45 15.15L15.15 12.45" />
  </svg>
);

export const OutlineListIcon: React.FC<ChromeIconProps> = ({ size = 16, className }) => (
  <svg width={size} height={size} className={className} {...BASE_SVG_PROPS}>
    <rect {...TONE_PROPS} x="3.2" y="4.5" width="3.2" height="15" rx="1.6" />
    <path d="M4.5 6.5H19.5" />
    <path d="M9.5 12H19.5" />
    <path d="M12.5 17.5H19.5" />
    <circle {...HIER_PROPS} cx="5.4" cy="12" r="1.2" fill="currentColor" stroke="none" />
    <circle {...HIER_PROPS} cx="8.4" cy="17.5" r="1.2" fill="currentColor" stroke="none" />
  </svg>
);

export const MoreHorizontalIcon: React.FC<ChromeIconProps> = ({ size = 16, className }) => (
  <svg width={size} height={size} className={className} {...BASE_SVG_PROPS}>
    <circle cx="5.5" cy="12" r="1.55" fill="currentColor" stroke="none" />
    <circle cx="12" cy="12" r="1.55" fill="currentColor" stroke="none" />
    <circle cx="18.5" cy="12" r="1.55" fill="currentColor" stroke="none" />
  </svg>
);

export const ChevronRightSmallIcon: React.FC<ChromeIconProps> = ({ size = 12, className }) => (
  <svg width={size} height={size} className={className} {...BASE_SVG_PROPS}>
    <path d="M9.2 6.2L14.35 11.35C14.71 11.71 14.71 12.29 14.35 12.65L9.2 17.8" />
  </svg>
);

export const ChevronUpSmallIcon: React.FC<ChromeIconProps> = ({ size = 12, className }) => (
  <svg width={size} height={size} className={className} {...BASE_SVG_PROPS}>
    <path d="M6.2 14.8L11.35 9.65C11.71 9.29 12.29 9.29 12.65 9.65L17.8 14.8" />
  </svg>
);

export const FileDocIcon: React.FC<ChromeIconProps> = ({ size = 15, className }) => (
  <svg width={size} height={size} className={className} {...BASE_SVG_PROPS}>
    <rect {...TONE_SUBTLE_PROPS} x="4.5" y="3" width="15" height="18" rx="3.2" />
    <rect x="4.5" y="3" width="15" height="18" rx="3.2" />
    <path {...HIER_PROPS} d="M8.3 9H15.7" />
    <path {...HIER_PROPS} d="M8.3 13H13.4" />
  </svg>
);

export const CheckmarkIcon: React.FC<ChromeIconProps> = ({ size = 14, className }) => (
  <svg width={size} height={size} className={className} {...BASE_SVG_PROPS}>
    <path d="M4.8 12.6L9.1 16.9C9.45 17.25 10.02 17.25 10.37 16.9L19.4 7.6" />
  </svg>
);

export const ArrowBackIcon: React.FC<ChromeIconProps> = ({ size = 16, className }) => (
  <svg width={size} height={size} className={className} {...BASE_SVG_PROPS}>
    <path d="M19.2 12H5.2" />
    <path d="M10.8 6.4L5.55 11.45C5.24 11.75 5.24 12.25 5.55 12.55L10.8 17.6" />
  </svg>
);

export const TrashIcon: React.FC<ChromeIconProps> = ({ size = 15, className }) => (
  <svg width={size} height={size} className={className} {...BASE_SVG_PROPS}>
    <path
      {...TONE_PROPS}
      d="M5.8 6.2H18.2L17.32 18.25C17.2 19.8 15.92 21 14.36 21H9.64C8.08 21 6.8 19.8 6.68 18.25L5.8 6.2Z"
    />
    <path d="M3.8 6.2H20.2" />
    <path d="M9 6.2V4.7C9 3.76 9.76 3 10.7 3H13.3C14.24 3 15 3.76 15 4.7V6.2" />
    <path d="M5.8 6.2L6.68 18.25C6.8 19.8 8.08 21 9.64 21H14.36C15.92 21 17.2 19.8 17.32 18.25L18.2 6.2" />
    <path d="M10 10.2V16.8" />
    <path d="M14 10.2V16.8" />
  </svg>
);

export const EditPenIcon: React.FC<ChromeIconProps> = ({ size = 15, className }) => (
  <svg width={size} height={size} className={className} {...BASE_SVG_PROPS}>
    <path
      {...TONE_STRONG_PROPS}
      d="M14.6 6L16.95 3.65a2.3 2.3 0 0 1 3.25 3.25L17.85 9.25Z"
    />
    <path
      {...TONE_SUBTLE_PROPS}
      d="M14.6 6L17.85 9.25L8.65 18.45a3 3 0 0 1-1.28.76L4.95 16.79a3 3 0 0 1 .76-1.28Z"
    />
    <path d="M16.95 3.65a2.3 2.3 0 0 1 3.25 3.25L8.65 18.45a3 3 0 0 1-1.28.76l-3.25.96a.6.6 0 0 1-.75-.75l.96-3.25a3 3 0 0 1 .76-1.28L16.95 3.65Z" />
    <path d="M14.6 6L17.85 9.25" />
  </svg>
);

export const ExternalRevealIcon: React.FC<ChromeIconProps> = ({ size = 15, className }) => (
  <svg width={size} height={size} className={className} {...BASE_SVG_PROPS}>
    <path
      {...TONE_SUBTLE_PROPS}
      d="M7.2 5.2H11.5L18.8 12.5V16.8C18.8 18.57 17.37 20 15.6 20H7.2C5.43 20 4 18.57 4 16.8V8.4C4 6.63 5.43 5.2 7.2 5.2Z"
    />
    <path d="M11.5 5.2H7.2C5.43 5.2 4 6.63 4 8.4V16.8C4 18.57 5.43 20 7.2 20H15.6C17.37 20 18.8 18.57 18.8 16.8V12.5" />
    <path d="M14.5 4H20V9.5" />
    <path d="M19.6 4.4L11.2 12.8" />
  </svg>
);

export const SyncIcon: React.FC<ChromeIconProps> = ({ size = 15, className }) => (
  <svg width={size} height={size} className={className} {...BASE_SVG_PROPS}>
    <circle {...TONE_SUBTLE_PROPS} cx="12" cy="12" r="7.5" />
    <path d="M19.8 12A7.8 7.8 0 1 1 17.5 6.5L19.8 8.8" />
    <path d="M19.8 4.4V8.8H15.4" />
  </svg>
);

export const ResetCounterClockwiseIcon: React.FC<ChromeIconProps> = ({ size = 15, className }) => (
  <svg width={size} height={size} className={className} {...BASE_SVG_PROPS}>
    <circle {...TONE_SUBTLE_PROPS} cx="12" cy="12" r="7.5" />
    <path d="M4.2 12A7.8 7.8 0 1 0 6.5 6.5L4.2 8.8" />
    <path d="M4.2 4.4V8.8H8.6" />
  </svg>
);

export const SlidersIcon: React.FC<ChromeIconProps> = ({ size = 16, className }) => (
  <svg width={size} height={size} className={className} {...BASE_SVG_PROPS}>
    <circle {...TONE_STRONG_PROPS} cx="9" cy="6" r="2.2" />
    <circle {...TONE_STRONG_PROPS} cx="15.4" cy="12" r="2.2" />
    <circle {...TONE_STRONG_PROPS} cx="10.2" cy="18" r="2.2" />
    <path d="M3.5 6H6.8" />
    <path d="M11.2 6H20.5" />
    <circle cx="9" cy="6" r="2.2" />
    <path d="M3.5 12H13.2" />
    <path d="M17.6 12H20.5" />
    <circle cx="15.4" cy="12" r="2.2" />
    <path d="M3.5 18H8" />
    <path d="M12.4 18H20.5" />
    <circle cx="10.2" cy="18" r="2.2" />
  </svg>
);

export function SparklesAiIcon({ size = 16, className, style }: ChromeIconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      className={className}
      style={style}
      aria-hidden="true"
      data-icon="ai-1"
    >
      <path
        d="M6.8 4.6H12.4C12.0 7.7 13.8 10.6 17.4 11.4V17.4C17.4 18.85 16.25 20.0 14.8 20.0H6.6C5.15 20.0 4.0 18.85 4.0 17.4V7.4C4.0 5.85 5.25 4.6 6.8 4.6Z"
        fill="currentColor"
        fillOpacity={0.13}
      />
      <path
        d="M6.6 20.0H14.8C16.25 20.0 17.4 18.85 17.4 17.4V16.2C15.9 17.3 13.8 17.7 10.8 17.7H6.2C4.95 17.7 4.0 18.55 4.0 17.4C4.0 18.85 5.15 20.0 6.6 20.0Z"
        fill="var(--beread-ai-icon-accent, var(--beread-accent-primary))"
        fillOpacity={0.24}
      />
      <path
        d="M11.6 4.6H6.8C5.25 4.6 4.0 5.85 4.0 7.4V17.2C4.0 18.75 5.25 20.0 6.8 20.0H14.8C16.25 20.0 17.4 18.85 17.4 17.4V13.2"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.65}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M7.3 12.6H11.9M7.3 15.8H13.4"
        fill="none"
        stroke="var(--beread-ai-icon-accent, var(--beread-accent-primary))"
        strokeWidth={1.5}
        strokeLinecap="round"
        opacity={0.68}
      />
      <path
        d="M16.5 2.7C17.15 5.65 18.35 6.85 21.3 7.5C18.35 8.15 17.15 9.35 16.5 12.3C15.85 9.35 14.65 8.15 11.7 7.5C14.65 6.85 15.85 5.65 16.5 2.7Z"
        fill="var(--beread-ai-icon-accent, var(--beread-accent-primary))"
      />
      <circle
        cx="19.8"
        cy="12.2"
        r="1.05"
        fill="var(--beread-ai-icon-accent, var(--beread-accent-primary))"
        opacity={0.72}
      />
    </svg>
  );
}

export const DatabaseIcon: React.FC<ChromeIconProps> = ({ size = 16, className }) => (
  <svg width={size} height={size} className={className} {...BASE_SVG_PROPS}>
    <ellipse {...TONE_STRONG_PROPS} cx="12" cy="6" rx="7.6" ry="2.8" />
    <path
      {...TONE_SUBTLE_PROPS}
      d="M4.4 6V18C4.4 19.55 7.8 20.8 12 20.8C16.2 20.8 19.6 19.55 19.6 18V6C19.6 7.55 16.2 8.8 12 8.8C7.8 8.8 4.4 7.55 4.4 6Z"
    />
    <ellipse cx="12" cy="6" rx="7.6" ry="2.8" />
    <path d="M4.4 6V18C4.4 19.55 7.8 20.8 12 20.8C16.2 20.8 19.6 19.55 19.6 18V6" />
    <path d="M4.4 12C4.4 13.55 7.8 14.8 12 14.8C16.2 14.8 19.6 13.55 19.6 12" />
  </svg>
);

export const KeyboardIcon: React.FC<ChromeIconProps> = ({ size = 16, className }) => (
  <svg width={size} height={size} className={className} {...BASE_SVG_PROPS}>
    <rect {...TONE_SUBTLE_PROPS} x="2.5" y="5" width="19" height="14" rx="3.2" />
    <rect x="2.5" y="5" width="19" height="14" rx="3.2" />
    <circle cx="6.6" cy="9.2" r="0.95" fill="currentColor" stroke="none" />
    <circle cx="10.2" cy="9.2" r="0.95" fill="currentColor" stroke="none" />
    <circle cx="13.8" cy="9.2" r="0.95" fill="currentColor" stroke="none" />
    <circle cx="17.4" cy="9.2" r="0.95" fill="currentColor" stroke="none" />
    <circle {...HIER_PROPS} cx="8.4" cy="12.4" r="0.95" fill="currentColor" stroke="none" />
    <circle {...HIER_PROPS} cx="12" cy="12.4" r="0.95" fill="currentColor" stroke="none" />
    <circle {...HIER_PROPS} cx="15.6" cy="12.4" r="0.95" fill="currentColor" stroke="none" />
    <path d="M8 15.6H16" />
  </svg>
);

export const InfoCircleIcon: React.FC<ChromeIconProps> = ({ size = 16, className }) => (
  <svg width={size} height={size} className={className} {...BASE_SVG_PROPS}>
    <circle {...TONE_SUBTLE_PROPS} cx="12" cy="12" r="9" />
    <circle cx="12" cy="12" r="9" />
    <path d="M12 11.4V16.2" />
    <circle cx="12" cy="8.1" r="1.05" fill="currentColor" stroke="none" />
  </svg>
);

export const ActivityPulseIcon: React.FC<ChromeIconProps> = ({ size = 16, className }) => (
  <svg width={size} height={size} className={className} {...BASE_SVG_PROPS}>
    <path {...TONE_SUBTLE_PROPS} d="M5.6 12L9 4.4L14.8 19.2L17.8 12Z" />
    <path d="M2.5 12H5.2C5.85 12 6.44 11.6 6.68 10.98L8.85 5.2C9.04 4.7 9.75 4.72 9.91 5.23L14.08 18.77C14.24 19.28 14.95 19.3 15.15 18.8L17.32 13.02C17.56 12.4 18.15 12 18.8 12H21.5" />
  </svg>
);

export const WarningTriangleIcon: React.FC<ChromeIconProps> = ({ size = 16, className }) => (
  <svg width={size} height={size} className={className} {...BASE_SVG_PROPS}>
    <path
      {...TONE_PROPS}
      d="M10.18 4.42a2.1 2.1 0 0 1 3.64 0l7.02 12.16A2.1 2.1 0 0 1 19.02 19.7H4.98a2.1 2.1 0 0 1-1.82-3.12L10.18 4.42Z"
    />
    <path d="M10.18 4.42a2.1 2.1 0 0 1 3.64 0l7.02 12.16A2.1 2.1 0 0 1 19.02 19.7H4.98a2.1 2.1 0 0 1-1.82-3.12L10.18 4.42Z" />
    <path d="M12 9.4V13.4" />
    <circle cx="12" cy="16.4" r="1.05" fill="currentColor" stroke="none" />
  </svg>
);

export const ArrowUpSendIcon: React.FC<ChromeIconProps> = ({ size = 15, className }) => (
  <svg width={size} height={size} className={className} {...BASE_SVG_PROPS}>
    <path d="M12 19.2V5.2" />
    <path d="M6.4 10.8L11.45 5.75C11.75 5.45 12.25 5.45 12.55 5.75L17.6 10.8" />
  </svg>
);

export const StopSquareIcon: React.FC<ChromeIconProps> = ({ size = 14, className }) => (
  <svg width={size} height={size} className={className} {...BASE_SVG_PROPS}>
    <rect {...TONE_STRONG_PROPS} x="5.5" y="5.5" width="13" height="13" rx="3.2" />
    <rect x="5.5" y="5.5" width="13" height="13" rx="3.2" />
  </svg>
);

export const AtMentionIcon: React.FC<ChromeIconProps> = ({ size = 15, className }) => (
  <svg width={size} height={size} className={className} {...BASE_SVG_PROPS}>
    <circle {...TONE_PROPS} cx="12" cy="12" r="3.6" />
    <circle cx="12" cy="12" r="3.6" />
    <path d="M15.6 8.6V12.8A2.6 2.6 0 0 0 20.8 12.8V12A8.8 8.8 0 1 0 17.1 19.15" />
  </svg>
);

export const HistoryClockIcon: React.FC<ChromeIconProps> = ({ size = 15, className }) => (
  <svg width={size} height={size} className={className} {...BASE_SVG_PROPS}>
    <circle {...TONE_SUBTLE_PROPS} cx="12" cy="12" r="8.2" />
    <path d="M3.8 12A8.2 8.2 0 1 0 6.2 6.2L3.8 8.6" />
    <path d="M3.8 4.4V8.6H8" />
    <path d="M12 7.6V12.2L15.1 14" />
  </svg>
);

export const BookReadIcon: React.FC<ChromeIconProps> = ({ size = 15, className }) => (
  <ReadingBookIcon size={size} className={className} />
);

export const VisualEditIcon: React.FC<ChromeIconProps> = ({ size = 15, className }) => (
  <svg width={size} height={size} className={className} {...BASE_SVG_PROPS}>
    <path
      {...TONE_SUBTLE_PROPS}
      d="M6.5 3.8H11.8L20.2 12.2V17.5C20.2 19.32 18.72 20.8 16.9 20.8H6.5C4.68 20.8 3.2 19.32 3.2 17.5V7.1C3.2 5.28 4.68 3.8 6.5 3.8Z"
    />
    <path d="M11.8 3.8H6.5C4.68 3.8 3.2 5.28 3.2 7.1V17.5C3.2 19.32 4.68 20.8 6.5 20.8H16.9C18.72 20.8 20.2 19.32 20.2 17.5V12.2" />
    <path
      {...TONE_STRONG_PROPS}
      d="M17.65 3.35a2.12 2.12 0 0 1 3 3L12.15 14.85a2.6 2.6 0 0 1-1.12.66l-2.66.76a.52.52 0 0 1-.64-.64l.76-2.66a2.6 2.6 0 0 1 .66-1.12L17.65 3.35Z"
    />
    <path d="M17.65 3.35a2.12 2.12 0 0 1 3 3L12.15 14.85a2.6 2.6 0 0 1-1.12.66l-2.66.76a.52.52 0 0 1-.64-.64l.76-2.66a2.6 2.6 0 0 1 .66-1.12L17.65 3.35Z" />
    <path {...HIER_PROPS} d="M15.65 5.35L18.65 8.35" />
  </svg>
);

export const SourceCodeIcon: React.FC<ChromeIconProps> = ({ size = 15, className }) => (
  <CodeSourceIcon size={size} className={className} />
);

export const SettingsBackMark: React.FC<{ className?: string }> = ({ className }) => (
  <svg
    width={7.8}
    height={9}
    viewBox="0 0 7.8 9"
    fill="currentColor"
    aria-hidden="true"
    focusable="false"
    className={className}
  >
    <path d="M0.98 3.935Q3.767 1.884 6.843 0.552Q7.8 0 7.216 0.887L5.491 3.506Q4.836 4.5 5.491 5.494L7.216 8.113Q7.8 9 6.843 8.448Q3.767 7.116 0.98 5.065Q0 4.5 0.98 3.935Z" />
  </svg>
);

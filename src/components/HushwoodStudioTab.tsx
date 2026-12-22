import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { t as translate, useI18n } from '../i18n';
import { isTauriRuntime } from '../services/bridge';
import { copyTextToClipboard } from '../utils/clipboard';
import { HushwoodForestBackdrop } from './HushwoodForestBackdrop';
import hushwoodBrandSealSvg from '../assets/hushwood-brand/hushwood-brand-seal.svg';
import hushwoodWordmarkSvg from '../assets/hushwood-brand/hushwood-wordmark.svg';
import hushwoodCircleGoSvg from '../assets/hushwood-brand/hushwood-circle-go.svg';
import hushwoodCircleMailSvg from '../assets/hushwood-brand/hushwood-circle-mail.svg';
import totemTivanoMono from '../assets/hushwood-brand/family-totem-tivano.svg';
import totemTivanoColor from '../assets/hushwood-brand/family-totem-tivano-color.svg';
import totemTokenTakenMono from '../assets/hushwood-brand/family-totem-token-taken.svg';
import totemTokenTakenColor from '../assets/hushwood-brand/family-totem-token-taken-color.svg';
import totemTurnaMono from '../assets/hushwood-brand/family-totem-turna.svg';
import totemTurnaColor from '../assets/hushwood-brand/family-totem-turna-color.svg';
import totemMarkodeMono from '../assets/hushwood-brand/family-totem-markode.svg';
import totemMarkodeColor from '../assets/hushwood-brand/family-totem-markode-color.svg';
import totemBeReadMono from '../assets/hushwood-brand/family-totem-beread.svg';
import totemBeReadColor from '../assets/hushwood-brand/family-totem-beread-color.svg';
import totemHaustyleMono from '../assets/hushwood-brand/family-totem-haustyle.svg';
import totemHaustyleColor from '../assets/hushwood-brand/family-totem-haustyle-color.svg';
import totemJingMono from '../assets/hushwood-brand/family-totem-jing.svg';
import totemJingColor from '../assets/hushwood-brand/family-totem-jing-color.svg';
import '../styles/versionPage.css';

export const HUSHWOOD_WEBSITE_URL = 'https://hushwood.io/';
export const HUSHWOOD_EMAIL = 'desk@hushwood.io';
const HUSHWOOD_MAILTO_URL = `mailto:${HUSHWOOD_EMAIL}`;
const COPY_FEEDBACK_MS = 1600;
const WORDMARK_ASPECT = 4395 / 900;

export function openExternalUrl(url: string): void {
  const fallbackOpen = () => {
    if (typeof window !== 'undefined') {
      window.open(url, '_blank', 'noopener,noreferrer');
    }
  };
  if (isTauriRuntime()) {
    void import('@tauri-apps/plugin-opener')
      .then(({ openUrl }) => openUrl(url))
      .catch(fallbackOpen);
  } else {
    fallbackOpen();
  }
}

export interface HushwoodMaskIconProps {
  src: string;
  width: number;
  height: number;
  className?: string;
}

export const HushwoodMaskIcon: React.FC<HushwoodMaskIconProps> = ({
  src,
  width,
  height,
  className,
}) => (
  <span
    className={`beread-hushwood-mask${className ? ` ${className}` : ''}`}
    aria-hidden="true"
    style={{
      width: `${width}px`,
      height: `${height}px`,
      WebkitMaskImage: `url("${src}")`,
      maskImage: `url("${src}")`,
    }}
  />
);

export interface ColophonTotemProps {
  monochromeSrc: string;
  colorSrc: string;
  size: number;
  /** Controlled hover state (e.g. parent row hover). When omitted, responds to self :hover. */
  hovering?: boolean;
  className?: string;
}

export const ColophonTotem: React.FC<ColophonTotemProps> = ({
  monochromeSrc,
  colorSrc,
  size,
  hovering,
  className,
}) => {
  const isControlled = hovering !== undefined;
  const classes = [
    'beread-colophon-totem',
    isControlled ? 'is-controlled' : 'is-self-hover',
    hovering ? 'is-hovering' : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <span
      className={classes}
      style={{ width: `${size}px`, height: `${size}px` }}
      aria-hidden="true"
    >
      <span
        className="beread-colophon-totem-mono"
        style={{
          WebkitMaskImage: `url("${monochromeSrc}")`,
          maskImage: `url("${monochromeSrc}")`,
        }}
      />
      <img
        className="beread-colophon-totem-color"
        src={colorSrc}
        alt=""
        draggable={false}
      />
    </span>
  );
};

interface PeerToolEntry {
  id: string;
  name: string;
  detail: string;
  url: string;
  monochromeSrc: string;
  colorSrc: string;
}

const PEER_TOOLS: ReadonlyArray<PeerToolEntry> = [
  {
    id: 'tivano',
    name: 'Tivano',
    get detail() {
      return translate(
        'macOS 纯原生 ADE，让创造更舒心、更惬意',
        'Pure native macOS ADE for calmer, more enjoyable creation'
      );
    },
    url: 'https://hushwood.io/tivano/',
    monochromeSrc: totemTivanoMono,
    colorSrc: totemTivanoColor,
  },
  {
    id: 'beread',
    name: 'BeRead',
    get detail() {
      return translate(
        'AI 时代的阅读器，智能体创作，你专注阅读',
        'A reader for the AI era — agents write, you focus on reading'
      );
    },
    url: 'https://hushwood.io/beread/',
    monochromeSrc: totemBeReadMono,
    colorSrc: totemBeReadColor,
  },
  {
    id: 'haustyle',
    name: 'Haustyle',
    get detail() {
      return translate(
        '沉淀与管理你的审美资产，让智能体懂你的设计理念',
        'Curate your aesthetic assets so agents understand your design taste'
      );
    },
    url: 'https://hushwood.io/haustyle/',
    monochromeSrc: totemHaustyleMono,
    colorSrc: totemHaustyleColor,
  },
  {
    id: 'token-taken',
    name: 'Token Taken',
    get detail() {
      return translate(
        '风格化的 Token 看板，回顾和分享你的投入',
        'Stylized token dashboard to reflect on and share your craft'
      );
    },
    url: 'https://hushwood.io/token-taken/',
    monochromeSrc: totemTokenTakenMono,
    colorSrc: totemTokenTakenColor,
  },
  {
    id: 'jing',
    name: 'Jing',
    get detail() {
      return translate(
        '优雅、略带禅意的 macOS 清理与卸载工具',
        'Serene, understated macOS cleaner and uninstaller'
      );
    },
    url: 'https://hushwood.io/jing/',
    monochromeSrc: totemJingMono,
    colorSrc: totemJingColor,
  },
  {
    id: 'markode',
    name: 'Markode',
    get detail() {
      return translate(
        '随时截取灵感暂存，稍后传递给你的 ADE',
        'Capture fleeting ideas anytime and hand them off to your ADE'
      );
    },
    url: 'https://hushwood.io/markode/',
    monochromeSrc: totemMarkodeMono,
    colorSrc: totemMarkodeColor,
  },
  {
    id: 'turna',
    name: 'Turna',
    get detail() {
      return translate(
        '常驻菜单栏，多模型服务商轻巧切号',
        'Lightweight menu bar account switcher across AI model providers'
      );
    },
    url: 'https://hushwood.io/turna/',
    monochromeSrc: totemTurnaMono,
    colorSrc: totemTurnaColor,
  },
];

function buildSketchedLoopPath(
  width: number,
  height: number,
  insetX: number,
  insetY: number,
  variant: 0 | 1,
  seed: number,
  amplitude: number,
  overshoot: number
): string {
  const minX = insetX;
  const minY = insetY;
  const rectW = width - 2 * insetX;
  const rectH = height - 2 * insetY;
  if (rectW <= 4 || rectH <= 4) return '';

  const maxX = minX + rectW;
  const maxY = minY + rectH;
  const r = Math.min(rectH * 0.5, rectW * 0.5);
  const straight = Math.max(0, rectW - 2 * r);
  const arcLen = Math.PI * r;
  const perimeter = 2 * straight + 2 * arcLen;
  if (perimeter <= 1) return '';

  const steps = 56;
  const total = 1.0 + overshoot;
  const startOffset = variant === 0 ? 0.08 : 0.56;
  const cxL = minX + r;
  const cxR = maxX - r;
  const cy = minY + rectH * 0.5;

  const pointOnCapsule = (rawU: number): [number, number, number, number] => {
    const modU = rawU % 1.0;
    let d = (modU < 0 ? modU + 1.0 : modU) * perimeter;
    if (d <= straight) {
      return [cxL + d, minY, 0, -1];
    }
    d -= straight;
    if (d <= arcLen) {
      const a = -Math.PI * 0.5 + (d / arcLen) * Math.PI;
      return [cxR + Math.cos(a) * r, cy + Math.sin(a) * r, Math.cos(a), Math.sin(a)];
    }
    d -= arcLen;
    if (d <= straight) {
      return [cxR - d, maxY, 0, 1];
    }
    d -= straight;
    const a = Math.PI * 0.5 + (d / arcLen) * Math.PI;
    return [cxL + Math.cos(a) * r, cy + Math.sin(a) * r, Math.cos(a), Math.sin(a)];
  };

  const parts: string[] = [];
  for (let i = 0; i <= steps; i += 1) {
    const frac = i / steps;
    const [px, py, nx, ny] = pointOnCapsule(startOffset + frac * total);
    const w1 = Math.sin(frac * 6.28318 * 2.0 + seed * 0.7) * 0.55;
    const w2 = Math.cos(frac * 6.28318 * 5.0 + seed * 1.3) * 0.28;
    const endLift = frac > 0.88 ? (frac - 0.88) * 3.8 : 0;
    const offset = (w1 + w2) * amplitude + endLift * (variant === 0 ? 0.55 : -0.55);
    const x = (px + nx * offset).toFixed(2);
    const y = (py + ny * offset).toFixed(2);
    parts.push(`${i === 0 ? 'M' : 'L'}${x} ${y}`);
  }
  return parts.join(' ');
}

interface SketchPillButtonProps {
  label: string;
  iconSrc: string;
  sketchVariant: 0 | 1;
  active?: boolean;
  title?: string;
  ariaExpanded?: boolean;
  ariaHaspopup?: React.AriaAttributes['aria-haspopup'];
  buttonRef?: React.RefObject<HTMLButtonElement | null>;
  onClick: () => void;
}

const SketchPillButton: React.FC<SketchPillButtonProps> = ({
  label,
  iconSrc,
  sketchVariant,
  active = false,
  title,
  ariaExpanded,
  ariaHaspopup,
  buttonRef,
  onClick,
}) => {
  const localRef = useRef<HTMLButtonElement | null>(null);
  const [box, setBox] = useState<{ width: number; height: number }>({
    width: 96,
    height: 29,
  });

  const setMergedRef = useCallback(
    (node: HTMLButtonElement | null) => {
      localRef.current = node;
      if (buttonRef) {
        buttonRef.current = node;
      }
    },
    [buttonRef]
  );

  useEffect(() => {
    const el = localRef.current;
    if (!el) return;

    const measure = () => {
      const rect = el.getBoundingClientRect();
      const nextW = Math.round(rect.width * 2) / 2;
      const nextH = Math.round(rect.height * 2) / 2;
      if (nextW > 12 && nextH > 12) {
        setBox((prev) =>
          prev.width === nextW && prev.height === nextH
            ? prev
            : { width: nextW, height: nextH }
        );
      }
    };

    measure();
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(measure);
      ro.observe(el);
      return () => ro.disconnect();
    }
    return undefined;
  }, [label]);

  const { primaryPath, echoPath } = useMemo(
    () => ({
      primaryPath: buildSketchedLoopPath(
        box.width,
        box.height,
        1.2,
        1.2,
        sketchVariant,
        sketchVariant === 0 ? 17 : 53,
        0.55,
        0.055
      ),
      echoPath: buildSketchedLoopPath(
        box.width,
        box.height,
        1.9,
        1.7,
        sketchVariant,
        sketchVariant === 0 ? 89 : 131,
        0.75,
        0.025
      ),
    }),
    [box.width, box.height, sketchVariant]
  );

  return (
    <button
      ref={setMergedRef}
      type="button"
      className={`beread-sketch-pill-btn${active ? ' is-active' : ''}`}
      title={title}
      aria-expanded={ariaExpanded}
      aria-haspopup={ariaHaspopup}
      onClick={onClick}
    >
      <span className="beread-sketch-pill-label">{label}</span>
      <HushwoodMaskIcon
        src={iconSrc}
        width={14.5}
        height={14.5}
        className="beread-sketch-pill-icon"
      />
      <svg
        className="beread-sketch-pill-outline"
        viewBox={`0 0 ${box.width} ${box.height}`}
        width={box.width}
        height={box.height}
        fill="none"
        aria-hidden="true"
      >
        {primaryPath && (
          <path
            className="beread-sketch-pill-stroke-primary"
            d={primaryPath}
            stroke="currentColor"
            strokeWidth={0.9}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        )}
        {echoPath && (
          <path
            className="beread-sketch-pill-stroke-echo"
            d={echoPath}
            stroke="currentColor"
            strokeWidth={0.55}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        )}
      </svg>
    </button>
  );
};

interface HushwoodPeerToolRowProps {
  tool: PeerToolEntry;
  onOpen: (url: string) => void;
}

const HushwoodPeerToolRow: React.FC<HushwoodPeerToolRowProps> = ({
  tool,
  onOpen,
}) => {
  const [hovering, setHovering] = useState(false);

  return (
    <button
      type="button"
      className="beread-hushwood-peer-row"
      title={tool.url.replace(/^https:\/\//, '')}
      onMouseEnter={() => setHovering(true)}
      onMouseLeave={() => setHovering(false)}
      onFocus={() => setHovering(true)}
      onBlur={() => setHovering(false)}
      onClick={() => onOpen(tool.url)}
    >
      <ColophonTotem
        monochromeSrc={tool.monochromeSrc}
        colorSrc={tool.colorSrc}
        size={24}
        hovering={hovering}
      />
      <span className="beread-hushwood-peer-name">{tool.name}</span>
      <span className="beread-hushwood-peer-desc">{tool.detail}</span>
      <HushwoodMaskIcon
        src={hushwoodCircleGoSvg}
        width={15}
        height={15}
        className="beread-hushwood-peer-go"
      />
    </button>
  );
};

export const HushwoodStudioTab: React.FC = () => {
  const { t } = useI18n();
  const [contactOpen, setContactOpen] = useState(false);
  const [didCopy, setDidCopy] = useState(false);
  const contactAnchorRef = useRef<HTMLDivElement>(null);
  const contactTriggerRef = useRef<HTMLButtonElement>(null);
  const copyTimerRef = useRef<number | null>(null);

  const clearCopyTimer = useCallback(() => {
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  }, []);

  const closeContactPopover = useCallback(() => {
    setContactOpen(false);
    clearCopyTimer();
    setDidCopy(false);
  }, [clearCopyTimer]);

  useEffect(() => {
    if (!contactOpen) return;

    const handlePointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (target && contactAnchorRef.current?.contains(target)) {
        return;
      }
      closeContactPopover();
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeContactPopover();
        contactTriggerRef.current?.focus();
      }
    };

    document.addEventListener('mousedown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [contactOpen, closeContactPopover]);

  useEffect(() => clearCopyTimer, [clearCopyTimer]);

  const handleCopyEmail = useCallback(async () => {
    const ok = await copyTextToClipboard(HUSHWOOD_EMAIL);
    if (!ok) return;
    setDidCopy(true);
    clearCopyTimer();
    copyTimerRef.current = window.setTimeout(() => {
      setDidCopy(false);
      copyTimerRef.current = null;
    }, COPY_FEEDBACK_MS);
  }, [clearCopyTimer]);

  return (
    <div
      className="beread-hushwood-page"
      role="tabpanel"
      aria-label="hushwood"
    >
      <HushwoodForestBackdrop className="beread-hushwood-hero-forest" />

      <div className="beread-hushwood-header">
        <button
          type="button"
          className="beread-hushwood-brand-link"
          title="hushwood.io"
          aria-label="hushwood"
          onClick={() => openExternalUrl(HUSHWOOD_WEBSITE_URL)}
        >
          <HushwoodMaskIcon
            src={hushwoodBrandSealSvg}
            width={28}
            height={28}
            className="beread-hushwood-brand-seal"
          />
          <HushwoodMaskIcon
            src={hushwoodWordmarkSvg}
            width={Math.round(21 * WORDMARK_ASPECT * 100) / 100}
            height={21}
            className="beread-hushwood-brand-wordmark"
          />
        </button>

        <div className="beread-hushwood-header-actions">
          <SketchPillButton
            label={t('访问官网', 'Website')}
            iconSrc={hushwoodCircleGoSvg}
            sketchVariant={0}
            title="hushwood.io"
            onClick={() => openExternalUrl(HUSHWOOD_WEBSITE_URL)}
          />

          <div ref={contactAnchorRef} className="beread-hushwood-contact-anchor">
            <SketchPillButton
              buttonRef={contactTriggerRef}
              label={t('联系作者', 'Contact')}
              iconSrc={hushwoodCircleMailSvg}
              sketchVariant={1}
              active={contactOpen}
              title={HUSHWOOD_EMAIL}
              ariaExpanded={contactOpen}
              ariaHaspopup="dialog"
              onClick={() => {
                if (contactOpen) {
                  closeContactPopover();
                } else {
                  setContactOpen(true);
                }
              }}
            />

            {contactOpen && (
              <div
                className="beread-hushwood-contact-popover"
                role="dialog"
                aria-label={t('联系作者', 'Contact')}
              >
                <div className="beread-hushwood-contact-meta">
                  <div className="beread-hushwood-contact-caption">
                    {t('工作室邮箱', 'Studio Email')}
                  </div>
                  <div className="beread-hushwood-contact-email">
                    {HUSHWOOD_EMAIL}
                  </div>
                </div>

                <div className="beread-hushwood-contact-actions">
                  <button
                    type="button"
                    className="beread-hushwood-popover-pill is-primary"
                    onClick={() => {
                      openExternalUrl(HUSHWOOD_MAILTO_URL);
                      closeContactPopover();
                    }}
                  >
                    {t('写信', 'Send Email')}
                  </button>
                  <button
                    type="button"
                    className="beread-hushwood-popover-pill"
                    onClick={() => {
                      void handleCopyEmail();
                    }}
                  >
                    {didCopy
                      ? t('已复制', 'Copied')
                      : t('复制地址', 'Copy Address')}
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      <p className="beread-hushwood-intro">
        {t(
          '一间专注打磨小而美工具的源码开放工作室，愿让日常创作更简单、更惬意。',
          'A Source-Available studio crafting small, serene tools to make everyday creation simpler and more enjoyable.'
        )}
      </p>

      <h3 className="beread-hushwood-section-caption">
        {t('源码开放作品', 'Source-Available Craft')}
      </h3>

      <div className="beread-hushwood-peer-list" role="list">
        {PEER_TOOLS.map((tool) => (
          <div key={tool.id} role="listitem">
            <HushwoodPeerToolRow tool={tool} onOpen={openExternalUrl} />
          </div>
        ))}
      </div>
    </div>
  );
};

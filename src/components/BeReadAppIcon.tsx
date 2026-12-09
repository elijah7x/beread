import { useId } from 'react';

export interface BeReadAppIconProps {
  size?: number;
  className?: string;
}

export function BeReadAppIcon({ size = 64, className }: BeReadAppIconProps) {
  const uid = useId().replace(/:/g, '');
  const id = (name: string) => `brc3-${uid}-${name}`;
  const isSmall = size <= 36;

  const backAngle = isSmall ? -8 : -6.5;

  const colLeft = isSmall ? 366.1 : 383.8;
  const h1 = isSmall
    ? { x: colLeft, y: 346.1, width: 264.9, height: 35.1, rx: 17.6 }
    : { x: colLeft, y: 355.0, width: 242.7, height: 30.6, rx: 15.3 };
  const h2 = isSmall
    ? { x: colLeft, y: 405.4, width: 175.1, height: 22.7, rx: 11.4 }
    : { x: colLeft, y: 410.6, width: 159.4, height: 19.8, rx: 9.9 };

  const cardY = isSmall ? 477.8 : 488.9;
  const cardWidth = isSmall ? 159.9 : 139.3;
  const cardHeight = isSmall ? 243.1 : 211.8;
  const cardRx = isSmall ? 25.1 : 22.7;
  const cardLeftX = isSmall ? 366.1 : 384.1;
  const cardRightX = isSmall ? 547.4 : 550.1;

  const innerBarY = isSmall ? 562.3 : 562.2;
  const innerBarWidth = isSmall ? 91.9 : 79.1;
  const innerBarHeight = isSmall ? 18.0 : 14.8;
  const innerBarRx = isSmall ? 9.0 : 7.4;
  const innerBarLeftX = isSmall ? 387.6 : 403.8;
  const innerBarRightX = isSmall ? 568.8 : 569.9;

  const overlapSpread = isSmall ? 30 : 26;
  const overlapOpacity = isSmall ? 0.24 : 0.2;
  const overlapMidOpacity = isSmall ? 0.095 : 0.08;
  const overlapCornerRadius = 41.2 + overlapSpread;
  const overlapCornerInnerStop = Math.round((41.2 / overlapCornerRadius) * 100);
  const overlapCornerMidStop = Math.round(
    ((41.2 + overlapSpread * 0.45) / overlapCornerRadius) * 100
  );

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="88 88 848 848"
      fill="none"
      className={className}
      aria-hidden="true"
    >
      <defs>
        <clipPath id={id('plate-clip')}>
          <rect x="100" y="100" width="824" height="824" rx="185" />
        </clipPath>

        <clipPath id={id('back-sheet-clip')}>
          <rect
            x="271.4"
            y="245.85"
            width="404.6"
            height="485.3"
            rx="41.2"
            transform={`rotate(${backAngle} 473.7 488.5)`}
          />
        </clipPath>

        <linearGradient id={id('plate-bg')} x1="512" y1="100" x2="512" y2="924" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#F9FBFD" />
          <stop offset="32%" stopColor="#F4F8FC" />
          <stop offset="65%" stopColor="#EEF4FA" />
          <stop offset="100%" stopColor="#E5EEF7" />
        </linearGradient>

        <radialGradient id={id('plate-glow')} cx="250" cy="220" r="420" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.04" />
          <stop offset="55%" stopColor="#FFFFFF" stopOpacity="0.015" />
          <stop offset="100%" stopColor="#FFFFFF" stopOpacity="0" />
        </radialGradient>

        <linearGradient id={id('plate-bevel')} x1="220" y1="100" x2="804" y2="924" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FFFFFF" stopOpacity={isSmall ? 0.68 : 0.72} />
          <stop offset="30%" stopColor="#FFFFFF" stopOpacity="0.22" />
          <stop offset="55%" stopColor="#FFFFFF" stopOpacity="0" />
          <stop offset="84%" stopColor="#DCE9F7" stopOpacity={isSmall ? 0.14 : 0.16} />
          <stop offset="100%" stopColor="#F6E4CF" stopOpacity={isSmall ? 0.07 : 0.08} />
        </linearGradient>

        <linearGradient
          id={id('back-sheet-bg')}
          x1="473.7"
          y1="245.85"
          x2="473.7"
          y2="731.15"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="#589FF0" />
          <stop offset="50%" stopColor="#478FE8" />
          <stop offset="100%" stopColor="#387EE0" />
        </linearGradient>

        <linearGradient
          id={id('back-sheet-rim')}
          x1="271.4"
          y1="245.85"
          x2="676.0"
          y2="731.15"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="#D5EAFE" stopOpacity="0.45" />
          <stop offset="40%" stopColor="#D5EAFE" stopOpacity="0.12" />
          <stop offset="100%" stopColor="#2A65C3" stopOpacity="0.22" />
        </linearGradient>

        <linearGradient
          id={id('front-sheet-bevel')}
          x1="330.3"
          y1="279.2"
          x2="743.1"
          y2="773.6"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.72" />
          <stop offset="26%" stopColor="#A8C2E2" stopOpacity={isSmall ? 0.85 : 0.72} />
          <stop offset="100%" stopColor="#A8C2E2" stopOpacity={isSmall ? 0.92 : 0.84} />
        </linearGradient>

        <linearGradient
          id={id('card-left-bg')}
          x1="0"
          y1={cardY}
          x2="0"
          y2={cardY + cardHeight}
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="#4E95EC" />
          <stop offset="50%" stopColor="#478FE8" />
          <stop offset="100%" stopColor="#4188E2" />
        </linearGradient>

        <linearGradient
          id={id('card-right-bg')}
          x1="0"
          y1={cardY}
          x2="0"
          y2={cardY + cardHeight}
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="#E6F0FD" />
          <stop offset="50%" stopColor="#E1EDFB" />
          <stop offset="100%" stopColor="#DBE9F9" />
        </linearGradient>

        <radialGradient id={id('back-shadow-ambient')} cx="0.5" cy="0.5" r="0.5">
          <stop offset="0%" stopColor="#8FB0D8" stopOpacity="0.18" />
          <stop offset="62%" stopColor="#8FB0D8" stopOpacity="0.14" />
          <stop offset="78%" stopColor="#8FB0D8" stopOpacity="0.075" />
          <stop offset="91%" stopColor="#8FB0D8" stopOpacity="0.02" />
          <stop offset="100%" stopColor="#8FB0D8" stopOpacity="0" />
        </radialGradient>

        <linearGradient
          id={id('back-shadow-contact')}
          x1="273.4"
          y1="249.85"
          x2="678.0"
          y2="735.15"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="#8FB0D8" stopOpacity="0.05" />
          <stop offset="55%" stopColor="#8FB0D8" stopOpacity="0.11" />
          <stop offset="100%" stopColor="#8FB0D8" stopOpacity="0.16" />
        </linearGradient>

        <linearGradient
          id={id('overlap-shadow-left')}
          x1={330.3 - overlapSpread}
          y1="0"
          x2="330.3"
          y2="0"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="#2A65C3" stopOpacity="0" />
          <stop offset="55%" stopColor="#2A65C3" stopOpacity={overlapMidOpacity} />
          <stop offset="100%" stopColor="#2A65C3" stopOpacity={overlapOpacity} />
        </linearGradient>

        <linearGradient
          id={id('overlap-shadow-top')}
          x1="0"
          y1={279.2 - overlapSpread}
          x2="0"
          y2="279.2"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="#2A65C3" stopOpacity="0" />
          <stop offset="55%" stopColor="#2A65C3" stopOpacity={overlapMidOpacity} />
          <stop offset="100%" stopColor="#2A65C3" stopOpacity={overlapOpacity} />
        </linearGradient>

        <radialGradient
          id={id('overlap-shadow-corner')}
          cx="371.5"
          cy="320.4"
          r={overlapCornerRadius}
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="#2A65C3" stopOpacity={overlapOpacity} />
          <stop
            offset={`${overlapCornerInnerStop}%`}
            stopColor="#2A65C3"
            stopOpacity={overlapOpacity}
          />
          <stop
            offset={`${overlapCornerMidStop}%`}
            stopColor="#2A65C3"
            stopOpacity={overlapMidOpacity}
          />
          <stop offset="100%" stopColor="#2A65C3" stopOpacity="0" />
        </radialGradient>

        <radialGradient id={id('front-shadow-ambient')} cx="0.5" cy="0.5" r="0.5">
          <stop offset="0%" stopColor="#85A7D2" stopOpacity="0.22" />
          <stop offset="62%" stopColor="#85A7D2" stopOpacity="0.17" />
          <stop offset="78%" stopColor="#85A7D2" stopOpacity="0.09" />
          <stop offset="91%" stopColor="#85A7D2" stopOpacity="0.025" />
          <stop offset="100%" stopColor="#85A7D2" stopOpacity="0" />
        </radialGradient>

        <linearGradient
          id={id('front-shadow-contact')}
          x1="331.8"
          y1="282.2"
          x2="744.6"
          y2="776.6"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="#85A7D2" stopOpacity="0.08" />
          <stop offset="50%" stopColor="#85A7D2" stopOpacity="0.15" />
          <stop offset="100%" stopColor="#85A7D2" stopOpacity="0.22" />
        </linearGradient>
      </defs>

      <g clipPath={`url(#${id('plate-clip')})`}>
        {/* Porcelain squircle plate */}
        <rect x="100" y="100" width="824" height="824" rx="185" fill={`url(#${id('plate-bg')})`} />
        <rect x="100" y="100" width="824" height="824" rx="185" fill={`url(#${id('plate-glow')})`} />

        {/* Back brand satin sky-blue AI sheet */}
        <g transform={`rotate(${backAngle} 473.7 488.5)`}>
          <rect
            x="192.7"
            y="153.5"
            width="582"
            height="698"
            fill={`url(#${id('back-shadow-ambient')})`}
          />
          <rect
            x="273.4"
            y="249.85"
            width="404.6"
            height="485.3"
            rx="41.2"
            fill={`url(#${id('back-shadow-contact')})`}
          />
          <rect
            x="271.4"
            y="245.85"
            width="404.6"
            height="485.3"
            rx="41.2"
            fill={`url(#${id('back-sheet-bg')})`}
          />
          <rect
            x="272.4"
            y="246.85"
            width="402.6"
            height="483.3"
            rx="40.2"
            stroke={`url(#${id('back-sheet-rim')})`}
            strokeWidth="2"
          />
        </g>

        {/* Soft overlap shadow cast by front reading sheet onto back sheet */}
        <g clipPath={`url(#${id('back-sheet-clip')})`}>
          <g transform="rotate(1.2 536.7 526.4)">
            <rect
              x={330.3 - overlapSpread}
              y={279.2 - overlapSpread}
              width={overlapCornerRadius}
              height={overlapCornerRadius}
              fill={`url(#${id('overlap-shadow-corner')})`}
            />
            <rect
              x={330.3 - overlapSpread}
              y="320.4"
              width={overlapSpread + 2}
              height="453.2"
              fill={`url(#${id('overlap-shadow-left')})`}
            />
            <rect
              x="371.5"
              y={279.2 - overlapSpread}
              width="371.6"
              height={overlapSpread + 2}
              fill={`url(#${id('overlap-shadow-top')})`}
            />
          </g>
        </g>

        {/* Front Hasami white porcelain reading sheet & wafer-flush editorial inlays */}
        <g transform="rotate(1.2 536.7 526.4)">
          <rect
            x="245.7"
            y="182.4"
            width="594"
            height="712"
            fill={`url(#${id('front-shadow-ambient')})`}
          />
          <rect
            x={isSmall ? 330.8 : 331.8}
            y={isSmall ? 281.2 : 282.2}
            width={isSmall ? 415.8 : 412.8}
            height={isSmall ? 497.4 : 494.4}
            rx={isSmall ? 42.7 : 41.2}
            fill={`url(#${id('front-shadow-contact')})`}
          />
          <rect
            x="330.3"
            y="279.2"
            width="412.8"
            height="494.4"
            rx="41.2"
            fill="#FEFFFF"
          />
          <rect
            x="331.3"
            y="280.2"
            width="410.8"
            height="492.4"
            rx="40.2"
            stroke={`url(#${id('front-sheet-bevel')})`}
            strokeWidth={isSmall ? 3.6 : 2.2}
          />

          {/* Mineral Ink H1 & H2 editorial typography */}
          <rect x={h1.x} y={h1.y} width={h1.width} height={h1.height} rx={h1.rx} fill="#282F3A" />
          <rect x={h2.x} y={h2.y} width={h2.width} height={h2.height} rx={h2.rx} fill="#909BA9" />

          {/* Left brand satin sky-blue comparison card */}
          <rect
            x={cardLeftX}
            y={cardY}
            width={cardWidth}
            height={cardHeight}
            rx={cardRx}
            fill={`url(#${id('card-left-bg')})`}
          />
          <rect
            x={innerBarLeftX}
            y={innerBarY}
            width={innerBarWidth}
            height={innerBarHeight}
            rx={innerBarRx}
            fill="#FFFFFF"
          />

          {/* Right pale sky-glaze comparison card */}
          <rect
            x={cardRightX}
            y={cardY}
            width={cardWidth}
            height={cardHeight}
            rx={cardRx}
            fill={`url(#${id('card-right-bg')})`}
          />
          <rect
            x={innerBarRightX}
            y={innerBarY}
            width={innerBarWidth}
            height={innerBarHeight}
            rx={innerBarRx}
            fill="#78A4DE"
          />
        </g>

        {/* Inner porcelain bevel highlight & outer hairline */}
        <rect
          x="103"
          y="103"
          width="818"
          height="818"
          rx="182"
          stroke={`url(#${id('plate-bevel')})`}
          strokeWidth={isSmall ? 6 : 4.5}
        />
        <rect
          x="100"
          y="100"
          width="824"
          height="824"
          rx="185"
          stroke="#8AB0DA"
          strokeOpacity="0.22"
          strokeWidth={isSmall ? 5 : 3.5}
        />
      </g>
    </svg>
  );
}

export default BeReadAppIcon;

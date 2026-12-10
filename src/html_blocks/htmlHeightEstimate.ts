const STRIP_NON_VISUAL_RE = /<style\b[\s\S]*?<\/style>|<script\b[\s\S]*?<\/script>|<!--[\s\S]*?-->/gi;
const BLOCK_TAG_RE = /<(?:div|section|article|header|footer|aside|nav|p|li|tr|blockquote|pre|details|hr|h[1-6])\b/gi;
const EXPLICIT_MEDIA_HEIGHT_RE =
  /<(?:svg|img|canvas|video|iframe)\b[^>]*(?:\bheight\s*=\s*["']?(\d{2,4})(?:px)?["'\s/>]|style\s*=\s*["'][^"']*\b(?:min-)?height\s*:\s*(\d{2,4})px)/gi;

/**
 * Fast, zero-dependency structural height estimate for unmounted Shadow DOM HTML blocks.
 * Used as the cold fallback height before the block's first layout measurement is cached.
 */
export function estimateHtmlBlockHeight(rawHtml: string): number {
  if (!rawHtml) return 64;

  const visualHtml = rawHtml.replace(STRIP_NON_VISUAL_RE, '');
  let blockTagCount = 0;
  BLOCK_TAG_RE.lastIndex = 0;
  while (BLOCK_TAG_RE.exec(visualHtml) !== null) {
    blockTagCount++;
  }

  let explicitMediaExtra = 0;
  EXPLICIT_MEDIA_HEIGHT_RE.lastIndex = 0;
  let mediaMatch: RegExpExecArray | null;
  while ((mediaMatch = EXPLICIT_MEDIA_HEIGHT_RE.exec(visualHtml)) !== null) {
    const px = Number(mediaMatch[1] || mediaMatch[2] || 0);
    if (px > 40) explicitMediaExtra += Math.min(1200, px - 40);
  }

  // Single-pass visible character weight scan skipping `<...>` markup tags.
  let weightedTextUnits = 0;
  let inTag = false;
  let prevWasSpace = true;
  for (let i = 0; i < visualHtml.length; i++) {
    const code = visualHtml.charCodeAt(i);
    if (code === 60 /* < */) {
      inTag = true;
      continue;
    }
    if (inTag) {
      if (code === 62 /* > */) inTag = false;
      continue;
    }
    if (code <= 32 || code === 160) {
      if (!prevWasSpace) {
        weightedTextUnits += 1;
        prevWasSpace = true;
      }
      continue;
    }
    prevWasSpace = false;
    weightedTextUnits += code >= 0x2e80 ? 1.85 : 1;
  }

  const estimatedTextLines = weightedTextUnits > 0 ? Math.ceil(weightedTextUnits / 52) : 0;
  const rawEstimate = 20 + blockTagCount * 15 + estimatedTextLines * 18 + explicitMediaExtra;
  return Math.max(44, Math.min(2600, Math.round(rawEstimate)));
}

// Calibrated typography & layout constants (tokens.css, themes.css, app.css).
const T = {
  colW: 692, minColW: 120, bodyFs: 15, bodyLh: 24.75, paraMb: 18, paraListGap: 8,
  listIndent: [24, 28] as readonly [number, number], listMb: 18, listGap: 8, listLooseGap: 12, listParaGap: 8, nestedListMt: 6,
  bqM: 20, bqPadY: 8, bqPadX: 38, nbqPadX: 26, nbqPadY: 4, nbqMt: 12, nbqMb: 4,
  coPadY: 26, coPadX: 45, coFs: 13, coLh: 13 * 1.35, coTitleMb: 6, coIconW: 20,
  codeM: 20, codeLh: 20, codeFenceBase: 52, codeIndentBase: 30, diffBase: 46, diffHdrH: 33, diffLh: 22,
  tblM: 20, tblFs: 14, tblLh: 20, tblPadY: 16, tblPadX: 22, tblMinW: 44.8, tblHdrB: 1, tblRowB: 0.5,
  hrH: 14, hrM: 28, mathM: 20, mathPadY: 24, mathLh: 28, mermaidH: 260, imgH: 300, embedH: 180, embedM: 20,
  latinWrap: 1.06, maxListDepth: 32,
} as const;

// [fontSize, lineHeight, marginTop, marginBottom] for h1..h6 (1-indexed)
const HEADINGS: readonly (readonly [number, number, number, number])[] = [
  [0, 0, 0, 0], [28, 28 * 1.28, 42, 16], [25, 25 * 1.32, 36, 14],
  [21, 21 * 1.36, 28, 12], [18, 18 * 1.42, 22, 10], [16, 16 * 1.5, 18, 8], [15, 15 * 1.55, 16, 8],
];

const ASCII_W = new Float64Array(128).fill(0.52);
ASCII_W[9] = 1.12; ASCII_W[32] = 0.28;
for (let c = 65; c <= 90; c++) ASCII_W[c] = 0.68;
for (const ch of 'iljtfrI!|.,:;\'"()[]/\\`') ASCII_W[ch.charCodeAt(0)] = 0.3;
for (const ch of 'mwMW@%&') ASCII_W[ch.charCodeAt(0)] = 0.8;

const CALLOUTS = new Set('note info todo abstract summary tldr tip hint success check done question help faq warning attention important caution fail failure missing danger error bug example quote cite'.split(' '));
const MATH_LANGS = new Set(['math', 'latex', 'tex', 'katex']);

const RE = {
  inlineHint: /[\\`%<![*_~=$]/,
  inline: /\\([!"#$%&'()*+,\-.\/:;<=>?@[\\\]^_`{|}~])|(?<!`)(`+)(?!`)(.+?)(?<!`)\2(?!`)|%%.*?%%|<!--.*?-->|<([a-z][a-z0-9+.-]*:\/\/[^>\s]+)>|<\/?[a-z][^>]*>|!?\[\[(?:[^\]|]*\|)?([^\]]*)\]\]|\[\^([^\s[\]]+)\]|(!)?\[((?:[^\\[\]]|\\.|\[[^\\[\]]*\])*)\](?:\((?:[^()\\]|\\.|\((?:[^()\\]|\\.)*\))*\)|\[[^\]]*\])|\*+|_+|~~|==|\$([^$\s](?:[^$\n]*[^$\s])?)\$(?!\d)/gi,
  atx: /^(#{1,6})(?:[ \t]+|$)/,
  setext: /^(?:=+|-+)$/,
  hr: /^([-*_])(?:[ \t]*\1){2,}$/,
  fence: /^(`{3,}|~{3,})(.*)$/,
  list: /^([-*+]|(\d{1,9})[.)])(?:[ \t]|$)/,
  task: /^\[[ xX]\](?:[ \t]+|$)/,
  callout: /^\[!([a-z]{1,12})\]([+-])?(?:[ \t]+(.*)|$)$/i,
  fnDef: /^\[\^[^\s[\]]+\]:(?:[ \t]|$)/,
  quotedTitle: /^(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\((?:[^()\\]|\\.)*\))$/,
  linkDest: /^(?:<[^<>\\]*(?:\\.[^<>\\]*)*>|[^\s()]+(?:\([^\s()]*\)[^\s()]*)*)(?:[ \t]+("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\((?:\\.|[^()\\])*\)))?$/,
  linkRef: /^\[(?!\^)(?:[^\\[\]]|\\.)+\]:[ \t]*(.*)$/,
  embed: /^!\[\[([^\]]+)\]\]$/,
  imgExt: /\.(png|jpe?g|gif|webp|svg|avif|bmp|ico|heic|heif|tiff?)$/i,
  imgOnly: /^!\[(?:[^\\[\]]|\\.|\[[^\\[\]]*\])*\](?:\((?:[^()\\]|\\.|\((?:[^()\\]|\\.)*\))*\)|\[[^\]]*\])$/,
};

const BLOCK_NONE = 0, BLOCK_PARA = 1, BLOCK_LIST = 2, BLOCK_OTHER = 3;
interface Acc { cjk: number; lat: number; vis: boolean }
interface ListLevel { mark: number; cont: number; ord: number; colW: number; loose: boolean; tight: number; fold: boolean }
type AddBlock = (h: number, mt: number, mb: number, kind: number) => void;

const isSp = (c: number) => c === 32 || c === 9;
const isWord = (c: number) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95 || c >= 128;
const isFull = (c: number) =>
  c >= 0x1100 && ((c >= 0x4e00 && c <= 0x9fff) || (c >= 0x3000 && c <= 0x4dbf) || (c >= 0xac00 && c <= 0xd7af) ||
    (c >= 0xff01 && c <= 0xff60) || (c >= 0x2e80 && c <= 0x2fff) || c <= 0x115f ||
    (c >= 0xa960 && c <= 0xa97f) || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xfe10 && c <= 0xfe6f) || (c >= 0xffe0 && c <= 0xffe6));
const trimLine = (s: string) =>
  s.length > 0 && (isSp(s.charCodeAt(0)) || isSp(s.charCodeAt(s.length - 1))) ? s.replace(/^[ \t]+|[ \t]+$/g, '') : s;
const visualLines = (cjk: number, lat: number, fs: number, colW: number) =>
  Math.max(1, Math.ceil((cjk * fs + lat * fs * T.latinWrap) / colW - 1e-9));
const matchFence = (t: string) => { const m = RE.fence.exec(t); return m && !(m[1][0] === '`' && m[2].includes('`')) ? m : null; };

function leadingIndent(s: string): number {
  for (let i = 0, ind = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 32) ind++; else if (c === 9) ind += 4 - (ind & 3); else return ind;
  }
  return -1;
}

function addRaw(s: string, acc: Acc): void {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 128) { acc.lat += ASCII_W[c]; if (!isSp(c)) acc.vis = true; }
    else if (c >= 0xd800 && c <= 0xdbff) { acc.cjk++; acc.vis = true; if (i + 1 < s.length && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) i++; }
    else if (isFull(c)) { acc.cjk++; acc.vis = true; }
    else { acc.lat += c === 0x2014 || c === 0x2026 ? 0.8 : 0.52; acc.vis = true; }
  }
}

function measureInline(s: string, acc: Acc, reset = true): void {
  if (reset) { acc.cjk = 0; acc.lat = 0; acc.vis = false; }
  if (!s) return;
  if (!RE.inlineHint.test(s)) { addRaw(s, acc); return; }
  const plain = s.replace(RE.inline, (m, esc, _t, code, url, wiki, fn, img, lbl, math, off: number, str: string) => {
    if (esc) { acc.lat += ASCII_W[esc.charCodeAt(0)]; acc.vis = true; return ''; }
    if (code !== undefined) { addRaw(code, acc); acc.lat += 0.6; acc.vis = true; return ''; }
    if (url || wiki || math) { addRaw(url || wiki || math, acc); return ''; }
    if (fn) { acc.lat += 0.6; acc.vis = true; return ''; }
    if (img) { acc.lat += 1.5; acc.vis = true; return ''; }
    if (lbl !== undefined) { measureInline(lbl, acc, false); return ''; }
    const prev = off > 0 ? str.charCodeAt(off - 1) : 0, next = off + m.length < str.length ? str.charCodeAt(off + m.length) : 0;
    if (m[0] === '*') return (off === 0 || isSp(prev)) && (off + m.length === str.length || isSp(next)) ? m : '';
    return m[0] === '_' && isWord(prev) && isWord(next) ? m : '';
  });
  if (plain) addRaw(plain, acc);
}

function headingMetrics(hm: RegExpExecArray, s: string, colW: number, acc: Acc): [number, number, number] {
  const [fs, lh, mt, mb] = HEADINGS[hm[1].length];
  measureInline(trimLine(s.slice(hm[0].length).replace(/(?:^|[ \t])#+$/, '')), acc);
  return [visualLines(acc.cjk, acc.lat, fs, colW) * lh, mt, mb];
}

function consumeFence(lines: string[], start: number, opener: RegExpExecArray, maxCloseInd: number, inQuote: boolean): [number, number] {
  const ch = opener[1][0], fLen = opener[1].length;
  const lang = trimLine(opener[2]).split(/[ \t]/, 1)[0].toLowerCase();
  const kind = lang === 'mermaid' ? 2 : MATH_LANGS.has(lang) ? 3 : lang === 'diff' || lang === 'patch' ? 1 : 0;
  let i = start, count = 0, diffHdr = false;
  while (i < lines.length) {
    let raw = lines[i], ind = leadingIndent(raw), body = ind === -1 ? '' : trimLine(raw);
    if (inQuote) {
      if (body[0] !== '>') break;
      raw = body.slice(body[1] === ' ' ? 2 : 1);
      ind = raw.length - raw.replace(/^[ \t]+/, '').length; body = trimLine(raw);
    }
    i++;
    if (ind >= 0 && ind <= maxCloseInd && body[0] === ch && body.length >= fLen && body.replaceAll(ch, '').length === 0) break;
    count++;
    if (kind === 1 && !diffHdr && (body[0] === '+' || body[0] === '-' || body.startsWith('diff --git '))) diffHdr = true;
  }
  const rows = Math.max(1, count);
  return [i - 1, kind === 2 ? T.mermaidH : kind === 3 ? T.mathPadY + rows * T.mathLh
    : kind === 1 ? T.diffBase + (diffHdr ? T.diffHdrH : 0) + rows * T.diffLh : T.codeFenceBase + rows * T.codeLh];
}

function splitTableCells(t: string): string[] {
  let s = t[0] === '|' ? t.slice(1) : t;
  if (s.endsWith('|') && !/(?:^|[^\\])(?:\\\\)*\\\|$/.test(s)) s = s.slice(0, -1);
  if (!s.includes('\\') && !s.includes('`')) return s.split('|');
  const out: string[] = [];
  for (let p = 0, cs = 0, ticks = 0; p <= s.length; p++) {
    const c = p < s.length ? s.charCodeAt(p) : -1;
    if (c === 92) { p++; continue; }
    if (c === 96) { let r = 1; while (p + r < s.length && s.charCodeAt(p + r) === 96) r++; ticks = ticks === 0 ? r : ticks === r ? 0 : ticks; p += r - 1; continue; }
    if (c === -1 || (c === 124 && !ticks)) { out.push(s.slice(cs, p)); cs = p + 1; }
  }
  return out;
}

function tableRowHeight(cells: string[], cellW: number, acc: Acc): number {
  let max = 1;
  for (const raw of cells) { const c = trimLine(raw); if (c) { measureInline(c, acc); max = Math.max(max, visualLines(acc.cjk, acc.lat, T.tblFs, cellW)); } }
  return max * T.tblLh + T.tblPadY;
}

function matchLinkRef(t: string, next: string | undefined): number {
  const m = RE.linkRef.exec(t);
  if (!m || !trimLine(t.slice(1, t.indexOf(']:')))) return 0;
  const d = m[1] ? RE.linkDest.exec(m[1]) : null;
  return m[1] ? (!d ? 0 : !d[1] && next !== undefined && RE.quotedTitle.test(trimLine(next)) ? 2 : 1) : (next !== undefined && RE.linkDest.test(trimLine(next)) ? 2 : 0);
}

function interruptsLazy(t: string, inQuote: boolean): boolean {
  const lm = inQuote ? RE.list.exec(t) : null;
  return RE.atx.test(t) || RE.hr.test(t) || matchFence(t) !== null ||
    (inQuote ? lm !== null && (!lm[2] || lm[2] === '1') : t[0] === '>') ||
    RE.fnDef.test(t) || t.startsWith('<!--') || t.startsWith('$$') || t.startsWith('%%');
}

function consumeQuote(lines: string[], start: number, firstTrim: string, colW: number, acc: Acc, addBlock: AddBlock): number {
  const stripQ = (t: string) => t.slice(t[1] === ' ' ? 2 : 1);
  const parseCo = (raw: string) => {
    const m = RE.callout.exec(trimLine(raw));
    return m && CALLOUTS.has(m[1].toLowerCase()) ? { kind: m[2] === '+' ? 2 : m[2] === '-' ? 3 : 1, title: trimLine(m[3] ?? '') } : null;
  };
  let isCo = false, collapsed = false, innerW = Math.max(T.minColW, colW - T.bqPadX);
  let titleH = 0, bodyH = 0, bodyHas = false, bodyMb = 0, prevText = false;
  const addBody = (h: number, mt: number, mb: number) => { if (h > 0) { if (bodyHas) bodyH += Math.max(bodyMb, mt); bodyH += h; bodyMb = mb; bodyHas = true; } };
  const startCo = (co: { kind: number; title: string }) => {
    isCo = true; collapsed = co.kind === 3; innerW = Math.max(T.minColW, colW - T.coPadX);
    bodyH = 0; bodyHas = false; bodyMb = 0; prevText = false;
    if (!co.title) { titleH = T.coLh; return; }
    measureInline(co.title, acc);
    titleH = visualLines(acc.cjk, acc.lat, T.coFs, Math.max(T.minColW, colW - T.coPadX - T.coIconW * (co.kind >= 2 ? 2 : 1))) * T.coLh;
  };
  const finish = () => addBlock(isCo ? T.coPadY + titleH + (collapsed || !bodyHas ? 0 : T.coTitleMb + bodyH) : T.bqPadY + bodyH, T.bqM, T.bqM, BLOCK_OTHER);
  const procLine = (raw: string) => {
    let extra = 0, s = trimLine(raw);
    while (s[0] === '>') { extra++; s = trimLine(stripQ(s)); }
    if (!s) { prevText = false; return; }
    const ew = Math.max(T.minColW, innerW - extra * T.nbqPadX), hm = RE.atx.exec(s);
    if (hm) { const [h, mt, mb] = headingMetrics(hm, s, ew, acc); addBody(h, mt, mb); prevText = false; return; }
    if (RE.hr.test(s)) { addBody(T.hrH, T.hrM, T.hrM); prevText = false; return; }
    const qm = RE.list.exec(s);
    if (qm) {
      measureInline(trimLine(s.slice(qm[0].length)).replace(RE.task, ''), acc);
      addBody(visualLines(acc.cjk, acc.lat, T.bodyFs, Math.max(T.minColW, ew - T.listIndent[qm[2] ? 1 : 0])) * T.bodyLh, 0, T.listGap);
      prevText = true; return;
    }
    measureInline(s, acc);
    if (!acc.vis) return;
    addBody(visualLines(acc.cjk, acc.lat, T.bodyFs, ew) * T.bodyLh + (extra ? T.nbqPadY : 0), extra ? T.nbqMt : 0, extra ? T.nbqMb : T.paraMb);
    prevText = true;
  };

  const firstCo = parseCo(stripQ(firstTrim));
  if (firstCo) startCo(firstCo); else procLine(stripQ(firstTrim));
  let i = start;
  while (i + 1 < lines.length) {
    const qi = leadingIndent(lines[i + 1]);
    if (qi === -1) break;
    const qt = trimLine(lines[i + 1]);
    if (qi <= 3 && qt[0] === '>') {
      i++;
      const inner = stripQ(qt), nextCo = parseCo(inner);
      if (nextCo) { finish(); startCo(nextCo); continue; }
      if (!collapsed) {
        const fm = inner.length - inner.replace(/^[ \t]+/, '').length <= 3 ? matchFence(trimLine(inner)) : null;
        if (fm) { const [endIdx, fh] = consumeFence(lines, i + 1, fm, 3, true); addBody(fh, T.codeM, T.codeM); prevText = false; i = endIdx; continue; }
        procLine(inner);
      }
      continue;
    }
    if (prevText && !interruptsLazy(qt, true)) { i++; if (!collapsed) { measureInline(qt, acc); if (acc.vis) bodyH += visualLines(acc.cjk, acc.lat, T.bodyFs, innerW) * T.bodyLh; } continue; }
    break;
  }
  finish(); return i;
}

/**
 * Estimates rendered CSS pixel height of Markdown prose in BeRead's reading view
 * (15px / 1.65 body typography; default 692px column, clamped >= 120px).
 */
export function estimateProseHeight(markdown: string, columnWidth: number = T.colW): number {
  if (!markdown) return 0;
  const colW = Number.isFinite(columnWidth) ? Math.max(T.minColW, columnWidth) : T.colW;
  const lines = (markdown.includes('\r') ? markdown.replace(/\r\n?/g, '\n') : markdown).split('\n');

  let total = 0, hasBlock = false, prevMb = 0, prevKind = BLOCK_NONE;
  const addBlock: AddBlock = (h, mt, mb, kind) => {
    if (h <= 0) return;
    if (hasBlock) total += Math.max(prevKind === BLOCK_PARA && kind === BLOCK_LIST ? T.paraListGap : prevMb, mt);
    total += h; prevMb = mb; prevKind = kind; hasBlock = true;
  };

  const acc: Acc = { cjk: 0, lat: 0, vis: false };
  const para: number[] = []; // flat [cjk, lat] pairs; cjk < 0 marks standalone image
  const flushPara = (level = 0) => {
    if (!para.length) return;
    const [fs, lh, mt, mb] = level ? HEADINGS[level] : [T.bodyFs, T.bodyLh, 0, T.paraMb];
    let h = 0;
    for (let k = 0; k < para.length; k += 2) h += para[k] < 0 ? T.imgH : visualLines(para[k], para[k + 1], fs, colW) * lh;
    para.length = 0; addBlock(h, mt, mb, level ? BLOCK_OTHER : BLOCK_PARA);
  };

  const list: ListLevel[] = [];
  let listH = 0, sawBlank = false, inIndCode = false, indLines = 0, indBlanks = 0, unclosed = 0;
  const makeLoose = (lv: ListLevel) => { if (!lv.loose) { lv.loose = true; listH += lv.tight * (T.listLooseGap - T.listGap); lv.tight = 0; } };
  const addListLine = (text: string, w: number) => { measureInline(text, acc); listH += visualLines(acc.cjk, acc.lat, T.bodyFs, w) * T.bodyLh; };
  const pushList = (mark: number, cont: number, ord: number, parentW: number, text: string) => {
    const entry: ListLevel = { mark, cont, ord, colW: Math.max(T.minColW, parentW - T.listIndent[ord]), loose: false, tight: 0, fold: false };
    if (list.length < T.maxListDepth) list.push(entry); else list[T.maxListDepth - 1] = entry;
    sawBlank = false; addListLine(text, entry.colW);
  };
  const flushList = () => { if (list.length) { addBlock(listH, 0, T.listMb, BLOCK_LIST); list.length = 0; listH = 0; sawBlank = false; } };
  const flushIndCode = () => { if (inIndCode) { addBlock(T.codeIndentBase + Math.max(1, indLines) * T.codeLh, T.codeM, T.codeM, BLOCK_OTHER); inIndCode = false; indLines = 0; indBlanks = 0; } };
  const skipComment = (idx: number, t: string, openLen: number, close: string, endOnly: boolean, flag: number): number => {
    const sc = t.indexOf(close, openLen);
    if (sc !== -1) return sc + close.length === t.length ? idx : -1;
    if (unclosed & flag) return -1;
    let j = idx + 1;
    while (j < lines.length && !(endOnly ? trimLine(lines[j]).endsWith(close) : lines[j].includes(close))) j++;
    return j < lines.length ? j : ((unclosed |= flag), -1);
  };

  for (let i = 0; i < lines.length; i++) {
    const ind = leadingIndent(lines[i]);
    if (ind === -1) { if (para.length) flushPara(); if (inIndCode) indBlanks++; if (list.length) sawBlank = true; continue; }
    const trimmed = trimLine(lines[i]);

    if (inIndCode) { if (ind >= 4) { indLines += indBlanks + 1; indBlanks = 0; continue; } flushIndCode(); }
    if (list.length) {
      const top = list[list.length - 1];
      if (ind >= top.cont && ind - top.cont <= 3) {
        const fm = matchFence(trimmed);
        if (fm) { const [endIdx, fh] = consumeFence(lines, i + 1, fm, top.cont + 3, false); listH += T.codeM + fh; sawBlank = false; i = endIdx; continue; }
      }
      const lm = ind <= top.cont + 3 && !RE.hr.test(trimmed) ? RE.list.exec(trimmed) : null;
      if (lm) {
        const ord = lm[2] ? 1 : 0, text = trimLine(trimmed.slice(lm[0].length)).replace(RE.task, ''), mc = ind + lm[0].length;
        if (ind >= top.cont) { top.fold = true; listH += T.nestedListMt; pushList(ind, mc, ord, top.colW, text); continue; }
        while (list.length > 1 && ind < list[list.length - 1].mark) list.pop();
        const cur = list[list.length - 1];
        if (list.length === 1 && ord !== cur.ord) flushList();
        else {
          if (sawBlank) makeLoose(cur);
          if (cur.loose || cur.fold) listH += T.listLooseGap; else { listH += T.listGap; cur.tight++; }
          cur.fold = false;
          if (ord !== cur.ord) { cur.ord = ord; cur.colW = Math.max(T.minColW, (list.length === 1 ? colW : list[list.length - 2].colW) - T.listIndent[ord]); }
          cur.cont = mc; sawBlank = false; addListLine(text, cur.colW); continue;
        }
      } else if (ind >= list[0].cont) {
        while (list.length > 1 && ind < list[list.length - 1].cont) list.pop();
        const cur = list[list.length - 1];
        if (sawBlank) { makeLoose(cur); listH += T.listParaGap; sawBlank = false; }
        addListLine(trimmed, cur.colW); continue;
      } else if (!sawBlank && !interruptsLazy(trimmed, false)) {
        measureInline(trimmed, acc); if (acc.vis) listH += visualLines(acc.cjk, acc.lat, T.bodyFs, top.colW) * T.bodyLh; continue;
      } else flushList();
    }

    if (ind >= 4 && !para.length) { inIndCode = true; indLines = 1; indBlanks = 0; continue; }
    const fc = trimmed.charCodeAt(0);
    if (ind <= 3) {
      if (para.length && RE.setext.test(trimmed)) { flushPara(fc === 61 ? 1 : 2); continue; }
      if (fc === 60 && trimmed.startsWith('<!--')) { const end = skipComment(i, trimmed, 4, '-->', false, 1); if (end !== -1) { flushPara(); i = end; continue; } }
      if (fc === 37 && trimmed.startsWith('%%')) { const end = skipComment(i, trimmed, 2, '%%', true, 2); if (end !== -1) { flushPara(); i = end; continue; } }
      if (fc === 91 && RE.fnDef.test(trimmed)) {
        flushPara();
        for (let k = i + 1; k < lines.length; k++) { const ni = leadingIndent(lines[k]); if (ni === -1) continue; if (ni < 2) break; i = k; }
        continue;
      }
      if (!para.length && fc === 91) { const used = matchLinkRef(trimmed, lines[i + 1]); if (used) { i += used - 1; continue; } }
      if (fc === 96 || fc === 126) { const fm = matchFence(trimmed); if (fm) { flushPara(); const [e, fh] = consumeFence(lines, i + 1, fm, 3, false); addBlock(fh, T.codeM, T.codeM, BLOCK_OTHER); i = e; continue; } }
      if (fc === 36 && trimmed.startsWith('$$')) {
        if (trimmed.length > 4 && trimmed.endsWith('$$')) { flushPara(); addBlock(T.mathPadY + T.mathLh, T.mathM, T.mathM, BLOCK_OTHER); continue; }
        if (trimmed.length === 2 && !(unclosed & 4)) {
          let j = i + 1, ml = 0;
          while (j < lines.length) { const mt = trimLine(lines[j]); if (mt.endsWith('$$')) { if (mt.length > 2) ml++; break; } if (mt) ml++; j++; }
          if (j < lines.length) { flushPara(); addBlock(T.mathPadY + Math.max(1, ml) * T.mathLh, T.mathM, T.mathM, BLOCK_OTHER); i = j; continue; }
          unclosed |= 4;
        }
      }
      if (fc === 35) { const hm = RE.atx.exec(trimmed); if (hm) { flushPara(); const [h, mt, mb] = headingMetrics(hm, trimmed, colW, acc); addBlock(h, mt, mb, BLOCK_OTHER); continue; } }
      if (RE.hr.test(trimmed)) { flushPara(); addBlock(T.hrH, T.hrM, T.hrM, BLOCK_OTHER); continue; }
      if (fc === 62) { flushPara(); i = consumeQuote(lines, i, trimmed, colW, acc, addBlock); continue; }
      const lm = RE.list.exec(trimmed);
      if (lm && (!para.length || !lm[2] || lm[2] === '1')) { flushPara(); listH = 0; pushList(ind, ind + lm[0].length, lm[2] ? 1 : 0, colW, trimLine(trimmed.slice(lm[0].length)).replace(RE.task, '')); continue; }
      const peekInd = i + 1 < lines.length ? leadingIndent(lines[i + 1]) : -1;
      if (peekInd >= 0 && peekInd <= 3) {
        const dt = trimLine(lines[i + 1]), dParts = dt.includes('|') ? dt.replace(/^\|/, '').replace(/\|$/, '').split('|') : null;
        const cols = dParts && dParts.every((p) => /^[ \t]*:?-+:?[ \t]*$/.test(p)) ? dParts.length : 0;
        const hdr = cols > 0 ? splitTableCells(trimmed) : null;
        if (hdr && hdr.length === cols) {
          flushPara();
          const cellW = Math.max(T.tblMinW, colW / cols - T.tblPadX);
          let tableH = tableRowHeight(hdr, cellW, acc), bodyRows = 0;
          for (i++; i + 1 < lines.length;) {
            const ri = leadingIndent(lines[i + 1]);
            if (ri === -1 || ri > 3) break;
            const rt = trimLine(lines[i + 1]);
            if (rt[0] === '>' || RE.atx.test(rt) || matchFence(rt) || RE.hr.test(rt) || !rt.includes('|')) break;
            i++; tableH += tableRowHeight(splitTableCells(rt), cellW, acc); bodyRows++;
          }
          addBlock(tableH + (bodyRows ? T.tblHdrB + (bodyRows - 1) * T.tblRowB : 0), T.tblM, T.tblM, BLOCK_OTHER); continue;
        }
      }
    }
    if (fc === 33) {
      const em = RE.embed.exec(trimmed);
      if (em) {
        if (RE.imgExt.test(trimLine(em[1].split(/[|#?]/, 1)[0]))) { para.push(-1, 0); continue; }
        flushPara(); addBlock(T.embedH, T.embedM, T.embedM, BLOCK_OTHER); continue;
      }
      if (RE.imgOnly.test(trimmed)) { para.push(-1, 0); continue; }
    }
    measureInline(trimmed, acc);
    if (acc.vis) para.push(acc.cjk, acc.lat);
  }

  flushPara(); flushList(); flushIndCode();
  return total;
}

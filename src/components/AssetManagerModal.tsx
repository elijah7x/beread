import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import '../styles/settings.css';
import * as bridge from '../services/bridge';
import { useVaultStore } from '../stores/vaultStore';
import type { TreeNode, VaultAssetEntry } from '../types';
import { displayFileName } from '../utils/fileName';
import { formatBytes } from '../utils/releaseNotes';
import { normalizePosixPath, toVaultRelativePath } from '../utils/vaultPath';
import {
  CloseIcon,
  OpenFolderIcon,
  SearchIcon,
  TrashIcon,
} from './ChromeIcons';

export interface AssetManagerModalProps {
  open: boolean;
  onClose: () => void;
}

type AssetFilterTab = 'all' | 'scattered' | 'unused';
type AssetMediaKind = 'image' | 'video' | 'audio' | 'pdf' | 'file';

interface NoteReference {
  notePath: string;
  noteName: string;
  noteRelPath: string;
}

interface AnalyzedAssetItem {
  asset: VaultAssetEntry;
  kind: AssetMediaKind;
  kindLabel: string;
  refs: NoteReference[];
}

interface MovedAssetRecord {
  oldAsset: VaultAssetEntry;
  newAbsPath: string;
  newRelPath: string;
  newName: string;
}

const IMAGE_EXTS = new Set([
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'svg',
  'avif',
  'bmp',
  'ico',
  'tif',
  'tiff',
  'heic',
  'heif',
]);
const VIDEO_EXTS = new Set(['mp4', 'mov', 'webm', 'm4v', 'mkv', 'avi', 'ogv', '3gp']);
const AUDIO_EXTS = new Set([
  'mp3',
  'wav',
  'm4a',
  'ogg',
  'flac',
  'aac',
  'opus',
  'weba',
  'aiff',
  'aif',
]);
const EXTERNAL_URL_RE = /^(?:https?:|mailto:|data:|blob:|javascript:|tauri:|asset:|#)/i;
const MARKDOWN_LINK_RE = /(!?\[[^\]\n]*\]\()([^)\n]+)(\))/g;
const MARKDOWN_REF_DEF_RE = /^([ \t]{0,3}\[[^\]\r\n]+\]:[ \t]*(?:\r?\n[ \t]+)?)([^\r\n]+)$/gm;
const WIKILINK_RE = /(!?\[\[)([^\]\n]+)(\]\])/g;
const HTML_SRC_RE =
  /(<(?:img|video|audio|source|iframe|embed|object)\b[^>]*?\bsrc\s*=\s*)(?:"([^"]+)"|'([^']+)'|([^\s>]+))/gi;
const FENCED_CODE_OPEN_RE = /^[ \t]{0,3}(`{3,}|~{3,})/;

function splitByFencedCodeBlocks(
  content: string
): Array<{ text: string; isCode: boolean }> {
  const chunks: Array<{ text: string; isCode: boolean }> = [];
  const lineRe = /[^\r\n]*(?:\r?\n|$)/g;
  let fenceChar = '';
  let fenceLen = 0;
  let segStart = 0;
  let pos = 0;

  while (pos < content.length) {
    lineRe.lastIndex = pos;
    const m = lineRe.exec(content);
    if (!m || m[0].length === 0) break;
    const line = m[0];
    const lineNoNl = line.replace(/\r?\n$/, '');
    const nextPos = pos + line.length;

    if (!fenceChar) {
      const openMatch = FENCED_CODE_OPEN_RE.exec(lineNoNl);
      if (openMatch) {
        const marker = openMatch[1];
        const ch = marker[0];
        const rest = lineNoNl.slice(openMatch[0].length);
        if (ch !== '`' || !rest.includes('`')) {
          if (pos > segStart) {
            chunks.push({ text: content.slice(segStart, pos), isCode: false });
          }
          segStart = pos;
          fenceChar = ch;
          fenceLen = marker.length;
        }
      }
    } else {
      const trimmedLeft = lineNoNl.replace(/^[ \t]{0,3}/, '');
      if (trimmedLeft.startsWith(fenceChar.repeat(fenceLen))) {
        let idx = 0;
        while (idx < trimmedLeft.length && trimmedLeft[idx] === fenceChar) {
          idx += 1;
        }
        if (trimmedLeft.slice(idx).trim().length === 0) {
          chunks.push({ text: content.slice(segStart, nextPos), isCode: true });
          segStart = nextPos;
          fenceChar = '';
          fenceLen = 0;
        }
      }
    }
    pos = nextPos;
  }

  if (segStart < content.length) {
    chunks.push({
      text: content.slice(segStart),
      isCode: Boolean(fenceChar),
    });
  }
  return chunks;
}

function isSupportedAttachmentFileName(fileName: string): boolean {
  const dot = fileName.lastIndexOf('.');
  if (dot <= 0 || dot >= fileName.length - 1) return false;
  const ext = fileName.slice(dot + 1).toLowerCase();
  return (
    IMAGE_EXTS.has(ext) ||
    ext === 'jfif' ||
    VIDEO_EXTS.has(ext) ||
    AUDIO_EXTS.has(ext) ||
    ext === 'pdf'
  );
}

function getParentDir(filePath: string): string {
  const normalized = normalizePosixPath(filePath);
  const idx = normalized.lastIndexOf('/');
  return idx > 0 ? normalized.slice(0, idx) : '';
}

function classifyMediaKind(fileName: string): { kind: AssetMediaKind; label: string } {
  const dot = fileName.lastIndexOf('.');
  const ext = dot > 0 ? fileName.slice(dot + 1).toLowerCase() : '';
  if (IMAGE_EXTS.has(ext)) return { kind: 'image', label: '图片' };
  if (VIDEO_EXTS.has(ext)) return { kind: 'video', label: '视频' };
  if (AUDIO_EXTS.has(ext)) return { kind: 'audio', label: '音频' };
  if (ext === 'pdf') return { kind: 'pdf', label: 'PDF' };
  return { kind: 'file', label: '文件' };
}

function safeDecodeUriPath(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function resolveRelativePosix(baseDir: string, relTarget: string): string {
  const baseParts = normalizePosixPath(baseDir).split('/').filter(Boolean);
  const relParts = relTarget.replace(/\\/g, '/').split('/');
  const stack = [...baseParts];
  for (const seg of relParts) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (stack.length > 0) stack.pop();
    } else {
      stack.push(seg);
    }
  }
  return '/' + stack.join('/');
}

function resolveLinkToAbsPath(
  rawTarget: string,
  notePath: string,
  vaultRoot: string
): string | null {
  const trimmed = rawTarget.trim();
  if (!trimmed || EXTERNAL_URL_RE.test(trimmed)) {
    return null;
  }
  const pathWithoutSuffix = trimmed.split(/[?#]/)[0]?.trim() ?? '';
  if (!pathWithoutSuffix) return null;
  const decoded = safeDecodeUriPath(pathWithoutSuffix).replace(/\\/g, '/');
  if (decoded.startsWith('file://')) {
    return normalizePosixPath(decoded.slice('file://'.length));
  }
  if (decoded.startsWith('/')) {
    if (vaultRoot && (decoded === vaultRoot || decoded.startsWith(`${vaultRoot}/`))) {
      return normalizePosixPath(decoded);
    }
    return vaultRoot
      ? resolveRelativePosix(vaultRoot, decoded.slice(1))
      : normalizePosixPath(decoded);
  }
  const noteDir = getParentDir(notePath) || vaultRoot;
  if (!noteDir) return null;
  return resolveRelativePosix(noteDir, decoded);
}

function computeRelativeLinkPath(fromFilePath: string, toAbsPath: string): string {
  const fromDir = getParentDir(fromFilePath);
  const fromParts = fromDir.split('/').filter(Boolean);
  const toParts = normalizePosixPath(toAbsPath).split('/').filter(Boolean);
  let common = 0;
  while (
    common < fromParts.length &&
    common < toParts.length &&
    fromParts[common] === toParts[common]
  ) {
    common += 1;
  }
  const upCount = fromParts.length - common;
  const downParts = toParts.slice(common);
  if (upCount === 0) {
    return `./${downParts.join('/')}`;
  }
  return `${'../'.repeat(upCount)}${downParts.join('/')}`;
}

function parseMarkdownLinkInner(inner: string): {
  leadingWs: string;
  angleBracket: boolean;
  rawPath: string;
  suffix: string;
  tail: string;
} | null {
  const leadingMatch = inner.match(/^(\s*)/);
  const leadingWs = leadingMatch ? leadingMatch[1] : '';
  const rest = inner.slice(leadingWs.length);
  if (!rest) return null;

  if (rest.startsWith('<')) {
    const closeIdx = rest.indexOf('>');
    if (closeIdx <= 1) return null;
    const rawInside = rest.slice(1, closeIdx);
    const tail = rest.slice(closeIdx + 1);
    const suffixMatch = rawInside.match(/^([^?#]+)([?#].*)?$/);
    if (!suffixMatch) return null;
    return {
      leadingWs,
      angleBracket: true,
      rawPath: suffixMatch[1],
      suffix: suffixMatch[2] ?? '',
      tail,
    };
  }

  const wsIdx = rest.search(/\s/);
  const urlToken = wsIdx >= 0 ? rest.slice(0, wsIdx) : rest;
  const tail = wsIdx >= 0 ? rest.slice(wsIdx) : '';
  const suffixMatch = urlToken.match(/^([^?#]+)([?#].*)?$/);
  if (!suffixMatch) return null;
  return {
    leadingWs,
    angleBracket: false,
    rawPath: suffixMatch[1],
    suffix: suffixMatch[2] ?? '',
    tail,
  };
}

function collectMarkdownFiles(nodes: TreeNode[]): TreeNode[] {
  const result: TreeNode[] = [];
  const walk = (list: TreeNode[]) => {
    for (const node of list) {
      if (node.isDir) {
        if (node.children && node.children.length > 0) {
          walk(node.children);
        }
      } else if (node.isMarkdown || /\.(md|markdown|mdx)$/i.test(node.name)) {
        result.push(node);
      }
    }
  };
  walk(nodes);
  return result;
}

function matchTargetToAsset(
  rawTarget: string,
  notePath: string,
  vaultRoot: string,
  byAbsPath: Map<string, VaultAssetEntry>,
  byRelPath: Map<string, VaultAssetEntry>,
  byBaseName: Map<string, VaultAssetEntry[]>,
  allowShortestName: boolean
): VaultAssetEntry | null {
  const resolvedAbs = resolveLinkToAbsPath(rawTarget, notePath, vaultRoot);
  if (resolvedAbs) {
    const exact = byAbsPath.get(resolvedAbs);
    if (exact) return exact;
  }

  const cleaned = safeDecodeUriPath(rawTarget.split(/[?#]/)[0]?.trim() ?? '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '');
  if (!cleaned) return null;

  const byRel = byRelPath.get(cleaned.toLowerCase());
  if (byRel) return byRel;

  if (allowShortestName && !cleaned.includes('/')) {
    const matches = byBaseName.get(cleaned.toLowerCase());
    if (matches && matches.length === 1) {
      return matches[0];
    }
    if (matches && matches.length > 1) {
      const noteDir = getParentDir(notePath);
      const localMatch = matches.find((m) =>
        normalizePosixPath(m.path).startsWith(`${noteDir}/`)
      );
      return localMatch ?? matches[0];
    }
  }

  return null;
}

export function scanNoteReferences(
  content: string,
  notePath: string,
  vaultRoot: string,
  byAbsPath: Map<string, VaultAssetEntry>,
  byRelPath: Map<string, VaultAssetEntry>,
  byBaseName: Map<string, VaultAssetEntry[]>
): Set<string> {
  const matchedAbsPaths = new Set<string>();

  for (const segment of splitByFencedCodeBlocks(content)) {
    if (segment.isCode) continue;
    const prose = segment.text;

    MARKDOWN_LINK_RE.lastIndex = 0;
    let mdMatch: RegExpExecArray | null;
    while ((mdMatch = MARKDOWN_LINK_RE.exec(prose)) !== null) {
      const parsed = parseMarkdownLinkInner(mdMatch[2]);
      if (!parsed) continue;
      const hit = matchTargetToAsset(
        parsed.rawPath,
        notePath,
        vaultRoot,
        byAbsPath,
        byRelPath,
        byBaseName,
        false
      );
      if (hit) {
        matchedAbsPaths.add(normalizePosixPath(hit.path));
      }
    }

    MARKDOWN_REF_DEF_RE.lastIndex = 0;
    let refDefMatch: RegExpExecArray | null;
    while ((refDefMatch = MARKDOWN_REF_DEF_RE.exec(prose)) !== null) {
      const parsed = parseMarkdownLinkInner(refDefMatch[2]);
      if (!parsed) continue;
      const hit = matchTargetToAsset(
        parsed.rawPath,
        notePath,
        vaultRoot,
        byAbsPath,
        byRelPath,
        byBaseName,
        false
      );
      if (hit) {
        matchedAbsPaths.add(normalizePosixPath(hit.path));
      }
    }

    WIKILINK_RE.lastIndex = 0;
    let wikiMatch: RegExpExecArray | null;
    while ((wikiMatch = WIKILINK_RE.exec(prose)) !== null) {
      const inner = wikiMatch[2];
      const targetBeforeAlias = inner.split('|')[0] ?? '';
      const targetBeforeAnchor = targetBeforeAlias.split('#')[0]?.trim() ?? '';
      if (!targetBeforeAnchor) continue;
      const hit = matchTargetToAsset(
        targetBeforeAnchor,
        notePath,
        vaultRoot,
        byAbsPath,
        byRelPath,
        byBaseName,
        true
      );
      if (hit) {
        matchedAbsPaths.add(normalizePosixPath(hit.path));
      }
    }

    HTML_SRC_RE.lastIndex = 0;
    let htmlMatch: RegExpExecArray | null;
    while ((htmlMatch = HTML_SRC_RE.exec(prose)) !== null) {
      const rawUrl = htmlMatch[2] ?? htmlMatch[3] ?? htmlMatch[4] ?? '';
      if (!rawUrl) continue;
      const hit = matchTargetToAsset(
        rawUrl,
        notePath,
        vaultRoot,
        byAbsPath,
        byRelPath,
        byBaseName,
        false
      );
      if (hit) {
        matchedAbsPaths.add(normalizePosixPath(hit.path));
      }
    }
  }

  return matchedAbsPaths;
}

export function rewriteNoteAssetLinks(
  content: string,
  notePath: string,
  vaultRoot: string,
  movedByOldAbs: Map<string, MovedAssetRecord>,
  movedByOldRel: Map<string, MovedAssetRecord>,
  movedByOldBaseName: Map<string, MovedAssetRecord[]>
): string {
  const resolveMoved = (
    rawTarget: string,
    allowShortestName: boolean
  ): MovedAssetRecord | null => {
    const resolvedAbs = resolveLinkToAbsPath(rawTarget, notePath, vaultRoot);
    if (resolvedAbs) {
      const exact = movedByOldAbs.get(resolvedAbs);
      if (exact) return exact;
    }
    const cleaned = safeDecodeUriPath(rawTarget.split(/[?#]/)[0]?.trim() ?? '')
      .replace(/\\/g, '/')
      .replace(/^\.\//, '');
    if (!cleaned) return null;
    const byRel = movedByOldRel.get(cleaned.toLowerCase());
    if (byRel) return byRel;
    if (allowShortestName && !cleaned.includes('/')) {
      const candidates = movedByOldBaseName.get(cleaned.toLowerCase());
      if (candidates && candidates.length === 1) {
        return candidates[0];
      }
      if (candidates && candidates.length > 1) {
        const noteDir = getParentDir(notePath);
        return (
          candidates.find((c) =>
            normalizePosixPath(c.oldAsset.path).startsWith(`${noteDir}/`)
          ) ?? candidates[0]
        );
      }
    }
    return null;
  };

  const rewriteProseSegment = (segmentText: string): string => {
    let updated = segmentText.replace(
      MARKDOWN_LINK_RE,
      (full, prefix: string, inner: string, close: string) => {
        const parsed = parseMarkdownLinkInner(inner);
        if (!parsed) return full;
        const moved = resolveMoved(parsed.rawPath, false);
        if (!moved) return full;
        let nextRel = computeRelativeLinkPath(notePath, moved.newAbsPath);
        if (!parsed.angleBracket && /\s/.test(nextRel)) {
          nextRel = nextRel.replace(/ /g, '%20');
        }
        const wrapped = parsed.angleBracket
          ? `<${nextRel}${parsed.suffix}>`
          : `${nextRel}${parsed.suffix}`;
        return `${prefix}${parsed.leadingWs}${wrapped}${parsed.tail}${close}`;
      }
    );

    updated = updated.replace(
      MARKDOWN_REF_DEF_RE,
      (full, prefix: string, inner: string) => {
        const parsed = parseMarkdownLinkInner(inner);
        if (!parsed) return full;
        const moved = resolveMoved(parsed.rawPath, false);
        if (!moved) return full;
        let nextRel = computeRelativeLinkPath(notePath, moved.newAbsPath);
        if (!parsed.angleBracket && /\s/.test(nextRel)) {
          nextRel = nextRel.replace(/ /g, '%20');
        }
        const wrapped = parsed.angleBracket
          ? `<${nextRel}${parsed.suffix}>`
          : `${nextRel}${parsed.suffix}`;
        return `${prefix}${parsed.leadingWs}${wrapped}${parsed.tail}`;
      }
    );

    updated = updated.replace(
      WIKILINK_RE,
      (full, prefix: string, inner: string, close: string) => {
        const pipeIdx = inner.indexOf('|');
        const targetPart = pipeIdx >= 0 ? inner.slice(0, pipeIdx) : inner;
        const aliasPart = pipeIdx >= 0 ? inner.slice(pipeIdx) : '';
        const hashIdx = targetPart.indexOf('#');
        const rawTarget = (hashIdx >= 0 ? targetPart.slice(0, hashIdx) : targetPart).trim();
        const anchorPart = hashIdx >= 0 ? targetPart.slice(hashIdx) : '';
        if (!rawTarget) return full;
        const moved = resolveMoved(rawTarget, true);
        if (!moved) return full;
        return `${prefix}${moved.newRelPath}${anchorPart}${aliasPart}${close}`;
      }
    );

    updated = updated.replace(
      HTML_SRC_RE,
      (
        full,
        prefix: string,
        dqUrl: string | undefined,
        sqUrl: string | undefined,
        bareUrl: string | undefined
      ) => {
        const rawUrl = dqUrl ?? sqUrl ?? bareUrl ?? '';
        if (!rawUrl) return full;
        const suffixMatch = rawUrl.match(/^([^?#]+)([?#].*)?$/);
        if (!suffixMatch) return full;
        const moved = resolveMoved(suffixMatch[1], false);
        if (!moved) return full;
        let nextRel = computeRelativeLinkPath(notePath, moved.newAbsPath);
        if (/\s/.test(nextRel)) {
          nextRel = nextRel.replace(/ /g, '%20');
        }
        const nextValue = `${nextRel}${suffixMatch[2] ?? ''}`;
        if (dqUrl !== undefined) return `${prefix}"${nextValue}"`;
        if (sqUrl !== undefined) return `${prefix}'${nextValue}'`;
        return `${prefix}${nextValue}`;
      }
    );

    return updated;
  };

  return splitByFencedCodeBlocks(content)
    .map((seg) => (seg.isCode ? seg.text : rewriteProseSegment(seg.text)))
    .join('');
}

function allocateUniqueAssetName(
  originalName: string,
  usedNamesLower: Set<string>
): string {
  if (!usedNamesLower.has(originalName.toLowerCase())) {
    usedNamesLower.add(originalName.toLowerCase());
    return originalName;
  }
  const dotIdx = originalName.lastIndexOf('.');
  const stem = dotIdx > 0 ? originalName.slice(0, dotIdx) : originalName;
  const ext = dotIdx > 0 ? originalName.slice(dotIdx) : '';
  for (let idx = 2; idx < 10_000; idx += 1) {
    const candidate = `${stem}-${idx}${ext}`;
    if (!usedNamesLower.has(candidate.toLowerCase())) {
      usedNamesLower.add(candidate.toLowerCase());
      return candidate;
    }
  }
  const fallback = `${stem}-${Date.now()}${ext}`;
  usedNamesLower.add(fallback.toLowerCase());
  return fallback;
}

async function refreshVaultTreeSafe(vaultPath: string): Promise<TreeNode[]> {
  const store = useVaultStore.getState() as unknown as {
    refreshTree?: () => Promise<void>;
    tree: TreeNode[];
  };
  if (typeof store.refreshTree === 'function') {
    await store.refreshTree();
    return useVaultStore.getState().tree;
  }
  if (!vaultPath) return store.tree;
  const nextTree = await bridge.listVaultTree(vaultPath);
  useVaultStore.setState({ tree: nextTree });
  return nextTree;
}

export const AssetManagerModal: React.FC<AssetManagerModalProps> = ({
  open,
  onClose,
}) => {
  const vaultPath = useVaultStore((s) => s.vaultPath);
  const selectFile = useVaultStore((s) => s.selectFile);

  const [items, setItems] = useState<AnalyzedAssetItem[]>([]);
  const [filterTab, setFilterTab] = useState<AssetFilterTab>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [isMigrating, setIsMigrating] = useState(false);
  const [isCleaningUnused, setIsCleaningUnused] = useState(false);
  const [confirmCleanUnused, setConfirmCleanUnused] = useState(false);
  const [deletingPath, setDeletingPath] = useState<string | null>(null);
  const [failedThumbPaths, setFailedThumbPaths] = useState<Record<string, boolean>>({});
  const [feedback, setFeedback] = useState<{ kind: 'info' | 'error'; text: string } | null>(
    null
  );

  const modalRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const isBusy = isMigrating || isCleaningUnused || deletingPath !== null;
  const isBusyRef = useRef(isBusy);
  isBusyRef.current = isBusy;

  const loadAssetsAndReferences = useCallback(async () => {
    const state = useVaultStore.getState();
    const currentVaultRoot = normalizePosixPath(state.vaultPath);
    if (!currentVaultRoot) {
      setItems([]);
      return;
    }

    setIsLoading(true);
    try {
      const rawAssets = await bridge.listVaultAssets();
      const assets = rawAssets.filter((asset) =>
        isSupportedAttachmentFileName(asset.name)
      );
      const byAbsPath = new Map<string, VaultAssetEntry>();
      const byRelPath = new Map<string, VaultAssetEntry>();
      const byBaseName = new Map<string, VaultAssetEntry[]>();
      const refsByAssetAbs = new Map<string, NoteReference[]>();

      for (const asset of assets) {
        const normAbs = normalizePosixPath(asset.path);
        byAbsPath.set(normAbs, asset);
        byRelPath.set(asset.relPath.replace(/\\/g, '/').toLowerCase(), asset);
        const baseLower = asset.name.toLowerCase();
        const existing = byBaseName.get(baseLower);
        if (existing) {
          existing.push(asset);
        } else {
          byBaseName.set(baseLower, [asset]);
        }
        refsByAssetAbs.set(normAbs, []);
      }

      const mdNodes = collectMarkdownFiles(state.tree);
      const BATCH_SIZE = 16;

      for (let i = 0; i < mdNodes.length; i += BATCH_SIZE) {
        const batch = mdNodes.slice(i, i + BATCH_SIZE);
        await Promise.all(
          batch.map(async (node) => {
            const latestState = useVaultStore.getState();
            let noteContent: string | null = null;
            if (latestState.activePath === node.path) {
              noteContent = latestState.content;
            } else if (latestState.tabDocs[node.path]?.loaded) {
              noteContent = latestState.tabDocs[node.path].content;
            } else {
              try {
                const doc = await bridge.readDocument(node.path);
                noteContent = doc.content;
              } catch {
                noteContent = null;
              }
            }
            if (!noteContent) return;

            const matchedAbs = scanNoteReferences(
              noteContent,
              node.path,
              currentVaultRoot,
              byAbsPath,
              byRelPath,
              byBaseName
            );
            if (matchedAbs.size === 0) return;

            const noteRef: NoteReference = {
              notePath: node.path,
              noteName: displayFileName(node.name),
              noteRelPath: toVaultRelativePath(node.path, currentVaultRoot) || node.name,
            };

            for (const assetAbs of matchedAbs) {
              refsByAssetAbs.get(assetAbs)?.push(noteRef);
            }
          })
        );
      }

      const analyzed: AnalyzedAssetItem[] = assets.map((asset) => {
        const normAbs = normalizePosixPath(asset.path);
        const { kind, label } = classifyMediaKind(asset.name);
        const refs = refsByAssetAbs.get(normAbs) ?? [];
        refs.sort((a, b) => a.noteRelPath.localeCompare(b.noteRelPath));
        return {
          asset,
          kind,
          kindLabel: label,
          refs,
        };
      });

      analyzed.sort((a, b) => {
        if (a.asset.inRootAssets !== b.asset.inRootAssets) {
          return a.asset.inRootAssets ? 1 : -1;
        }
        return a.asset.relPath.localeCompare(b.asset.relPath);
      });

      setItems(analyzed);
    } catch (err) {
      setFeedback({
        kind: 'error',
        text: `读取附件列表失败：${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    setFilterTab('all');
    setSearchQuery('');
    setConfirmCleanUnused(false);
    setFeedback(null);
    setFailedThumbPaths({});
    void loadAssetsAndReferences();
    const frame = window.requestAnimationFrame(() => {
      searchInputRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open, loadAssetsAndReferences]);

  useEffect(() => {
    if (!open || typeof window === 'undefined') return;

    const handleOutsidePointerDown = (e: PointerEvent) => {
      if (isBusyRef.current) return;
      const target = e.target as Node | null;
      if (!target) return;
      if (modalRef.current?.contains(target)) return;
      if (target instanceof Element && target.closest('.beread-context-menu')) {
        return;
      }
      onCloseRef.current();
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape' && !isBusyRef.current) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        onCloseRef.current();
      }
    };

    window.addEventListener('pointerdown', handleOutsidePointerDown, true);
    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.removeEventListener('pointerdown', handleOutsidePointerDown, true);
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [open]);

  const scatteredItems = useMemo(
    () => items.filter((item) => !item.asset.inRootAssets),
    [items]
  );
  const unusedItems = useMemo(
    () => items.filter((item) => item.refs.length === 0),
    [items]
  );

  const totalBytes = useMemo(
    () => items.reduce((sum, item) => sum + (item.asset.sizeBytes || 0), 0),
    [items]
  );

  const visibleItems = useMemo(() => {
    const base =
      filterTab === 'scattered'
        ? scatteredItems
        : filterTab === 'unused'
          ? unusedItems
          : items;
    const q = searchQuery.trim().toLowerCase();
    if (!q) return base;
    return base.filter(
      (item) =>
        item.asset.name.toLowerCase().includes(q) ||
        item.asset.relPath.toLowerCase().includes(q) ||
        item.kindLabel.toLowerCase().includes(q) ||
        item.refs.some(
          (r) =>
            r.noteName.toLowerCase().includes(q) ||
            r.noteRelPath.toLowerCase().includes(q)
        )
    );
  }, [items, scatteredItems, unusedItems, filterTab, searchQuery]);

  const handleJumpToNote = (notePath: string) => {
    void selectFile(notePath);
    onClose();
  };

  const handleRevealInFinder = async (path: string) => {
    try {
      await bridge.revealInFinder(path);
    } catch {
      // Ignore outside macOS runtime
    }
  };

  const handleDeleteSingle = async (asset: VaultAssetEntry) => {
    if (isBusy) return;
    setDeletingPath(asset.path);
    setFeedback(null);
    try {
      await bridge.deleteVaultEntry(asset.path);
      await refreshVaultTreeSafe(vaultPath);
      await loadAssetsAndReferences();
      setFeedback({ kind: 'info', text: `已将「${asset.name}」移入废纸篓` });
    } catch (err) {
      setFeedback({
        kind: 'error',
        text: `移入废纸篓失败：${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setDeletingPath(null);
    }
  };

  const handleConsolidateScattered = async () => {
    if (isBusy || scatteredItems.length === 0 || !vaultPath) return;
    const normalizedVault = normalizePosixPath(vaultPath);
    setIsMigrating(true);
    setConfirmCleanUnused(false);
    setFeedback(null);

    try {
      const usedRootNames = new Set<string>(
        items
          .filter((it) => it.asset.inRootAssets)
          .map((it) => it.asset.name.toLowerCase())
      );

      const plannedMoves: MovedAssetRecord[] = [];
      const candidateOldAssetDirs = new Set<string>();
      const affectedNotePaths = new Set<string>();

      for (const item of scatteredItems) {
        if (!isSupportedAttachmentFileName(item.asset.name)) continue;
        const asset = item.asset;
        const destName = allocateUniqueAssetName(asset.name, usedRootNames);
        const destAbsPath = `${normalizedVault}/assets/${destName}`;
        plannedMoves.push({
          oldAsset: asset,
          newAbsPath: destAbsPath,
          newRelPath: `assets/${destName}`,
          newName: destName,
        });

        const parentDir = getParentDir(asset.path);
        const rootAssetsDir = `${normalizedVault}/assets`;
        if (parentDir && parentDir !== rootAssetsDir) {
          const parentName = parentDir.split('/').pop()?.toLowerCase();
          if (parentName === 'assets') {
            candidateOldAssetDirs.add(parentDir);
          }
        }
        for (const ref of item.refs) {
          affectedNotePaths.add(ref.notePath);
        }
      }

      if (plannedMoves.length === 0) {
        setIsMigrating(false);
        return;
      }

      // Preflight all affected notes BEFORE moving any files on disk:
      // flush dirty open tabs through the conflict-checked surgical save path and
      // retain a verified disk SHA-256 baseline for every rewrite.
      const preflightNotes = new Map<
        string,
        { content: string; expectedSha256: string }
      >();
      for (const notePath of affectedNotePaths) {
        let storeState = useVaultStore.getState() as ReturnType<
          typeof useVaultStore.getState
        > & {
          saveDocumentSurgical?: (targetPath?: string) => Promise<boolean>;
        };
        const isActive = storeState.activePath === notePath;
        const openTab = storeState.tabDocs[notePath];
        const hasConflict = isActive
          ? storeState.externalConflict !== null
          : Boolean(openTab?.externalConflict);
        if (hasConflict) {
          throw new Error(
            `笔记「${displayFileName(notePath.split('/').pop() || notePath)}」存在未解决的外部修改冲突，请先解决冲突后再归集`
          );
        }

        const isNoteDirty = isActive
          ? storeState.isDirty
          : Boolean(openTab?.isDirty);
        if (isNoteDirty) {
          let flushed = false;
          if (typeof storeState.saveDocumentSurgical === 'function') {
            flushed = await storeState.saveDocumentSurgical(notePath);
          } else if (isActive) {
            await storeState.saveActiveDocument();
            flushed = !useVaultStore.getState().isDirty;
          }
          storeState = useVaultStore.getState();
          const stillDirty =
            storeState.activePath === notePath
              ? storeState.isDirty || storeState.externalConflict !== null
              : Boolean(
                  storeState.tabDocs[notePath]?.isDirty ||
                    storeState.tabDocs[notePath]?.externalConflict
                );
          if (!flushed || stillDirty) {
            throw new Error(
              `笔记「${displayFileName(notePath.split('/').pop() || notePath)}」尚未完成保存或发生外部冲突，已取消归集`
            );
          }
        }

        const doc = await bridge.readDocument(notePath);
        if (!doc.sha256) {
          throw new Error(
            `无法获取笔记「${displayFileName(notePath.split('/').pop() || notePath)}」的磁盘校验哈希`
          );
        }
        preflightNotes.set(notePath, {
          content: doc.content,
          expectedSha256: doc.sha256,
        });
      }

      const movedByOldAbs = new Map<string, MovedAssetRecord>();
      const movedByOldRel = new Map<string, MovedAssetRecord>();
      const movedByOldBaseName = new Map<string, MovedAssetRecord[]>();
      for (const rec of plannedMoves) {
        movedByOldAbs.set(normalizePosixPath(rec.oldAsset.path), rec);
        movedByOldRel.set(rec.oldAsset.relPath.replace(/\\/g, '/').toLowerCase(), rec);
        const baseLower = rec.oldAsset.name.toLowerCase();
        const existing = movedByOldBaseName.get(baseLower);
        if (existing) {
          existing.push(rec);
        } else {
          movedByOldBaseName.set(baseLower, [rec]);
        }
      }

      const completedMoves: Array<{ from: string; to: string }> = [];
      const completedNoteWrites: Array<{
        notePath: string;
        prevContent: string;
        prevSha256: string;
        writtenSha256: string;
      }> = [];

      const applySyncedTabContent = (
        notePath: string,
        nextContent: string,
        nextSha256: string
      ) => {
        useVaultStore.setState((state) => {
          const existingTab = state.tabDocs[notePath];
          const nextTabDocs = existingTab
            ? {
                ...state.tabDocs,
                [notePath]: {
                  ...existingTab,
                  content: nextContent,
                  savedContent: nextContent,
                  lastDiskContent: nextContent,
                  sha256: nextSha256,
                  isDirty: false,
                  externalConflict: null,
                  loaded: true,
                },
              }
            : state.tabDocs;

          if (state.activePath === notePath) {
            return {
              content: nextContent,
              savedContent: nextContent,
              lastDiskContent: nextContent,
              sha256: nextSha256,
              isDirty: false,
              externalConflict: null,
              tabDocs: nextTabDocs,
            };
          }
          return existingTab ? { tabDocs: nextTabDocs } : {};
        });
      };

      let updatedNoteCount = 0;
      try {
        for (const rec of plannedMoves) {
          await bridge.renameVaultEntry(rec.oldAsset.path, rec.newAbsPath);
          completedMoves.push({
            from: rec.oldAsset.path,
            to: rec.newAbsPath,
          });
        }

        for (const [notePath, preflight] of preflightNotes.entries()) {
          const nextContent = rewriteNoteAssetLinks(
            preflight.content,
            notePath,
            normalizedVault,
            movedByOldAbs,
            movedByOldRel,
            movedByOldBaseName
          );

          if (nextContent !== preflight.content) {
            const writeRes = await bridge.writeDocumentAtomic(
              notePath,
              nextContent,
              preflight.expectedSha256
            );
            completedNoteWrites.push({
              notePath,
              prevContent: preflight.content,
              prevSha256: preflight.expectedSha256,
              writtenSha256: writeRes.sha256,
            });
            updatedNoteCount += 1;
            applySyncedTabContent(notePath, nextContent, writeRes.sha256);
          }
        }
      } catch (migErr) {
        // Roll back completed note rewrites and completed asset moves in reverse order.
        for (let i = completedNoteWrites.length - 1; i >= 0; i -= 1) {
          const w = completedNoteWrites[i];
          try {
            const reverted = await bridge.writeDocumentAtomic(
              w.notePath,
              w.prevContent,
              w.writtenSha256
            );
            applySyncedTabContent(w.notePath, w.prevContent, reverted.sha256);
          } catch {
            // Preserve external changes if disk diverged during rollback.
          }
        }
        for (let i = completedMoves.length - 1; i >= 0; i -= 1) {
          const m = completedMoves[i];
          try {
            await bridge.renameVaultEntry(m.to, m.from);
          } catch {
            // Best-effort rollback if target was altered concurrently.
          }
        }
        throw migErr;
      }

      const sortedCandidateDirs = Array.from(candidateOldAssetDirs).sort(
        (a, b) => b.length - a.length
      );
      for (const oldDir of sortedCandidateDirs) {
        try {
          await bridge.deleteEmptyVaultDir(oldDir);
        } catch {
          // Directory is non-empty (e.g., hidden files, symlinks, scripts) or already gone
        }
      }

      await refreshVaultTreeSafe(vaultPath);
      await loadAssetsAndReferences();
      setFeedback({
        kind: 'info',
        text: `已归集 ${plannedMoves.length} 个附件至根目录 assets/，更新 ${updatedNoteCount} 篇笔记引用`,
      });
    } catch (err) {
      setFeedback({
        kind: 'error',
        text: `归集附件失败：${err instanceof Error ? err.message : String(err)}`,
      });
      await refreshVaultTreeSafe(vaultPath).catch(() => undefined);
      await loadAssetsAndReferences();
    } finally {
      setIsMigrating(false);
    }
  };

  const handleCleanUnused = async () => {
    if (isBusy || unusedItems.length === 0) return;
    setIsCleaningUnused(true);
    setFeedback(null);
    let removedCount = 0;
    try {
      for (const item of unusedItems) {
        await bridge.deleteVaultEntry(item.asset.path);
        removedCount += 1;
      }
      await refreshVaultTreeSafe(vaultPath);
      setConfirmCleanUnused(false);
      await loadAssetsAndReferences();
      setFeedback({
        kind: 'info',
        text: `已将 ${removedCount} 个未引用附件移入废纸篓`,
      });
    } catch (err) {
      setFeedback({
        kind: 'error',
        text: `清理未引用附件失败：${err instanceof Error ? err.message : String(err)}`,
      });
      await refreshVaultTreeSafe(vaultPath).catch(() => undefined);
      await loadAssetsAndReferences();
    } finally {
      setIsCleaningUnused(false);
    }
  };

  if (!open || typeof document === 'undefined') {
    return null;
  }

  return createPortal(
    <div
      className="beread-modal-backdrop beread-asset-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="管理附件资源"
    >
      <div ref={modalRef} className="beread-modal beread-asset-modal">
        <div className="beread-asset-modal-header">
          <div className="beread-asset-modal-title-group">
            <h3 className="beread-asset-modal-title">附件资源管理</h3>
            <span className="beread-asset-modal-subtitle">
              共 {items.length} 个文件 · {formatBytes(totalBytes)}
            </span>
          </div>
          <button
            type="button"
            className="beread-asset-close-btn"
            aria-label="关闭附件资源管理"
            disabled={isBusy}
            onClick={onClose}
          >
            <CloseIcon size={13} />
          </button>
        </div>

        <div className="beread-asset-modal-toolbar">
          <div className="beread-asset-filter-tabs" role="tablist" aria-label="附件筛选">
            <button
              type="button"
              role="tab"
              aria-selected={filterTab === 'all'}
              className={`beread-asset-filter-tab${filterTab === 'all' ? ' is-active' : ''}`}
              onClick={() => setFilterTab('all')}
            >
              全部 ({items.length})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={filterTab === 'scattered'}
              className={`beread-asset-filter-tab${filterTab === 'scattered' ? ' is-active' : ''}`}
              onClick={() => setFilterTab('scattered')}
            >
              子目录散落 ({scatteredItems.length})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={filterTab === 'unused'}
              className={`beread-asset-filter-tab${filterTab === 'unused' ? ' is-active' : ''}`}
              onClick={() => setFilterTab('unused')}
            >
              未引用 ({unusedItems.length})
            </button>
          </div>

          <div className="beread-asset-search-wrap">
            <SearchIcon size={13} className="beread-move-modal-item-icon" />
            <input
              ref={searchInputRef}
              type="text"
              className="beread-asset-search-input"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="搜索附件名、路径或引用笔记…"
              aria-label="搜索附件资源"
            />
          </div>
        </div>

        {(scatteredItems.length > 0 || unusedItems.length > 0) && (
          <div className="beread-asset-action-bar">
            {scatteredItems.length > 0 && (
              <button
                type="button"
                className="beread-mac-btn is-primary"
                disabled={isBusy}
                onClick={() => {
                  void handleConsolidateScattered();
                }}
              >
                {isMigrating
                  ? '正在归集…'
                  : `一键归集到根目录 assets/ (${scatteredItems.length})`}
              </button>
            )}

            {unusedItems.length > 0 && (
              <div className="beread-asset-clean-wrap">
                {confirmCleanUnused ? (
                  <div className="beread-inline-confirm">
                    <button
                      type="button"
                      className="beread-mac-btn is-danger"
                      disabled={isBusy}
                      onClick={() => {
                        void handleCleanUnused();
                      }}
                    >
                      {isCleaningUnused
                        ? '正在清理…'
                        : `确认移入废纸篓 (${unusedItems.length})`}
                    </button>
                    <button
                      type="button"
                      className="beread-mac-btn"
                      disabled={isBusy}
                      onClick={() => setConfirmCleanUnused(false)}
                    >
                      取消
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    className="beread-mac-btn"
                    disabled={isBusy}
                    onClick={() => setConfirmCleanUnused(true)}
                  >
                    清理未引用附件 ({unusedItems.length})
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        {feedback && (
          <div
            className={`beread-asset-feedback${feedback.kind === 'error' ? ' is-error' : ''}`}
            role={feedback.kind === 'error' ? 'alert' : 'status'}
          >
            {feedback.text}
          </div>
        )}

        <div className="beread-asset-list" role="list" aria-label="附件资源列表">
          {isLoading ? (
            <div className="beread-modal-empty">正在扫描 Vault 附件与引用关系…</div>
          ) : visibleItems.length === 0 ? (
            <div className="beread-modal-empty">
              {items.length === 0
                ? '当前 Vault 暂无图片、视频、音频或 PDF 附件'
                : '当前筛选条件下没有匹配的附件'}
            </div>
          ) : (
            visibleItems.map((item) => {
              const { asset, kind, kindLabel, refs } = item;
              const thumbUrl =
                kind === 'image' && !failedThumbPaths[asset.path]
                  ? bridge.resolveLocalAssetUrl(asset.path, '', vaultPath)
                  : null;
              const isDeletingThis = deletingPath === asset.path;

              return (
                <div
                  key={asset.path}
                  className={`beread-asset-item${isDeletingThis ? ' is-deleting' : ''}`}
                  role="listitem"
                >
                  <div className={`beread-asset-thumb is-${kind}`}>
                    {thumbUrl ? (
                      <img
                        src={thumbUrl}
                        alt={asset.name}
                        loading="lazy"
                        onError={() =>
                          setFailedThumbPaths((prev) => ({ ...prev, [asset.path]: true }))
                        }
                      />
                    ) : (
                      <span className="beread-asset-thumb-fallback">{kindLabel}</span>
                    )}
                  </div>

                  <div className="beread-asset-info">
                    <div className="beread-asset-name-row">
                      <span className="beread-asset-name" title={asset.name}>
                        {asset.name}
                      </span>
                      <span className={`beread-asset-kind-badge is-${kind}`}>
                        {kindLabel}
                      </span>
                      {!asset.inRootAssets && (
                        <span className="beread-asset-scattered-badge">子目录散落</span>
                      )}
                      <span className="beread-asset-size">
                        {formatBytes(asset.sizeBytes)}
                      </span>
                    </div>

                    <div className="beread-asset-relpath" title={asset.relPath}>
                      {asset.relPath}
                    </div>

                    <div className="beread-asset-refs">
                      {refs.length === 0 ? (
                        <span className="beread-asset-unref">未被任何笔记引用</span>
                      ) : (
                        refs.map((ref) => (
                          <button
                            key={ref.notePath}
                            type="button"
                            className="beread-asset-ref-chip"
                            title={`跳转到 ${ref.noteRelPath}`}
                            onClick={() => handleJumpToNote(ref.notePath)}
                          >
                            {ref.noteName}
                          </button>
                        ))
                      )}
                    </div>
                  </div>

                  <div className="beread-asset-item-actions">
                    <button
                      type="button"
                      className="beread-asset-icon-btn"
                      title="在访达中显示"
                      aria-label={`在访达中显示 ${asset.name}`}
                      disabled={isBusy}
                      onClick={() => {
                        void handleRevealInFinder(asset.path);
                      }}
                    >
                      <OpenFolderIcon size={14} />
                    </button>
                    <button
                      type="button"
                      className="beread-asset-icon-btn is-danger"
                      title="移入废纸篓"
                      aria-label={`移入废纸篓 ${asset.name}`}
                      disabled={isBusy}
                      onClick={() => {
                        void handleDeleteSingle(asset);
                      }}
                    >
                      <TrashIcon size={14} />
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </div>

        <div className="beread-modal-footer">
          <span>新粘贴的媒体文件默认存放于根目录 assets/ · 删除操作安全移入废纸篓</span>
          <span>
            {visibleItems.length}/{items.length} 项
          </span>
        </div>
      </div>
    </div>,
    document.body
  );
};

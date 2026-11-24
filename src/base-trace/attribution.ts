import { getRequiredItem } from '../utils.js';
import type { ExtensionToolContribution, TraceBucket, TraceLineEvidence } from './types.js';

/**
 * Rules that Pi 1.6 adds itself, with no owning tool (see `buildRules` in Pi's
 * `core/system-prompt.js`). A tool that declares the same text still owns the line,
 * because Pi adds tool guidelines before these and keeps only the first copy.
 */
const PI_CORE_RULES = new Set([
  'Use bash or PowerShell for file operations like listing, searching, and finding files',
  'Use PowerShell for file operations like listing, searching, and finding files',
  'Use bash for file operations like ls, rg, find',
  'Be concise in your responses',
  'Show file paths clearly when working with files',
]);

/**
 * Normalize a snippet string the same way pi core does:
 * collapse all whitespace (including newlines) to single spaces, then trim.
 */
export function normalizeSnippet(text: string): string {
  return text.replaceAll(/\s+/g, ' ').trim();
}

/**
 * Extract the tool name from a "- toolName: snippet" line.
 * Returns empty string if the line doesn't match the pattern.
 */
function extractToolName(line: string): string {
  const match = line.match(/^- (\S+):/);
  return match?.[1] ?? '';
}

/**
 * Extract the guideline text from a "- guideline text" line.
 * Returns the text after "- ", trimmed.
 */
function extractGuidelineText(line: string): string {
  if (line.startsWith('- ')) {
    return line.slice(2).trim();
  }
  return line.trim();
}

interface AttributionResult {
  buckets: TraceBucket[];
  evidence: TraceLineEvidence[];
}

/** Attribute a single line from the set of source paths that contributed its text. */
function attributeLine(
  line: string,
  kind: 'tool-line' | 'guideline-line',
  tokenize: (text: string) => number,
  contributorPaths: ReadonlySet<string>,
  builtInPaths: ReadonlySet<string>,
  isCoreRule: boolean,
): TraceLineEvidence {
  const tokens = tokenize(line);
  const contributors = [...contributorPaths];

  if (contributors.length === 0) {
    return isCoreRule
      ? { line, tokens, kind, contributors: ['built-in'], bucket: 'built-in' }
      : { line, tokens, kind, contributors: [], bucket: 'unattributed' };
  }

  const external = contributors.filter((path) => !builtInPaths.has(path));
  if (external.length === 0) {
    return { line, tokens, kind, contributors, bucket: 'built-in' };
  }
  if (contributors.length === 1) {
    return { line, tokens, kind, contributors, bucket: 'extension' };
  }
  return { line, tokens, kind, contributors, bucket: 'shared' };
}

/** Resolve the bucket id and label from an evidence item. */
function resolveBucketId(e: TraceLineEvidence): { id: string; label: string } {
  if (e.bucket === 'built-in') {
    return { id: 'built-in', label: 'Built-in (Pi)' };
  }
  if (e.bucket === 'shared') {
    return { id: 'shared', label: 'Shared (multi-extension)' };
  }
  if (e.bucket === 'unattributed') {
    return { id: 'unattributed', label: 'Unattributed' };
  }
  const contributor = getRequiredItem(e.contributors, 0);
  return { id: contributor, label: contributor };
}

/**
 * Attribute Base prompt tool and guideline lines to extension sources.
 *
 * Accepts a tokenize function for counting tokens (e.g. estimateTokens).
 */
export function attributeBasePrompt(
  toolLines: string[],
  guidelineLines: string[],
  contributions: ExtensionToolContribution[],
  baseTokens: number,
  tokenize: (text: string) => number = (t) => t.length,
): AttributionResult {
  if (toolLines.length === 0 && guidelineLines.length === 0) {
    return { buckets: [], evidence: [] };
  }

  // Distinct source paths per rendered text. Several tools from one extension that
  // declare the same guideline count once, so the line stays with that extension.
  const builtInPaths = new Set(contributions.filter((c) => c.builtIn).map((c) => c.extensionPath));
  const toolSnippetMap = new Map<string, Set<string>>();
  const guidelineMap = new Map<string, Set<string>>();
  const addPath = (map: Map<string, Set<string>>, key: string, path: string): void => {
    const paths = map.get(key) ?? new Set<string>();
    paths.add(path);
    map.set(key, paths);
  };
  for (const c of contributions) {
    if (c.snippet) {
      addPath(toolSnippetMap, `${c.toolName}:${normalizeSnippet(c.snippet)}`, c.extensionPath);
    }
    for (const g of c.guidelines) {
      const normalized = g.trim();
      if (normalized.length > 0) {
        addPath(guidelineMap, normalized, c.extensionPath);
      }
    }
  }
  const none = new Set<string>();

  const evidence: TraceLineEvidence[] = [];

  for (const line of toolLines) {
    const toolName = extractToolName(line);
    const snippetPart = line.replace(/^- \S+:\s*/, '');
    const paths = toolSnippetMap.get(`${toolName}:${normalizeSnippet(snippetPart)}`) ?? none;
    evidence.push(attributeLine(line, 'tool-line', tokenize, paths, builtInPaths, false));
  }

  for (const line of guidelineLines) {
    const text = extractGuidelineText(line);
    const paths = guidelineMap.get(text) ?? none;
    evidence.push(
      attributeLine(line, 'guideline-line', tokenize, paths, builtInPaths, PI_CORE_RULES.has(text)),
    );
  }

  // Aggregate into buckets
  const bucketMap = new Map<string, { label: string; tokens: number; lineCount: number }>();

  for (const e of evidence) {
    const { id, label } = resolveBucketId(e);
    const existing = bucketMap.get(id) ?? { label, tokens: 0, lineCount: 0 };
    existing.tokens += e.tokens;
    existing.lineCount += 1;
    bucketMap.set(id, existing);
  }

  const buckets: TraceBucket[] = [...bucketMap.entries()]
    .map(([id, data]) => ({
      id,
      label: data.label,
      tokens: data.tokens,
      lineCount: data.lineCount,
      pctOfBase: baseTokens > 0 ? (data.tokens / baseTokens) * 100 : 0,
    }))
    .toSorted((a, b) => b.tokens - a.tokens);

  return { buckets, evidence };
}

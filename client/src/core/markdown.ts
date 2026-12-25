/**
 * Pure-Node structural Markdown parser for P2.1-A read-only project status analysis.
 *
 * Key safety & accuracy guarantees:
 * - Tracks fenced code blocks (``` and ~~~), excludes them from semantic extraction,
 *   and flags unclosed fences as potential half-writes.
 * - Excludes blockquotes (`> ...`, such as handoff prompts) from active-task extraction.
 * - Preserves exact 1-based line numbers for headings, anchors, paragraphs, bullets, and tables.
 * - Links `<a id="...">` anchors directly to the following heading/section.
 */

export type MarkdownLink = {
  text: string;
  href: string;
  line: number;
};

export type MarkdownTableRow = {
  cells: string[];
  line: number;
  raw: string;
};

export type MarkdownTable = {
  headers: string[];
  headerLine: number;
  separatorLine: number;
  separatorValid: boolean;
  rows: MarkdownTableRow[];
  lineEnd: number;
  sectionIndex: number;
};

export type MarkdownBullet = {
  ordered: boolean;
  marker: string;
  text: string;
  line: number;
  sectionIndex: number;
};

export type MarkdownParagraph = {
  text: string;
  lineStart: number;
  lineEnd: number;
  sectionIndex: number;
};

export type MarkdownSection = {
  index: number;
  level: number; // 0 = document preamble before first heading
  title: string;
  anchorId: string | null;
  headingPath: string[];
  lineStart: number;
  lineEnd: number;
  isNonAuthoritativeZone: boolean;
  paragraphs: MarkdownParagraph[];
  bullets: MarkdownBullet[];
  tables: MarkdownTable[];
  links: MarkdownLink[];
};

export type ParsedMarkdown = {
  lines: string[];
  hasUnclosedFence: boolean;
  unclosedFenceLine: number | null;
  sections: MarkdownSection[];
  allTables: MarkdownTable[];
  allLinks: MarkdownLink[];
};

const NON_AUTHORITATIVE_HEADING_RE =
  /下次换手怎样更新|如何更新本页|换机须另带|现有装配工作台基线|旧工作台|M3\s*以后恢复的工作|AI-01\s*与主线的集成清单|怎样停止修补|历史归档清单|工作目录与.*归档|示例|推演/i;

function splitPipeRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1);
  const cells: string[] = [];
  let cur = '';
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === '\\' && i + 1 < trimmed.length && trimmed[i + 1] === '|') {
      cur += '|';
      i++;
    } else if (ch === '|') {
      cells.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  cells.push(cur.trim());
  return cells;
}

function isTableSeparatorRow(cells: string[]): boolean {
  if (!cells.length) return false;
  return cells.every((c) => /^:?-{1,}:?$/.test(c.trim()));
}

export function extractInlineLinks(text: string, line: number): MarkdownLink[] {
  const out: MarkdownLink[] = [];
  const re = /\[([^\]]+)\]\(([^)\s]+)\)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    out.push({ text: m[1].trim(), href: m[2].trim(), line });
  }
  return out;
}

export function stripMarkdownFormatting(text: string): string {
  return text
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function parseMarkdownDocument(rawText: string): ParsedMarkdown {
  const normalized = rawText.replace(/^\uFEFF/, '');
  const lines = normalized.split(/\r?\n/);

  const sections: MarkdownSection[] = [];
  const allTables: MarkdownTable[] = [];
  const allLinks: MarkdownLink[] = [];

  const headingStack: { level: number; title: string }[] = [];

  const makeSection = (
    level: number,
    title: string,
    anchorId: string | null,
    lineStart: number,
  ): MarkdownSection => {
    while (headingStack.length > 0 && headingStack[headingStack.length - 1].level >= level) {
      headingStack.pop();
    }
    if (level > 0) {
      headingStack.push({ level, title });
    }
    const headingPath = headingStack.map((h) => h.title);
    const isNonAuthoritativeZone = headingPath.some((h) => NON_AUTHORITATIVE_HEADING_RE.test(h));
    const sec: MarkdownSection = {
      index: sections.length,
      level,
      title,
      anchorId,
      headingPath,
      lineStart,
      lineEnd: lineStart,
      isNonAuthoritativeZone,
      paragraphs: [],
      bullets: [],
      tables: [],
      links: [],
    };
    sections.push(sec);
    return sec;
  };

  let current = makeSection(0, '', null, 1);
  let pendingAnchor: { id: string; line: number } | null = null;
  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;
  let fenceStartLine: number | null = null;

  let paraLines: string[] = [];
  let paraStart = 0;

  const flushParagraph = (endLine: number) => {
    if (paraLines.length === 0) return;
    const text = paraLines.join(' ').trim();
    if (text) {
      current.paragraphs.push({
        text,
        lineStart: paraStart,
        lineEnd: endLine,
        sectionIndex: current.index,
      });
    }
    paraLines = [];
    paraStart = 0;
  };

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const raw = lines[i];
    const trimmed = raw.trim();

    // Handle fenced code blocks (strictly excluded from semantic extraction).
    const fenceMatch = trimmed.match(/^(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      const ch = marker[0] as '`' | '~';
      if (!fenceChar) {
        flushParagraph(lineNo - 1);
        fenceChar = ch;
        fenceLen = marker.length;
        fenceStartLine = lineNo;
        continue;
      }
      if (ch === fenceChar && marker.length >= fenceLen && trimmed.slice(marker.length).trim() === '') {
        fenceChar = null;
        fenceLen = 0;
        fenceStartLine = null;
        continue;
      }
    }
    if (fenceChar) {
      current.lineEnd = lineNo;
      continue;
    }

    // Track explicit HTML anchors `<a id="..."></a>`.
    const anchorMatch = trimmed.match(/^<a\s+id=["']([^"']+)["']\s*><\/a>$/i);
    if (anchorMatch) {
      flushParagraph(lineNo - 1);
      pendingAnchor = { id: anchorMatch[1], line: lineNo };
      current.lineEnd = lineNo;
      continue;
    }

    // Headings
    const headingMatch = trimmed.match(/^(#{1,6})\s+(.+?)\s*#*$/);
    if (headingMatch) {
      flushParagraph(lineNo - 1);
      current.lineEnd = Math.max(current.lineStart, lineNo - 1);
      const level = headingMatch[1].length;
      const title = headingMatch[2].trim();
      const anchor = pendingAnchor && lineNo - pendingAnchor.line <= 3 ? pendingAnchor.id : null;
      pendingAnchor = null;
      current = makeSection(level, title, anchor, lineNo);
      const links = extractInlineLinks(title, lineNo);
      current.links.push(...links);
      allLinks.push(...links);
      continue;
    }

    // Ignore blockquotes (prompt templates / handoff quotes / motto blocks) for semantic parsing.
    if (trimmed.startsWith('>')) {
      flushParagraph(lineNo - 1);
      current.lineEnd = lineNo;
      continue;
    }

    // Ignore horizontal rules or raw HTML details/summary wrapper lines.
    if (/^---+$/.test(trimmed) || /^<\/?(details|summary)\b/i.test(trimmed)) {
      flushParagraph(lineNo - 1);
      current.lineEnd = lineNo;
      continue;
    }

    // Blank line flushes paragraph.
    if (!trimmed) {
      flushParagraph(lineNo - 1);
      current.lineEnd = lineNo;
      continue;
    }

    // Collect links on non-code, non-blockquote lines.
    const lineLinks = extractInlineLinks(raw, lineNo);
    if (lineLinks.length) {
      current.links.push(...lineLinks);
      allLinks.push(...lineLinks);
    }

    // Pipe table detection (must have header row + separator row on next line).
    if (trimmed.includes('|') && i + 1 < lines.length) {
      const nextTrimmed = lines[i + 1].trim();
      if (nextTrimmed.includes('|')) {
        const headerCells = splitPipeRow(trimmed);
        const sepCells = splitPipeRow(nextTrimmed);
        if (headerCells.length >= 2 && sepCells.length === headerCells.length && isTableSeparatorRow(sepCells)) {
          flushParagraph(lineNo - 1);
          const rows: MarkdownTableRow[] = [];
          let j = i + 2;
          while (j < lines.length) {
            const rowTrimmed = lines[j].trim();
            if (!rowTrimmed || !rowTrimmed.includes('|')) break;
            if (/^(`{3,}|~{3,})/.test(rowTrimmed) || /^#{1,6}\s/.test(rowTrimmed)) break;
            const cells = splitPipeRow(rowTrimmed);
            const rowLinks = extractInlineLinks(lines[j], j + 1);
            if (rowLinks.length) {
              current.links.push(...rowLinks);
              allLinks.push(...rowLinks);
            }
            rows.push({ cells, line: j + 1, raw: lines[j] });
            j++;
          }
          const table: MarkdownTable = {
            headers: headerCells,
            headerLine: lineNo,
            separatorLine: lineNo + 1,
            separatorValid: true,
            rows,
            lineEnd: j,
            sectionIndex: current.index,
          };
          current.tables.push(table);
          allTables.push(table);
          current.lineEnd = j;
          i = j - 1;
          continue;
        }
      }
    }

    // Ordered / unordered list items
    const bulletMatch = raw.match(/^\s*([-*+]|\d+\.)\s+(.+)$/);
    if (bulletMatch) {
      flushParagraph(lineNo - 1);
      const marker = bulletMatch[1];
      current.bullets.push({
        ordered: /^\d+\.$/.test(marker),
        marker,
        text: bulletMatch[2].trim(),
        line: lineNo,
        sectionIndex: current.index,
      });
      current.lineEnd = lineNo;
      continue;
    }

    // Regular paragraph line
    if (paraLines.length === 0) paraStart = lineNo;
    paraLines.push(trimmed);
    current.lineEnd = lineNo;
  }

  flushParagraph(lines.length);
  current.lineEnd = lines.length;

  return {
    lines,
    hasUnclosedFence: fenceChar !== null,
    unclosedFenceLine: fenceStartLine,
    sections,
    allTables,
    allLinks,
  };
}

export function findSection(
  doc: ParsedMarkdown,
  opts: { anchorId?: string; headingPattern?: RegExp; excludeNonAuthoritative?: boolean },
): MarkdownSection | null {
  for (const s of doc.sections) {
    if (opts.excludeNonAuthoritative && s.isNonAuthoritativeZone) continue;
    if (opts.anchorId && s.anchorId?.toLowerCase() === opts.anchorId.toLowerCase()) {
      return s;
    }
  }
  if (opts.headingPattern) {
    for (const s of doc.sections) {
      if (opts.excludeNonAuthoritative && s.isNonAuthoritativeZone) continue;
      if (opts.headingPattern.test(s.title)) {
        return s;
      }
    }
  }
  return null;
}

/**
 * Returns a section together with all its nested child subsections (strictly higher heading level)
 * up until the next sibling or parent heading.
 */
export function getSectionSubtree(doc: ParsedMarkdown, rootSection: MarkdownSection): MarkdownSection[] {
  const out: MarkdownSection[] = [rootSection];
  for (let i = rootSection.index + 1; i < doc.sections.length; i++) {
    const s = doc.sections[i];
    if (rootSection.level > 0 && s.level > 0 && s.level <= rootSection.level) break;
    out.push(s);
  }
  return out;
}

export function excerptLines(lines: string[], lineStart: number, lineEnd: number, maxChars = 260): string {
  const s = Math.max(1, lineStart);
  const e = Math.min(lines.length, Math.max(s, lineEnd));
  const joined = lines
    .slice(s - 1, e)
    .map((l) => l.trim())
    .filter(Boolean)
    .join(' ')
    .trim();
  if (joined.length <= maxChars) return joined;
  return joined.slice(0, maxChars - 1) + '…';
}

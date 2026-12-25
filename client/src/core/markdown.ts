/**
 * Pure-Node structural Markdown parser for universal project document analysis.
 * - Tracks fenced code blocks (``` and ~~~) and flags unclosed fences as potential half-writes.
 * - Preserves exact 1-based line numbers for headings, anchors, paragraphs, bullets, checkboxes, and tables.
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
  rows: MarkdownTableRow[];
  lineEnd: number;
  sectionIndex: number;
};

export type MarkdownBullet = {
  ordered: boolean;
  marker: string;
  text: string;
  cleanText: string;
  checkbox: 'checked' | 'unchecked' | null;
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
  level: number; // 0 = preamble before first heading
  title: string;
  anchorId: string | null;
  headingPath: string[];
  lineStart: number;
  lineEnd: number;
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
    if (level > 0) headingStack.push({ level, title });
    const sec: MarkdownSection = {
      index: sections.length,
      level,
      title,
      anchorId,
      headingPath: headingStack.map((h) => h.title),
      lineStart,
      lineEnd: lineStart,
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

    const anchorMatch = trimmed.match(/^<a\s+id=["']([^"']+)["']\s*><\/a>$/i);
    if (anchorMatch) {
      flushParagraph(lineNo - 1);
      pendingAnchor = { id: anchorMatch[1], line: lineNo };
      current.lineEnd = lineNo;
      continue;
    }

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

    if (trimmed.startsWith('>')) {
      flushParagraph(lineNo - 1);
      current.lineEnd = lineNo;
      continue;
    }

    if (/^---+$/.test(trimmed) || /^<\/?(details|summary)\b/i.test(trimmed)) {
      flushParagraph(lineNo - 1);
      current.lineEnd = lineNo;
      continue;
    }

    if (!trimmed) {
      flushParagraph(lineNo - 1);
      current.lineEnd = lineNo;
      continue;
    }

    const lineLinks = extractInlineLinks(raw, lineNo);
    if (lineLinks.length) {
      current.links.push(...lineLinks);
      allLinks.push(...lineLinks);
    }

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

    const bulletMatch = raw.match(/^\s*([-*+]|\d+\.)\s+(.+)$/);
    if (bulletMatch) {
      flushParagraph(lineNo - 1);
      const marker = bulletMatch[1];
      const text = bulletMatch[2].trim();
      const cbMatch = /^\[([ xX])\]\s+(.+)$/.exec(text);
      const checkbox: 'checked' | 'unchecked' | null = cbMatch
        ? cbMatch[1].toLowerCase() === 'x'
          ? 'checked'
          : 'unchecked'
        : null;
      const cleanText = stripMarkdownFormatting(cbMatch ? cbMatch[2] : text);
      current.bullets.push({
        ordered: /^\d+\.$/.test(marker),
        marker,
        text,
        cleanText,
        checkbox,
        line: lineNo,
        sectionIndex: current.index,
      });
      current.lineEnd = lineNo;
      continue;
    }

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

export function extractMarkdownHeadings(rawText: string, maxHeadings = 40): { level: number; title: string; line: number }[] {
  const parsed = parseMarkdownDocument(rawText);
  return parsed.sections
    .filter((s) => s.level >= 1 && s.level <= 3 && s.title.trim().length > 0)
    .slice(0, maxHeadings)
    .map((s) => ({ level: s.level, title: stripMarkdownFormatting(s.title), line: s.lineStart }));
}

export function excerptLines(lines: string[], lineStart: number, lineEnd: number, maxChars = 240): string {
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

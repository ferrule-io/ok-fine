import { createContext, Script } from "node:vm";
import { marked, type TokensList } from "marked";
import { conceptIdOfPath, PROJECT_RE, resolveBundlePath, SEGMENT_RE } from "./paths.js";

const FOOTNOTE_RE = /\[\^([^\][\s]+)\](?!:)/g;

/** marked is superlinear on some inputs (unmatched links, deep nesting); a longer lex is abandoned. */
const LEX_BUDGET_MS = 2000;
/** Bodies up to this length lex fast whatever they contain, so they skip the vm call. */
const UNGUARDED_CHARS = 4096;

const lexSandbox: { run: (() => TokensList) | null } = { run: null };
createContext(lexSandbox);
const lexScript = new Script("run()");

// Parsing, linting, and footnote checks of one concept each need its tokens.
let lastBody: string | null = null;
let lastTokens: TokensList | null = null;

/** Lexes `body` within a time budget; null when it takes too long or nests too deeply. Never throws. */
function lex(body: string): TokensList | null {
  if (body === lastBody) {
    return lastTokens;
  }
  let tokens: TokensList | null;
  try {
    if (body.length <= UNGUARDED_CHARS) {
      tokens = marked.lexer(body);
    } else {
      // A vm timeout is the only way to interrupt synchronous code, including a running regex.
      lexSandbox.run = () => marked.lexer(body);
      tokens = lexScript.runInContext(lexSandbox, { timeout: LEX_BUDGET_MS }) as TokensList;
    }
  } catch {
    tokens = null;
  } finally {
    lexSandbox.run = null;
  }
  lastBody = body;
  lastTokens = tokens;
  return tokens;
}

/** True when `body` cannot be parsed within the budget; its links and footnotes are then unknown. */
export function isMarkdownTooComplex(body: string): boolean {
  return lex(body) === null;
}

export interface CrossProjectLink {
  project: string;
  id: string;
}

export function parseCrossProjectTarget(rawHref: string): CrossProjectLink | null {
  if (!rawHref) {
    return null;
  }
  let href = rawHref;
  try {
    href = decodeURI(href);
  } catch {
    // ignore URI decode failures
  }

  if (href.includes("\\")) {
    return null;
  }

  const trimmed = href.trim();
  if (!trimmed.toLowerCase().startsWith("okf://")) {
    return null;
  }

  let withoutHash = trimmed;
  const hashIdx = withoutHash.indexOf("#");
  if (hashIdx !== -1) {
    withoutHash = withoutHash.slice(0, hashIdx);
  }
  const queryIdx = withoutHash.indexOf("?");
  if (queryIdx !== -1) {
    withoutHash = withoutHash.slice(0, queryIdx);
  }

  const rest = withoutHash.slice(6);
  const slashIdx = rest.indexOf("/");
  if (slashIdx === -1) {
    return null;
  }

  const project = rest.slice(0, slashIdx);
  if (!PROJECT_RE.test(project)) {
    return null;
  }

  let target = rest.slice(slashIdx + 1);
  if (target.endsWith(".md")) {
    target = target.slice(0, -3);
  }
  if (target.length === 0 || target.length > 512) {
    return null;
  }

  const segments = target.split("/");
  if (segments.length > 12) {
    return null;
  }

  for (const seg of segments) {
    if (!SEGMENT_RE.test(seg)) {
      return null;
    }
  }

  const lastSeg = segments[segments.length - 1];
  if (!lastSeg) {
    return null;
  }
  const lastLower = lastSeg.toLowerCase();
  if (lastLower === "index" || lastLower === "log") {
    return null;
  }

  return { project, id: segments.join("/") };
}

export function extractCrossProjectLinks(body: string): CrossProjectLink[] {
  const tokens = lex(body);
  if (!tokens) {
    return [];
  }
  const found: CrossProjectLink[] = [];
  const seen = new Set<string>();

  marked.walkTokens(tokens, (token) => {
    if (token.type !== "link" || token.raw.startsWith("[^")) {
      return;
    }

    const target = parseCrossProjectTarget(token.href);
    if (!target) {
      return;
    }

    const key = `${target.project}/${target.id}`;
    if (!seen.has(key)) {
      seen.add(key);
      found.push(target);
    }
  });

  return found;
}

export function extractLinks(body: string, conceptId: string): string[] {
  const tokens = lex(body);
  if (!tokens) {
    return [];
  }
  const found: string[] = [];
  const seen = new Set<string>();

  marked.walkTokens(tokens, (token) => {
    // marked has no footnote support: `[^id]` plus a `[^id]: x.md` definition lexes as a reference link.
    if (token.type !== "link" || token.raw.startsWith("[^")) {
      return;
    }

    const path = resolveBundlePath(token.href, `${conceptId}.md`);
    const targetId = path === null ? null : conceptIdOfPath(path);
    if (targetId !== null && !seen.has(targetId)) {
      seen.add(targetId);
      found.push(targetId);
    }
  });

  return found;
}

export function extractFootnoteLabels(body: string): string[] {
  const tokens = lex(body);
  if (!tokens) {
    return [];
  }
  const labels = new Set<string>();

  marked.walkTokens(tokens, (token) => {
    if (token.type === "code" || token.type === "codespan") {
      return;
    }
    if ("raw" in token && typeof token.raw === "string") {
      const re = new RegExp(FOOTNOTE_RE.source, "g");
      for (const match of token.raw.matchAll(re)) {
        if (match[1]) {
          labels.add(match[1]);
        }
      }
    }
  });

  return Array.from(labels);
}

/** Number of fenced code blocks in the first section titled "Computation", at any heading level. */
export function computationBlocks(body: string): number {
  const tokens = lex(body);
  if (!tokens) {
    return 0;
  }
  let sectionDepth: number | null = null;
  let count = 0;

  for (const token of tokens) {
    if (token.type === "heading") {
      if (sectionDepth === null) {
        if (token.text.trim().toLowerCase() === "computation") {
          sectionDepth = token.depth;
        }
      } else if (token.depth <= sectionDepth) {
        break;
      }
    } else if (sectionDepth !== null && token.type === "code" && token.codeBlockStyle !== "indented") {
      count++;
    }
  }

  return count;
}

export function hasLegacyCitations(body: string): boolean {
  const tokens = lex(body);
  if (!tokens) {
    return false;
  }
  for (const token of tokens) {
    if (token.type === "heading" && token.depth === 1 && token.text.trim().toLowerCase() === "citations") {
      return true;
    }
  }
  return false;
}

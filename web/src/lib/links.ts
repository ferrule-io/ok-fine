const SAFE_EXTERNAL_SCHEMES: Record<string, true> = {
  "http:": true,
  "https:": true,
  "mailto:": true,
  "tel:": true,
};

function decodeHtmlEntities(str: string): string {
  return str
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex) => {
      const code = Number.parseInt(hex, 16);
      return code > 0 && code < 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .replace(/&#([0-9]+);?/g, (_, dec) => {
      const code = Number.parseInt(dec, 10);
      return code > 0 && code < 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .replace(/&colon;?/gi, ":")
    .replace(/&tab;?/gi, "")
    .replace(/&newline;?/gi, "");
}

function stripControlAndWhitespace(str: string): string {
  let result = "";
  for (const ch of str) {
    const code = ch.charCodeAt(0);
    if (code > 0x20 && !(code >= 0x7f && code <= 0x9f) && !/\s/.test(ch)) {
      result += ch;
    }
  }
  return result;
}

function extractScheme(href: string): string | null {
  const candidate = stripControlAndWhitespace(decodeHtmlEntities(href.trim()));
  const match = /^[a-z][a-z0-9+.-]*:/i.exec(candidate);
  return match ? match[0].toLowerCase() : null;
}

export type ResolvedHref =
  | { kind: "concept"; id: string; hash: string; project?: string }
  | { kind: "file"; path: string; hash: string }
  | { kind: "anchor"; hash: string }
  | { kind: "external"; href: string }
  | { kind: "invalid" };

function posixNormalize(path: string): string {
  if (path.length === 0) return ".";
  const isAbsolute = path.charCodeAt(0) === 47;
  const trailingSlash = path.charCodeAt(path.length - 1) === 47;
  const segments = path.split("/");
  const res: string[] = [];

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (res.length > 0 && res[res.length - 1] !== "..") {
        res.pop();
      } else if (!isAbsolute) {
        res.push("..");
      }
    } else {
      res.push(seg);
    }
  }

  let result = res.join("/");
  if (isAbsolute) {
    result = `/${result}`;
  }
  if (result.length === 0) {
    return isAbsolute ? "/" : ".";
  }
  if (trailingSlash && !result.endsWith("/")) {
    result += "/";
  }
  return result;
}

function posixDirname(path: string): string {
  if (path.length === 0) return ".";
  const hasRoot = path.charCodeAt(0) === 47;
  let end = -1;
  let matchedSlash = true;
  for (let i = path.length - 1; i >= 1; --i) {
    if (path.charCodeAt(i) === 47) {
      if (!matchedSlash) {
        end = i;
        break;
      }
    } else {
      matchedSlash = false;
    }
  }
  if (end === -1) return hasRoot ? "/" : ".";
  return path.slice(0, end);
}

function posixBasename(path: string): string {
  if (path.length === 0) return "";
  let start = 0;
  let end = -1;
  let matchedSlash = true;
  for (let i = path.length - 1; i >= 0; --i) {
    if (path.charCodeAt(i) === 47) {
      if (!matchedSlash) {
        start = i + 1;
        break;
      }
    } else if (end === -1) {
      matchedSlash = false;
      end = i + 1;
    }
  }
  if (end === -1) return "";
  return path.slice(start, end);
}

export function parseCrossProjectTarget(href: string): { project: string; id: string } | null {
  if (!href || href.includes("\\")) {
    return null;
  }
  let decoded = decodeHtmlEntities(href.trim());
  try {
    decoded = decodeURI(decoded);
  } catch {
    // ignore URI decode failures
  }
  if (decoded.includes("\\")) {
    return null;
  }
  if (!decoded.toLowerCase().startsWith("okf://")) {
    return null;
  }

  let withoutHash = decoded;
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
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(project)) {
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
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(seg)) {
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

export function resolveHref(href: string, conceptId: string): ResolvedHref {
  if (!href) {
    return { kind: "invalid" };
  }

  const scheme = extractScheme(href);
  if (scheme !== null) {
    if (scheme === "okf:") {
      if (href.includes("\\")) {
        return { kind: "invalid" };
      }
      const target = parseCrossProjectTarget(href);
      if (!target) {
        return { kind: "invalid" };
      }
      const hashIdx = href.indexOf("#");
      const hash = hashIdx !== -1 ? href.slice(hashIdx) : "";
      return { kind: "concept", project: target.project, id: target.id, hash };
    }
    if (SAFE_EXTERNAL_SCHEMES[scheme]) {
      return { kind: "external", href: href.trim() };
    }
    return { kind: "invalid" };
  }

  const trimmed = href.trim();
  if (trimmed.startsWith("//")) {
    if (href.includes("\\") || !/^\/\/[^/?#\s\\]+(?:\/[^\s\\]*)?(?:#[^\s\\]*)?$/.test(trimmed)) {
      return { kind: "invalid" };
    }
    let decodedProto = trimmed;
    try {
      decodedProto = decodeURI(trimmed);
    } catch {
      return { kind: "invalid" };
    }
    if (decodedProto.includes("\\")) {
      return { kind: "invalid" };
    }
    return { kind: "external", href: trimmed };
  }

  if (href.startsWith("#")) {
    return { kind: "anchor", hash: href };
  }

  if (href.includes("\\")) {
    return { kind: "invalid" };
  }
  let decoded = href;
  try {
    decoded = decodeURI(href);
  } catch {
    // Keep raw href on malformed URI sequences
  }

  if (decoded.includes("\\") || decoded.startsWith("//") || decoded.startsWith("/\\")) {
    return { kind: "invalid" };
  }

  const hashIdx = decoded.indexOf("#");
  const hash = hashIdx !== -1 ? decoded.slice(hashIdx) : "";

  // Same rule as resolveBundlePath: cut fragment and query first, then decode each segment, so that an encoded
  // `#` or `?` stays part of the name.
  const rawPath = (trimmed.split("#", 1)[0] ?? "").split("?", 1)[0] ?? "";
  const path = rawPath
    .split("/")
    .map((segment) => {
      try {
        const text = decodeURIComponent(segment);
        return /[/\\]/.test(text) ? segment : text;
      } catch {
        return segment;
      }
    })
    .join("/");

  let resolved: string;
  if (path.startsWith("/")) {
    resolved = posixNormalize(path.slice(1));
  } else {
    const dir = posixDirname(conceptId);
    const prefix = dir === "." ? "" : dir;
    resolved = posixNormalize(prefix ? `${prefix}/${path}` : path);
  }

  if (resolved.includes("\\") || resolved === ".." || resolved.startsWith("../") || path.endsWith("/")) {
    return { kind: "invalid" };
  }

  if (resolved.endsWith(".md")) {
    const base = posixBasename(resolved);
    if (base === "index.md" || base === "log.md") {
      return { kind: "invalid" };
    }
    return { kind: "concept", id: resolved.slice(0, -3), hash };
  }

  return { kind: "file", path: resolved, hash };
}

export function conceptUrl(project: string, id: string): string {
  const cleanId = id.startsWith("/") ? id.slice(1) : id;
  return `/p/${encodeURIComponent(project)}/c/${cleanId}`;
}

export function fileUrl(project: string, path: string): string {
  const cleanPath = path.startsWith("/") ? path.slice(1) : path;
  return `/p/${encodeURIComponent(project)}/f/${cleanPath}`;
}

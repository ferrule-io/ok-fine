import { isScalar, Scalar } from "yaml";
import { parseFrontmatter, splitFrontmatter } from "./frontmatter.js";
import { OKF_VERSION } from "./semantics.js";

export interface DirListing {
  isRoot: boolean;
  concepts: Array<{
    file: string;
    title: string;
    description: string | null;
    type: string;
  }>;
  files: string[];
  dirs: Array<{
    name: string;
    conceptCount: number;
    fileCount: number;
  }>;
}

/** `okf_version` declared by a root index.md, or null. */
export function okfVersion(rootIndex: string | null): string | null {
  const split = rootIndex === null ? null : splitFrontmatter(rootIndex);
  const parsed = split && parseFrontmatter(split.yaml);
  if (!parsed || "error" in parsed) {
    return null;
  }
  const version = parsed.data.okf_version;
  return typeof version === "string" || typeof version === "number" ? String(version) : null;
}

/** Root frontmatter with `okf_version` set and everything else in the stored index.md kept. */
function rootFrontmatter(rootIndex: string | null): string {
  const split = rootIndex === null ? null : splitFrontmatter(rootIndex);
  if (!split || split.yaml.trim() === "") {
    return `okf_version: "${OKF_VERSION}"\n`;
  }
  const parsed = parseFrontmatter(split.yaml);
  if ("error" in parsed) {
    return `${split.yaml}\n`; // never discard metadata we cannot read; lint reports it
  }
  const { doc } = parsed;
  const current = doc.get("okf_version", true);
  const node = isScalar(current) ? current : new Scalar(OKF_VERSION);
  node.value = OKF_VERSION;
  node.type = Scalar.QUOTE_DOUBLE;
  doc.set("okf_version", node);
  return doc.toString({ lineWidth: 0 });
}

/** `rootIndex` is the stored root index.md, whose metadata survives regeneration. */
export function renderIndex(listing: DirListing, rootIndex: string | null = null): string {
  const sections: string[] = [];

  // Group concepts by type
  const byType = new Map<
    string,
    Array<{
      file: string;
      title: string;
      description: string | null;
    }>
  >();

  for (const c of listing.concepts) {
    let list = byType.get(c.type);
    if (!list) {
      list = [];
      byType.set(c.type, list);
    }
    list.push({ file: c.file, title: c.title, description: c.description });
  }

  const sortedTypes = Array.from(byType).sort(([a], [b]) => a.localeCompare(b, "en"));

  for (const [type, items] of sortedTypes) {
    items.sort((a, b) => {
      const titleCmp = a.title.toLowerCase().localeCompare(b.title.toLowerCase(), "en");
      if (titleCmp !== 0) {
        return titleCmp;
      }
      return a.file.localeCompare(b.file, "en");
    });

    const lines: string[] = [`# ${type}`];
    for (const item of items) {
      const uri = encodeURI(item.file);
      if (item.description != null) {
        const collapsedDesc = item.description.replace(/\s+/g, " ").trim();
        lines.push(`* [${item.title}](${uri}) - ${collapsedDesc}`);
      } else {
        lines.push(`* [${item.title}](${uri})`);
      }
    }
    sections.push(lines.join("\n"));
  }

  // Files that are not concepts
  if (listing.files.length > 0) {
    const sortedFiles = listing.files.slice().sort((a, b) => a.localeCompare(b, "en"));
    const lines: string[] = ["# Files"];
    for (const f of sortedFiles) {
      lines.push(`* [${f}](${encodeURI(f)})`);
    }
    sections.push(lines.join("\n"));
  }

  // Directories
  if (listing.dirs.length > 0) {
    const sortedDirs = listing.dirs.slice().sort((a, b) => a.name.localeCompare(b.name, "en"));
    const lines: string[] = ["# Directories"];
    for (const d of sortedDirs) {
      const uri = `${encodeURI(d.name)}/`;
      let countText: string;
      if (d.conceptCount > 0) {
        countText = d.conceptCount === 1 ? "1 concept" : `${d.conceptCount} concepts`;
      } else {
        countText = d.fileCount === 1 ? "1 file" : `${d.fileCount} files`;
      }
      lines.push(`* [${d.name}](${uri}) - ${countText}`);
    }
    sections.push(lines.join("\n"));
  }

  let body: string;
  if (sections.length === 0) {
    body = "# Concepts\n";
  } else {
    body = `${sections.join("\n\n")}\n`;
  }

  if (listing.isRoot) {
    return `---\n${rootFrontmatter(rootIndex)}---\n\n${body}`;
  }
  return body;
}

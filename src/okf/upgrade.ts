import { type Document, isScalar } from "yaml";
import { resolveBundlePath, SCHEME_RE } from "./paths.js";
import { pathFields } from "./semantics.js";

/**
 * OKF 0.2 resolved bare frontmatter paths from the bundle root; 0.3 resolves them from the file's directory.
 * Prefixes `/` where only the root reading names an existing file. Edits `doc` in place; returns whether it changed.
 */
export function upgradePathFields(
  doc: Document,
  data: Record<string, unknown>,
  file: string,
  hasFile: (bundlePath: string) => boolean,
): boolean {
  let changed = false;
  for (const { keys, value: raw } of pathFields(data)) {
    const value = raw.trim();
    if (SCHEME_RE.test(value) || /^\.{0,2}\//.test(value)) {
      continue;
    }
    const fromFile = resolveBundlePath(value, file);
    const fromRoot = resolveBundlePath(`/${value}`, file);
    if (fromRoot === null || !hasFile(fromRoot) || (fromFile !== null && hasFile(fromFile))) {
      continue;
    }
    const node = doc.getIn(keys, true);
    if (isScalar(node)) {
      node.value = `/${value}`;
      changed = true;
    }
  }
  return changed;
}

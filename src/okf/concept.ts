import { parseFrontmatter, splitFrontmatter } from "./frontmatter.js";
import { type CrossProjectLink, extractCrossProjectLinks, extractLinks, parseCrossProjectTarget } from "./markdown.js";
import { blobRevision, conceptIdOfPath, resolveBundlePath } from "./paths.js";
import {
  displayTitle,
  effectiveStatus,
  generatedAt,
  generatedBy,
  lastVerifiedAt,
  pathFields,
  staleAfter,
  type TrustTier,
  toList,
  trustTier,
} from "./semantics.js";

export interface ConceptRecord {
  project: string;
  id: string;
  file: string;
  revision: string;
  frontmatter: Record<string, unknown>;
  body: string;
  title: string;
  description: string | null;
  type: string;
  tags: string[];
  /** As written; not limited to the known vocabulary. */
  status: string;
  trustTier: TrustTier;
  staleAfter: string | null;
  generatedAt: string | null;
  generatedBy: string | null;
  lastVerifiedAt: string | null;
  /** Concepts linked from the body. */
  outbound: string[];
  /** Concepts addressed only by frontmatter path fields; a target may not exist (the value may be an identifier). */
  pathOutbound: string[];
  crossProjectOutbound: CrossProjectLink[];
  /** The replacement of a deprecated concept. */
  supersededBy: CrossProjectLink | null;
}

/** Parses a concept; null when the file is not one (no parseable frontmatter with a non-blank `type`). */
export function parseConcept(project: string, id: string, file: string, buf: Buffer): ConceptRecord | null {
  const split = splitFrontmatter(buf.toString("utf8"));
  if (!split) {
    return null;
  }
  const parsed = parseFrontmatter(split.yaml);
  if ("error" in parsed) {
    return null;
  }
  const { data } = parsed;
  if (typeof data.type !== "string" || data.type.trim().length === 0) {
    return null;
  }

  const status = effectiveStatus(data);
  const outbound = extractLinks(split.body, id);
  const crossProjectOutbound = extractCrossProjectLinks(split.body);
  const pathOutbound: string[] = [];
  let supersededBy: CrossProjectLink | null = null;

  for (const { keys, value } of pathFields(data)) {
    let target = parseCrossProjectTarget(value);
    if (target) {
      const { project: targetProject, id: targetId } = target;
      if (!crossProjectOutbound.some((t) => t.project === targetProject && t.id === targetId)) {
        crossProjectOutbound.push(target);
      }
    } else {
      const path = resolveBundlePath(value, file);
      const targetId = path === null ? null : conceptIdOfPath(path);
      if (targetId === null) {
        continue;
      }
      target = { project, id: targetId };
      if (!outbound.includes(targetId) && !pathOutbound.includes(targetId)) {
        pathOutbound.push(targetId);
      }
    }
    if (keys[0] === "superseded_by" && status === "deprecated") {
      supersededBy = target;
    }
  }

  return {
    project,
    id,
    file,
    revision: blobRevision(buf),
    frontmatter: data,
    body: split.body,
    title: displayTitle(data, id),
    description: typeof data.description === "string" && data.description.length > 0 ? data.description : null,
    type: data.type,
    tags: toList(data.tags).filter((t): t is string => typeof t === "string" && t.length > 0),
    status,
    trustTier: trustTier(data),
    staleAfter: staleAfter(data),
    generatedAt: generatedAt(data),
    generatedBy: generatedBy(data),
    lastVerifiedAt: lastVerifiedAt(data),
    outbound,
    pathOutbound,
    crossProjectOutbound,
    supersededBy,
  };
}

import { parseFrontmatter, splitFrontmatter } from "./frontmatter.js";
import { logBodyWithoutFrontmatter } from "./log-file.js";
import {
  computationBlocks,
  extractCrossProjectLinks,
  extractFootnoteLabels,
  extractLinks,
  hasLegacyCitations,
  isMarkdownTooComplex,
  parseCrossProjectTarget,
} from "./markdown.js";
import { conceptIdOfPath, resolveBundlePath, SCHEME_RE } from "./paths.js";
import {
  effectiveStatus,
  isCurrentStatus,
  isEmptyValue,
  isMapping,
  isProposal,
  isStale,
  normalizeVerified,
  parseActor,
  parseTimestamp,
  TRUST_TIERS,
  tierOf,
  toList,
  trustTier,
} from "./semantics.js";

const COMMIT_RE = /^[0-9a-f]{7,64}$/i;
const SHELL_META_OR_WHITESPACE = /[\s`$;|&<>()\\"'`]/;
const KNOWN_OKF_VERSIONS: unknown[] = ["0.1", "0.2", "0.3"];

export interface LintIssue {
  severity: "error" | "warning" | "info";
  code: string;
  path: string;
  message: string;
}

export function lintConceptFile(
  path: string,
  text: string,
  ctx: {
    now: Date;
    /** True only for files that parse as concepts; a README without a `type` is a file, not a concept. */
    conceptExists(id: string): boolean;
    fileExists(bundlePath: string): boolean;
    crossProjectConceptExists?(project: string, id: string): boolean;
  },
): LintIssue[] {
  const issues: LintIssue[] = [];
  const report = (severity: LintIssue["severity"], code: string, message: string): void => {
    issues.push({ severity, code, path, message });
  };
  const checkTimestamp = (key: string, value: unknown): void => {
    if (!isEmptyValue(value) && parseTimestamp(value) === null) {
      report(
        "warning",
        "invalid_timestamp",
        `${key} must be an RFC 3339 date-time with offset, or a date (YYYY-MM-DD)`,
      );
    }
  };
  const checkUsageWindow = (key: string, value: unknown): void => {
    if (isMapping(value)) {
      checkTimestamp(`${key}.from`, value.from);
      checkTimestamp(`${key}.to`, value.to);
    }
  };

  const split = splitFrontmatter(text);
  if (!split) {
    report(
      "warning",
      "missing_frontmatter",
      "file is missing YAML frontmatter delimited by --- lines; not a concept; consumers skip it",
    );
    return issues;
  }

  const parsed = parseFrontmatter(split.yaml);
  if ("error" in parsed) {
    report("error", parsed.error, parsed.message);
    return issues;
  }

  const { data } = parsed;
  const body = split.body;

  if (typeof data.type !== "string" || data.type.trim().length === 0) {
    report("warning", "missing_type", "frontmatter has no non-empty string type; not a concept; consumers skip it");
    return issues;
  }

  if (isMarkdownTooComplex(body)) {
    report(
      "error",
      "markdown_too_complex",
      "markdown body is too complex to parse; links and footnotes are not checked",
    );
  }

  // Recommended fields
  if (!isEmptyValue(data.title) && typeof data.title !== "string") {
    report("warning", "invalid_title", "title must be a string");
  }
  if (!isEmptyValue(data.description) && typeof data.description !== "string") {
    report("warning", "invalid_description", "description must be a string");
  }
  if (toList(data.tags).some((t) => typeof t !== "string")) {
    report("warning", "invalid_tags", "tags must be a string or a list of strings");
  }
  const status = effectiveStatus(data);
  if (!isCurrentStatus(status) && status !== "deprecated") {
    report("warning", "invalid_status", `unknown status "${status}"; treated as not stable`);
  }

  // Provenance and trust
  if (isMapping(data.generated)) {
    const { by, at } = data.generated;
    if (typeof by !== "string" || by.trim().length === 0) {
      report("warning", "generated_missing_by", "generated must contain a non-empty string by");
    } else if (!parseActor(by)) {
      report("warning", "invalid_actor", `generated.by "${by}" is not a valid actor`);
    }
    checkTimestamp("generated.at", at);
  }
  checkTimestamp("stale_after", data.stale_after);
  checkUsageWindow("usage_window", data.usage_window);

  for (const entry of toList(data.verified)) {
    if (!isMapping(entry) || typeof entry.by !== "string" || entry.by.length === 0 || isEmptyValue(entry.at)) {
      report("warning", "invalid_verified", "verified entry must be a mapping with non-empty by and at");
      continue;
    }
    if (!parseActor(entry.by)) {
      report("warning", "invalid_actor", `verified.by "${entry.by}" is not a valid actor`);
    }
    checkTimestamp("verified[].at", entry.at);
  }
  if (!isProposal(data)) {
    const recorded = tierOf(normalizeVerified(data.verified));
    if (TRUST_TIERS.indexOf(trustTier(data)) < TRUST_TIERS.indexOf(recorded)) {
      report(
        "info",
        "verification_outdated",
        "trust tier lowered: verifications predate the last content change; re-check and re-verify",
      );
    }
  }

  // Sources
  const sourceIds = new Set<string>();
  let declaresSourceIds = false;
  for (const src of toList(data.sources)) {
    const source = isMapping(src) ? src : {};
    const { id, resource, author } = source;
    const hasResource = typeof resource === "string" && resource.trim().length > 0;
    if (!hasResource) {
      report("warning", "source_missing_resource", "source must contain a non-empty string resource");
    } else if (SHELL_META_OR_WHITESPACE.test(resource)) {
      report("warning", "invalid_resource", "sources[].resource must not contain shell metacharacters or whitespace");
    }

    if (!isEmptyValue(source.commit) && (typeof source.commit !== "string" || !COMMIT_RE.test(source.commit))) {
      report("warning", "invalid_commit", "sources[].commit must be a 7-64 character hex string");
    }

    if (typeof id === "string" && id.trim().length > 0) {
      declaresSourceIds = true;
      if (sourceIds.has(id)) {
        report("warning", "duplicate_source_id", `duplicate source id "${id}"`);
      } else if (hasResource) {
        sourceIds.add(id);
      }
    }

    if (!isEmptyValue(author) && (typeof author !== "string" || !parseActor(author))) {
      const shown = typeof author === "string" ? author : JSON.stringify(author);
      report("info", "invalid_actor", `sources[].author "${shown}" is not a valid actor, e.g. team:finance`);
    }

    checkTimestamp("sources[].last_modified", source.last_modified);
    checkUsageWindow("sources[].usage_window", source.usage_window);
  }

  if (declaresSourceIds) {
    for (const label of extractFootnoteLabels(body)) {
      if (!sourceIds.has(label)) {
        report("warning", "unknown_footnote_source", `footnote [^${label}] does not match any source id`);
      }
    }
  }

  // Computations
  for (const p of toList(data.parameters)) {
    const valid =
      isMapping(p) &&
      typeof p.name === "string" &&
      p.name.trim().length > 0 &&
      typeof p.type === "string" &&
      p.type.trim().length > 0;
    if (!valid) {
      report("warning", "invalid_parameters", "parameter entry must have a non-empty string name and type");
    }
  }

  if (data.type === "Attested Computation") {
    if (typeof data.runtime !== "string" || data.runtime.trim().length === 0) {
      report("warning", "computation_missing_runtime", 'Attested Computation requires a non-empty "runtime" field');
    }

    const blocks = computationBlocks(body);
    const computation =
      typeof data.computation === "string" && data.computation.trim().length > 0 ? data.computation.trim() : null;

    if (computation === null) {
      if (blocks !== 1) {
        report(
          "warning",
          "computation_ambiguous",
          "Attested Computation without computation path must have exactly one fenced code block under a Computation heading",
        );
      }
    } else {
      if (blocks >= 1) {
        report(
          "warning",
          "computation_ambiguous",
          "Attested Computation with computation path must not have code blocks under a Computation heading",
        );
      }
      const isUrl = SCHEME_RE.test(computation) || computation.startsWith("//");
      const file = resolveBundlePath(computation, path);
      if (!isUrl && (file === null || !ctx.fileExists(file))) {
        report("warning", "computation_file_missing", `computation file "${computation}" not found in bundle`);
      }
    }
  }

  // Succession
  if (!isEmptyValue(data.superseded_by)) {
    const value = data.superseded_by;
    if (status !== "deprecated") {
      report("info", "superseded_by_ignored", "superseded_by only applies to concepts with status: deprecated");
    }
    if (typeof value !== "string") {
      report("warning", "invalid_superseded_by", "superseded_by must be a string path or URI");
    } else {
      let broken = false;
      if (value.trim().toLowerCase().startsWith("okf:")) {
        const target = parseCrossProjectTarget(value);
        broken = !target || ctx.crossProjectConceptExists?.(target.project, target.id) === false;
      } else if (!SCHEME_RE.test(value.trim()) && !value.trim().startsWith("//")) {
        const file = resolveBundlePath(value, path);
        const target = file === null ? null : conceptIdOfPath(file);
        broken = target === null || !ctx.conceptExists(target);
      }
      if (broken) {
        report("warning", "broken_superseded_by", `superseded_by "${value}" does not name an existing concept`);
      }
    }
  }

  // Links
  const conceptId = path.endsWith(".md") ? path.slice(0, -3) : path;
  for (const target of extractLinks(body, conceptId)) {
    if (!ctx.fileExists(`${target}.md`)) {
      report("info", "broken_link", `link to concept "${target}" does not exist`);
    }
  }
  if (ctx.crossProjectConceptExists) {
    for (const target of extractCrossProjectLinks(body)) {
      if (!ctx.crossProjectConceptExists(target.project, target.id)) {
        report(
          "warning",
          "broken_cross_link",
          `cross-project link to "okf://${target.project}/${target.id}" does not exist`,
        );
      }
    }
  }

  // Staleness and legacy forms
  if (isStale(data, ctx.now)) {
    report("info", "stale", "concept is past its stale_after date, or the date is malformed");
  }
  if ("timestamp" in data && !("generated" in data)) {
    report("info", "legacy_timestamp", 'concept uses legacy "timestamp" instead of "generated"');
  }
  if (hasLegacyCitations(body)) {
    report("info", "legacy_citations", 'concept contains legacy "# Citations" section');
  }

  return issues;
}

export function lintIndexFile(path: string, text: string, isRoot: boolean): LintIssue[] {
  const issues: LintIssue[] = [];
  const split = splitFrontmatter(text);

  let body = text;
  if (split) {
    body = split.body;
    if (!isRoot) {
      issues.push({
        severity: "error",
        code: "index_frontmatter",
        path,
        message: "non-root index.md must not contain frontmatter",
      });
    } else {
      const parsed = parseFrontmatter(split.yaml);
      if ("error" in parsed) {
        issues.push({
          severity: "error",
          code: parsed.error,
          path,
          message: parsed.message,
        });
      } else {
        const { data } = parsed;
        if (!isEmptyValue(data.okf_version) && !KNOWN_OKF_VERSIONS.includes(data.okf_version)) {
          issues.push({
            severity: "warning",
            code: "okf_version_unknown",
            path,
            message: `unknown okf_version "${String(data.okf_version)}"`,
          });
        }
        for (const key of ["title", "description", "license"]) {
          if (!isEmptyValue(data[key]) && typeof data[key] !== "string") {
            issues.push({
              severity: "warning",
              code: "invalid_index_metadata",
              path,
              message: `root index.md ${key} must be a string`,
            });
          }
        }
      }
    }
  }

  // Must have at least one line starting with '# '
  if (!/(?:^|\n)#[ \t]+[^\r\n]+/.test(body)) {
    issues.push({
      severity: "error",
      code: "index_no_sections",
      path,
      message: "index.md must contain at least one section heading",
    });
  }

  return issues;
}

export function lintLogFile(path: string, text: string): LintIssue[] {
  const issues: LintIssue[] = [];
  const body = logBodyWithoutFrontmatter(text);
  if (body !== null) {
    issues.push({
      severity: "error",
      code: "log_frontmatter",
      path,
      message: "log.md must not contain frontmatter",
    });
  }

  const headingRe = /(?:^|\n)##[ \t]+([^\r\n]+)/g;
  for (const match of (body ?? text).matchAll(headingRe)) {
    const headingText = match[1]?.trim();
    if (!headingText || !/^\d{4}-\d{2}-\d{2}$/.test(headingText)) {
      issues.push({
        severity: "error",
        code: "log_bad_date_heading",
        path,
        message: `invalid date heading "${headingText ?? ""}", expected YYYY-MM-DD`,
      });
    }
  }

  return issues;
}

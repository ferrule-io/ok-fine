import { isDeepStrictEqual } from "node:util";

/** The OKF version ok-fine writes into every root index.md. */
export const OKF_VERSION = "0.3";

/** Trust tiers, lowest to highest trust. */
export const TRUST_TIERS = ["proposed", "unverified", "machine-confirmed", "human-reviewed"] as const;
export type TrustTier = (typeof TRUST_TIERS)[number];
/** The status vocabulary; concepts may carry other values, which are never treated as stable. */
export type Status = "draft" | "stable" | "deprecated";

export type Frontmatter = Record<string, unknown>;

export interface VerificationEvent {
  by: string;
  at: string;
}

const TIMESTAMP_RE = /^(\d{4})-(\d{2})-(\d{2})([Tt]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:\d{2}))?$/;

/** Epoch ms of an RFC 3339 date-time with offset, or of a date (UTC midnight); null when malformed. */
export function parseTimestamp(value: unknown): number | null {
  if (value instanceof Date) {
    const time = value.getTime();
    return Number.isNaN(time) ? null : time;
  }
  if (typeof value !== "string") {
    return null;
  }
  const match = TIMESTAMP_RE.exec(value);
  if (!match) {
    return null;
  }
  // Date.parse rolls Feb 30 over to March; a round-trip through Date.UTC rejects it.
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    return null;
  }
  const time = Date.parse(value.toUpperCase());
  return Number.isNaN(time) ? null : time;
}

export function isMapping(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Date);
}

/** Null, empty string, and empty list all mean "absent". */
export function isEmptyValue(value: unknown): boolean {
  return value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0);
}

/** A scalar or single mapping counts as a one-item list. */
export function toList(value: unknown): unknown[] {
  if (value === undefined || value === null || value === "") {
    return [];
  }
  return Array.isArray(value) ? value : [value];
}

function timestampText(value: unknown): string | null {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** Verification events carrying both `by` and `at`; anything else is not an event. */
export function normalizeVerified(v: unknown): VerificationEvent[] {
  const result: VerificationEvent[] = [];
  for (const item of toList(v)) {
    if (!isMapping(item) || typeof item.by !== "string" || item.by.length === 0) {
      continue;
    }
    const at = timestampText(item.at);
    if (at !== null) {
      result.push({ by: item.by, at });
    }
  }
  return result;
}

/** When the content last changed, per `generated.at`. */
export function contentTimestamp(fm: Frontmatter | null | undefined): number | "none" | "invalid" {
  const generated = fm?.generated;
  if (!isMapping(generated) || isEmptyValue(generated.at)) {
    return "none";
  }
  return parseTimestamp(generated.at) ?? "invalid";
}

/** Whether a verification made at `at` covers content stamped `content`. */
export function isCurrentVerification(content: number | "none" | "invalid", at: string): boolean {
  if (typeof content !== "number") {
    return content === "none";
  }
  const time = parseTimestamp(at);
  return time !== null && time >= content;
}

/** A concept recording unmerged work: its `proposal` key is set to anything but null/false. */
export function isProposal(fm: Frontmatter | null | undefined): boolean {
  const p = fm?.proposal;
  return p !== undefined && p !== null && p !== false;
}

export function tierOf(events: readonly VerificationEvent[]): Exclude<TrustTier, "proposed"> {
  if (events.length === 0) {
    return "unverified";
  }
  return events.some((e) => /^human:./.test(e.by)) ? "human-reviewed" : "machine-confirmed";
}

export function trustTier(fm: Frontmatter | null | undefined): TrustTier {
  if (isProposal(fm)) {
    return "proposed";
  }
  const content = contentTimestamp(fm);
  return tierOf(normalizeVerified(fm?.verified).filter((e) => isCurrentVerification(content, e.at)));
}

/** The status as written; absent means "stable", and unknown values are never mapped to it. */
export function effectiveStatus(fm: Frontmatter | null | undefined): string {
  const s = fm?.status;
  if (isEmptyValue(s)) {
    return "stable";
  }
  return typeof s === "string" ? s : JSON.stringify(s);
}

export function isCurrentStatus(status: string): boolean {
  return status === "draft" || status === "stable";
}

/** The raw `stale_after` text, also when malformed. */
export function staleAfter(fm: Frontmatter | null | undefined): string | null {
  const raw = fm?.stale_after;
  if (isEmptyValue(raw)) {
    return null;
  }
  return timestampText(raw) ?? JSON.stringify(raw);
}

/** A malformed `stale_after` is never fresh. */
export function isStale(fm: Frontmatter | null | undefined, now: Date): boolean {
  const raw = fm?.stale_after;
  if (isEmptyValue(raw)) {
    return false;
  }
  const time = parseTimestamp(raw);
  return time === null || now.getTime() >= time;
}

export function generatedAt(fm: Frontmatter | null | undefined): string | null {
  const generated = fm?.generated;
  return (isMapping(generated) ? timestampText(generated.at) : null) ?? timestampText(fm?.timestamp);
}

export function generatedBy(fm: Frontmatter | null | undefined): string | null {
  const generated = fm?.generated;
  return isMapping(generated) && typeof generated.by === "string" ? generated.by : null;
}

/** The latest of `values` by time; malformed ones are ignored. */
export function latestTimestamp(values: Iterable<string | null>): string | null {
  let latest: string | null = null;
  let latestTime = Number.NEGATIVE_INFINITY;
  for (const value of values) {
    const time = parseTimestamp(value);
    if (time !== null && time > latestTime) {
      latest = value;
      latestTime = time;
    }
  }
  return latest;
}

export function lastVerifiedAt(fm: Frontmatter | null | undefined): string | null {
  return latestTimestamp(normalizeVerified(fm?.verified).map((e) => e.at));
}

const HUMAN_ACTOR_RE = /^human:([A-Za-z0-9._@+-]+)$/;
const PROCESS_ACTOR_RE = /^process:([A-Za-z0-9._@+-]+)$/;
const AGENT_ACTOR_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._:+-]+$/;
const SCHEME_ACTOR_RE = /^[A-Za-z][A-Za-z0-9+.-]*:.+$/;

/** `scheme` covers every other `<scheme>:<id>` actor (e.g. `team:finance`): readable, not a write actor. */
export function parseActor(s: string): { kind: "human" | "process" | "agent" | "scheme"; id: string } | null {
  const humanMatch = HUMAN_ACTOR_RE.exec(s);
  if (humanMatch?.[1]) {
    return { kind: "human", id: humanMatch[1] };
  }
  const processMatch = PROCESS_ACTOR_RE.exec(s);
  if (processMatch?.[1]) {
    return { kind: "process", id: processMatch[1] };
  }
  if (AGENT_ACTOR_RE.test(s)) {
    return { kind: "agent", id: s };
  }
  if (SCHEME_ACTOR_RE.test(s)) {
    return { kind: "scheme", id: s };
  }
  return null;
}

export function displayTitle(fm: Frontmatter | null | undefined, conceptId: string): string {
  if (typeof fm?.title === "string" && fm.title.length > 0) {
    return fm.title;
  }
  const segments = conceptId.split("/");
  const last = segments[segments.length - 1];
  return last && last.length > 0 ? last : conceptId;
}

/** Freshness and lifecycle bookkeeping: changing only these keeps earlier verifications current. */
const BOOKKEEPING_KEYS: Record<string, true> = {
  generated: true,
  verified: true,
  stale_after: true,
  status: true,
  superseded_by: true,
  usage_window: true,
};
const SOURCE_BOOKKEEPING_KEYS: Record<string, true> = {
  commit: true,
  last_modified: true,
  usage_count: true,
  usage_window: true,
};

// Object.hasOwn: frontmatter keys are arbitrary, so `constructor` must not match the prototype.
function withoutKeys(map: Record<string, unknown>, dropped: Record<string, true>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(map).filter(([k, v]) => !Object.hasOwn(dropped, k) && !isEmptyValue(v)));
}

function substantiveFrontmatter(fm: Frontmatter): Record<string, unknown> {
  const out = withoutKeys(fm, BOOKKEEPING_KEYS);
  if ("sources" in out) {
    out.sources = toList(out.sources).map((s) => (isMapping(s) ? withoutKeys(s, SOURCE_BOOKKEEPING_KEYS) : s));
  }
  return out;
}

function normalizeBody(body: string): string {
  return body
    .replace(/\r\n/g, "\n")
    .replace(/(?<![ \t])[ \t]+$/gm, "") // the lookbehind keeps long space runs linear
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Whether a write changes what a verification vouched for, rather than only bookkeeping or whitespace. */
export function contentChanged(
  prev: { frontmatter: Frontmatter; body: string },
  next: { frontmatter: Frontmatter; body: string },
): boolean {
  return (
    normalizeBody(prev.body) !== normalizeBody(next.body) ||
    !isDeepStrictEqual(substantiveFrontmatter(prev.frontmatter), substantiveFrontmatter(next.frontmatter))
  );
}

export interface PathField {
  keys: Array<string | number>;
  value: string;
}

/** Frontmatter values that may be bundle paths. Sources with a `commit` are code identifiers, never paths. */
export function pathFields(fm: Frontmatter): PathField[] {
  const out: PathField[] = [];
  const add = (keys: Array<string | number>, value: unknown): void => {
    if (typeof value === "string" && value.trim().length > 0) {
      out.push({ keys, value });
    }
  };

  for (const key of ["resource", "computation", "superseded_by"]) {
    add([key], fm[key]);
  }
  for (const key of ["executor", "attester"]) {
    const map = fm[key];
    if (isMapping(map)) {
      add([key, "resource"], map.resource);
    }
  }
  const { sources } = fm;
  toList(sources).forEach((source, i) => {
    if (isMapping(source) && isEmptyValue(source.commit)) {
      add(Array.isArray(sources) ? ["sources", i, "resource"] : ["sources", "resource"], source.resource);
    }
  });
  return out;
}

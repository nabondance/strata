import { rootRuleProvider, type UpFront } from "./adapters.js";
import { type ContentUse, utf8Text } from "./content-pass.js";
import { type TrackedFile, versionKey } from "./inventory.js";
import { quoted, readFrontmatter } from "./skill-listing.js";

// A YAML list Strata recognizes without reading its items: a flow sequence on the key's line, or
// block sequence items on the lines below it, with blank and comment lines between.
const flowSequence = /^\[.*\S.*\](?:[ \t]+#.*)?$/;
const sequenceItem = /^[ \t]*-[ \t]+\S/;
const blankOrComment = /^[ \t]*(?:#.*)?$/;
const itemStart = /^([ \t]*)-(?:[ \t]+(.*))?$/;
// An unquoted list item YAML rejects: one that starts with a reserved character, with a `*` that is
// not a plain alias, or with a flow collection followed by more text, such as `{src,lib}/**`.
const invalidItem = /^(?:[@`%]|\*(?![\w-]+$)|\[[^[\]"']*\]\s*[^\s#]|\{(?:[^{}"']|"[^"]*"|'[^']*')*\}\s*[^\s#])/;
const quotedKey = /^(?:"[^"]*"|'[^']*')\s*:(?:\s|$)/;

/** The items of a block sequence under a key, each on one line; none when the value is not one. */
function blockItems({ first, rest }: { first: string; rest: string[] }): string[] {
  const lines = rest.filter((line) => !blankOrComment.test(line));
  const indent = itemStart.exec(lines[0] ?? "")?.[1];
  if (first || indent === undefined) return [];
  const items: string[] = [];
  for (const line of lines) {
    const item = itemStart.exec(line);
    if (item?.[1] === indent) items.push(item[2] ?? "");
    else items.push(`${items.pop()} ${line.trim()}`);
  }
  return items.map((item) => (/^["']/.test(item) ? item : item.replace(/[ \t]+#.*$/, "")).trim());
}

/** Whether a list item makes the whole frontmatter invalid YAML. */
function isInvalid(item: string): boolean {
  return /^["']/.test(item) ? quoted(item) === null && !quotedKey.test(item) : invalidItem.test(item);
}

/** The pattern a list item gives: `!src/**` without quotes is a YAML tag with no value. */
function itemPattern(item: string): string {
  if (/^["']/.test(item)) return quoted(item) ?? item;
  return /^!\S*$/.test(item) ? "" : item;
}

/** Whether every comma-separated pattern is empty or a `**` that Claude Code treats as no scope. */
function matchesEverything(patterns: string): boolean {
  return patterns.split(",").every((pattern) => /^(?:\*\*|(?:\*\*)?\/\*\*)?$/.test(pattern.trim()));
}

/**
 * Whether a root rule is part of what its tool keeps from the start of a session: `listed`, null
 * when it loads only for matching files or on request, or `unresolved` when Strata cannot tell.
 *
 * Claude Code loads a rule without `paths` at launch, and one whose YAML does not parse as if it
 * had none; a `paths` string or list scopes it to matching files, unless every pattern is `**`,
 * `/**`, or empty. Strata reads a subset of YAML: a list item it knows to be invalid, under any
 * key, lists the rule. Frontmatter outside the subset, a quoted value that does not close as one,
 * or a `paths` value that is empty or neither a string nor a list, is unresolved. Cursor applies a
 * rule with `alwaysApply: true` to every chat; without it, a rule applies when a file matches its
 * globs, when the agent requests it, or when it is mentioned.
 */
export function ruleUpFront(text: string, provider: "claude" | "cursor"): UpFront | null {
  const frontmatter = readFrontmatter(text);
  if (!frontmatter) return "unresolved";
  if (provider === "cursor") {
    if (!frontmatter.fields.has("alwaysApply")) return null;
    const value = frontmatter.fields.get("alwaysApply")?.trim();
    if (value === undefined) return "unresolved";
    if (/^(?:true|True|TRUE)$/.test(value)) return "listed";
    return /^(?:false|False|FALSE)$/.test(value) ? null : "unresolved";
  }
  const paths = frontmatter.sources.get("paths");
  if (!paths) return "listed";
  const sources = [...frontmatter.sources.values()];
  if (sources.some((source) => blockItems(source).some(isInvalid))) return "listed";
  const upFront = pathsUpFront(frontmatter.fields.get("paths"), paths);
  // Claude Code may drop frontmatter with a broken quoted value, and its `paths` with it.
  const broken = sources.some(
    ({ first, rest }) => /^["']/.test(first) && quoted([first, ...rest.map((line) => line.trim())].join(" ")) === null,
  );
  return upFront === null && broken ? "unresolved" : upFront;
}

/** What a rule's `paths` value alone says, as `ruleUpFront` does for the whole frontmatter. */
function pathsUpFront(value: string | null | undefined, source: { first: string; rest: string[] }): UpFront | null {
  if (value) return value.trim() ? (matchesEverything(value) ? "listed" : null) : "unresolved";
  const { first, rest } = source;
  const head = first.replace(/[ \t]+#.*$/, "");
  const single = value === null && !rest.some((line) => line.trim());
  // YAML rejects an unquoted `**` or `[**]`, but Claude Code then reads the whole value as one string,
  // comment included, so `** # all` is a pattern of its own.
  if (single && first && matchesEverything(first)) return "listed";
  if (single && flowSequence.test(head)) {
    if (/^\[\s*\]/.test(head)) return "unresolved";
    const items = head.slice(1, head.lastIndexOf("]")).split(",");
    if (items.some((item) => item.trim().startsWith("*"))) return null;
    return items.every((item) => matchesEverything(itemPattern(item.trim()))) ? "listed" : null;
  }
  if (value === null && !head && rest.some((line) => sequenceItem.test(line))) {
    if (!rest.every((line) => sequenceItem.test(line) || blankOrComment.test(line) || /^[ \t]{2,}\S/.test(line))) {
      return "unresolved";
    }
    const items = blockItems(source);
    return items.length && items.every((item) => matchesEverything(itemPattern(item))) ? "listed" : null;
  }
  return "unresolved";
}

/**
 * Decide, for every distinct version of a root rule, whether its tool lists it up front, keyed by
 * path and blob, as the shared content pass reads it. Rules that load only for matching files are
 * left out of the map. Rule content is read for this even when the measurement itself needs only
 * sizes; a rule that is not valid UTF-8 is unresolved.
 */
export class RuleLoading implements ContentUse {
  readonly upFront = new Map<string, UpFront>();

  wants(file: TrackedFile): boolean {
    return Boolean(rootRuleProvider(file.path, file.classification));
  }

  read(_blob: string, body: Buffer, files: TrackedFile[]): void {
    const text = utf8Text(body);
    for (const file of files) {
      let upFront: UpFront | null;
      try {
        upFront = text === null ? "unresolved" : ruleUpFront(text, rootRuleProvider(file.path, file.classification)!);
      } catch {
        upFront = "unresolved";
      }
      if (upFront) this.upFront.set(versionKey(file.path, file.blob), upFront);
    }
  }
}

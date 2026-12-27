import type { Provider } from "./adapters.js";
import { type ContentUse, utf8Text } from "./content-pass.js";
import { type TrackedFile, versionKey } from "./inventory.js";
import type { Measurer } from "./measurement.js";

/**
 * What an agent keeps in context for a skill before it is used: the frontmatter `name` and
 * `description`, not the manifest body. `listed` counts that stored text; `hidden` means the
 * frontmatter keeps the skill out of the listing, so it costs nothing until invoked; `unresolved`
 * means Strata could not read the listed text and does not guess it.
 */
export interface SkillListing {
  status: "listed" | "hidden" | "unresolved";
  /** Tokens of the listed text under the report's measurement: 0 when hidden, null when unresolved. */
  tokens: number | null;
  /**
   * For a skill Claude Code lists, how much of its listing budget the entry takes, in UTF-16 units
   * with the line break, as Claude Code writes it: `- name: description`, with `<` and `>` escaped.
   */
  characters?: number;
}

/** Claude Code cuts the combined `description` and `when_to_use` to this many UTF-16 units. */
export const claudeDescriptionLimit = 1536;
/** Claude Code cuts a first body line, listed for want of a `description`, to this many UTF-16 units. */
const claudeBodyLineLimit = 100;

interface Frontmatter {
  /** Top-level fields; a value that is not a scalar Strata reads maps to null. */
  fields: Map<string, string | null>;
  /** Each field's source: its line, the text after its key there, and the lines that continue it. */
  sources: Map<string, { line: string; first: string; rest: string[] }>;
  body: string;
}

const keyLine = /^([A-Za-z0-9_-]+)[ \t]*:(?:[ \t]+(.*)|[ \t]*)$/;
// Lines that continue the value of the key above them: indented, blank, or a compact sequence item.
const continuation = /^(?:[ \t]|-(?:[ \t]|$)|[ \t]*$)/;
const comment = /[ \t]+#.*$/;

/**
 * Split a manifest into its frontmatter and body, or return null when the frontmatter cannot be
 * read. Frontmatter counts only when the first line is `---`; a later `---` line closes it. Strata
 * reads a documented subset of YAML: top-level keys whose values are plain scalars (over one or
 * more lines), single-line quoted scalars, or literal and folded block scalars. Other values, such
 * as flow collections, are recorded as unreadable rather than guessed. An unclosed block, a line
 * that is not a key, or a duplicate key, which YAML rejects, makes the whole frontmatter unread.
 */
export function readFrontmatter(text: string): Frontmatter | null {
  const lines = text.replace(/^﻿/, "").split(/\r?\n/);
  if (lines[0]?.trimEnd() !== "---") return { fields: new Map(), sources: new Map(), body: lines.join("\n") };
  const end = lines.findIndex((line, index) => index > 0 && line.trimEnd() === "---");
  if (end < 0) return null;
  const block = lines.slice(1, end);
  const fields = new Map<string, string | null>();
  const sources: Frontmatter["sources"] = new Map();
  for (let index = 0; index < block.length; ) {
    const line = block[index]!;
    if (!line.trim() || /^#/.test(line)) {
      index += 1;
      continue;
    }
    const match = keyLine.exec(line);
    if (!match || fields.has(match[1]!)) return null;
    let next = index + 1;
    while (next < block.length && continuation.test(block[next]!)) next += 1;
    const source = { line, first: match[2]?.trimEnd() ?? "", rest: block.slice(index + 1, next) };
    fields.set(match[1]!, scalar(source.first, source.rest));
    sources.set(match[1]!, source);
    index = next;
  }
  return { fields, sources, body: lines.slice(end + 1).join("\n") };
}

/** A scalar from its first-line text and continuation lines, or null if it is not one Strata reads. */
function scalar(first: string, rest: string[]): string | null {
  const head = first.replace(comment, "");
  const block = /^([|>])[+-]?$/.exec(head);
  if (block) return blockScalar(block[1] === ">", rest);
  if (first.startsWith('"') || first.startsWith("'")) {
    return rest.some((line) => line.trim()) ? null : quoted(first);
  }
  if (/^[[{&*!%@`|>]/.test(head)) return null;
  // A comment line ends a plain scalar; any value text after it is not part of the scalar, which YAML rejects.
  const commentLine = rest.findIndex((line) => /^[ \t]*#/.test(line));
  if (commentLine >= 0 && rest.slice(commentLine).some((line) => line.trim() && !/^[ \t]*#/.test(line))) return null;
  const lines = commentLine >= 0 ? rest.slice(0, commentLine) : rest;
  const parts = [head.trim(), ...lines.map((line) => line.replace(comment, "").trim())];
  // Inside a plain scalar these start a comment, a mapping, or a sequence, which YAML treats otherwise.
  if (parts.some((part) => /^#|^-(?:\s|$)|:(?:\s|$)/.test(part))) return null;
  const value = fold(parts);
  return value === "~" || value === "null" ? "" : value;
}

/** Fold lines: a single line break becomes a space, and each blank line a newline. */
function fold(parts: string[]): string {
  let output = "";
  let blanks = 0;
  for (const part of parts) {
    if (!part) {
      if (output) blanks += 1;
      continue;
    }
    if (output) output += blanks ? "\n".repeat(blanks) : " ";
    output += part;
    blanks = 0;
  }
  return output;
}

/** A literal (`|`) or folded (`>`) block scalar; trailing line breaks are dropped. */
function blockScalar(folded: boolean, rest: string[]): string | null {
  const first = rest.find((line) => line.trim());
  if (first === undefined) return "";
  const indent = /^ */.exec(first)![0].length;
  if (!indent) return null;
  const lines: string[] = [];
  for (const line of rest) {
    if (!line.trim()) lines.push("");
    else if (/^ */.exec(line)![0].length < indent) return null;
    else lines.push(line.slice(indent));
  }
  while (lines.length && !lines.at(-1)) lines.pop();
  if (!folded) return lines.join("\n");
  // More-indented lines keep their line breaks; other lines fold as in a plain scalar.
  let output = "";
  let blanks = 0;
  let previousIndented = false;
  for (const line of lines) {
    if (!line) {
      blanks += 1;
      continue;
    }
    const indented = /^\s/.test(line);
    if (output || blanks) {
      output += indented || previousIndented ? "\n".repeat(blanks + 1) : blanks ? "\n".repeat(blanks) : " ";
    }
    output += line;
    blanks = 0;
    previousIndented = indented;
  }
  return output;
}

// Every one-character escape YAML defines in a double-quoted value; any other is a YAML error.
const escapes: Record<string, string> = {
  a: "\x07",
  b: "\b",
  t: "\t",
  "\t": "\t",
  n: "\n",
  v: "\v",
  f: "\f",
  r: "\r",
  e: "\x1b",
  N: "\x85",
  _: "\xa0",
  L: "\u2028",
  P: "\u2029",
  '"': '"',
  "\\": "\\",
  "/": "/",
  " ": " ",
  "0": "\0",
};

/** A single-line quoted scalar, followed by nothing but an optional comment. */
export function quoted(text: string): string | null {
  const quote = text[0]!;
  let output = "";
  for (let index = 1; index < text.length; index += 1) {
    const char = text[index]!;
    if (quote === "'" && char === "'" && text[index + 1] === "'") {
      output += "'";
      index += 1;
    } else if (char === quote) {
      const after = text.slice(index + 1);
      return !after.trim() || /^[ \t]+#/.test(after) ? output : null;
    } else if (quote === '"' && char === "\\") {
      const sequence = text[index + 1] ?? "";
      const hex = { x: 2, u: 4, U: 8 }[sequence];
      if (sequence in escapes) {
        output += escapes[sequence];
        index += 1;
      } else if (hex) {
        const digits = text.slice(index + 2, index + 2 + hex);
        const point = digits.length === hex && /^[0-9a-fA-F]+$/.test(digits) ? Number.parseInt(digits, 16) : -1;
        // Beyond U+10FFFF is not a code point, so the value is not one Strata can read.
        if (point < 0 || point > 0x10ffff) return null;
        output += String.fromCodePoint(point);
        index += 1 + hex;
      } else return null;
    } else output += char;
  }
  return null;
}

/** Cut a text over the limit so that it ends with the ellipsis and is exactly as long as the limit. */
function cut(text: string, limit: number, ellipsis: string): string {
  return text.length > limit ? text.slice(0, limit - ellipsis.length) + ellipsis : text;
}

/** The only declared names Claude Code shows beside the directory name: no spaces or other punctuation. */
const claudeShownName = /^[\p{L}\p{M}\p{N}_.:-]{1,256}$/u;

// Lines whose value YAML can reject but Claude Code then keeps as written: one with `: `, or in brackets.
const colonLine = /^[A-Za-z_-]+:[ \t]+[\p{L}\p{N}].*: /u;
const flowLine = /^[A-Za-z_-]+:[ \t]+[[{]/;

/**
 * The fields as Claude Code reads them. YAML rejects a plain value holding `: `, as in
 * `description: Use when: asked`, but Claude Code then keeps such a one-line value as written. Other
 * lines in the same frontmatter can still make it drop every field, so this applies only when each
 * field is on one line, without a comment, and is a scalar Strata reads or a line of the kinds above.
 */
function claudeFields({ fields, sources }: Frontmatter): Map<string, string | null> {
  const known = [...sources].every(
    ([key, { line, first, rest }]) =>
      !rest.some((next) => next.trim()) &&
      !/^\?|[ \t]#/.test(first) &&
      (fields.get(key) !== null || colonLine.test(line) || flowLine.test(line)),
  );
  if (!known) return fields;
  return new Map(
    [...fields].map(([key, value]) => {
      const { line, first } = sources.get(key)!;
      return [key, value === null && colonLine.test(line) ? first : value];
    }),
  );
}

/**
 * The text an agent lists for a skill before it is used: an empty string when the skill is left
 * out of the listing, or null when Strata cannot tell. Claude Code lists the skill directory name,
 * with a different `name` in brackets, and `description` (by default the first non-empty body line
 * without its heading marks, or `Skill`) with `when_to_use` appended, the two cut together at 1,536
 * characters, and leaves out a skill whose `disable-model-invocation` is true, yes, on, or 1. Codex,
 * Cursor, and Gemini CLI require both `name` and `description`; Cursor also leaves out a skill with
 * `disable-model-invocation: true` until it is invoked by name.
 */
export function listingText(text: string, provider: Provider, directoryName: string): string | null {
  const frontmatter = readFrontmatter(text);
  if (!frontmatter) return null;
  const fields = provider === "claude" ? claudeFields(frontmatter) : frontmatter.fields;
  const field = (key: string) => fields.get(key)?.trim();
  if (provider !== "claude") {
    if (provider === "cursor") {
      if (fields.get("disable-model-invocation") === null) return null;
      if (/^(?:true|True|TRUE)$/.test(field("disable-model-invocation") ?? "")) return "";
    }
    const name = field("name");
    const description = field("description");
    return name && description ? `${name}\n${description}` : null;
  }
  for (const key of ["name", "description", "when_to_use", "disable-model-invocation"]) {
    if (fields.get(key) === null) return null;
  }
  if (/^(?:true|yes|on|1)$/i.test(field("disable-model-invocation") ?? "")) return "";
  const declared = fields.get("name") ?? "";
  const name =
    declared !== directoryName && claudeShownName.test(declared) ? `${directoryName} (${declared})` : directoryName;
  const bodyLine = frontmatter.body
    .split("\n")
    .map((line) => line.trim())
    .find(Boolean)
    ?.replace(/^#+\s+/, "");
  const description = field("description") || cut(bodyLine ?? "Skill", claudeBodyLineLimit, "...");
  const whenToUse = field("when_to_use");
  const listed = whenToUse ? `${description} - ${whenToUse}` : description;
  return `${name}\n${cut(listed, claudeDescriptionLimit, "…")}`;
}

/** What an entry takes of Claude Code's listing budget, from a listing's name and description. */
function claudeCharacters(listed: string): number {
  // `- ` before the name, `: ` in place of the line break, and a line break after the entry.
  return listed.length + 4 + 3 * (listed.match(/[<>]/g)?.length ?? 0);
}

/** One manifest Strata cannot read must not stop the analysis, so any failure leaves it unresolved. */
function safeListingText(text: string, provider: Provider, directoryName: string): string | null {
  try {
    return listingText(text, provider, directoryName);
  } catch {
    return null;
  }
}

/**
 * Measures the listing of every distinct skill manifest version, keyed by path and blob, as the
 * shared content pass reads it. Manifest content is read for this even when the measurement itself
 * needs only sizes. A manifest that is not valid UTF-8 is unresolved.
 */
export class SkillListings implements ContentUse {
  readonly listings = new Map<string, SkillListing>();

  constructor(private readonly measurer: Measurer) {}

  wants(file: TrackedFile): boolean {
    return file.classification.skillRole === "manifest";
  }

  read(_blob: string, body: Buffer, files: TrackedFile[]): void {
    const text = utf8Text(body);
    for (const file of files) {
      const { provider, skillRoot = "" } = file.classification;
      const listed = text === null ? null : safeListingText(text, provider, skillRoot.split("/").at(-1) ?? "");
      this.listings.set(
        versionKey(file.path, file.blob),
        listed === null
          ? { status: "unresolved", tokens: null }
          : listed === ""
            ? { status: "hidden", tokens: 0 }
            : {
                status: "listed",
                tokens: this.measurer.count(Buffer.from(listed, "utf8")),
                ...(provider === "claude" ? { characters: claudeCharacters(listed) } : {}),
              },
      );
    }
  }
}

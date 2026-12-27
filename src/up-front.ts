import type { ContextFile, Provider } from "./adapters.js";
import { importLinks } from "./import-links.js";
import type { Component } from "./model.js";
import { providerReads } from "./provider-view.js";
import { storedOnce } from "./stored-once.js";

/** The tools whose sessions start with stored text; `shared` and `unknown` are labels, not tools. */
export type SessionProvider = Exclude<Provider, "shared" | "unknown">;
export const sessionProviders = ["claude", "codex", "copilot", "cursor", "gemini"] as const satisfies SessionProvider[];
export const sessionProviderNames: Record<SessionProvider, string> = {
  claude: "Claude Code",
  codex: "Codex",
  copilot: "Copilot",
  cursor: "Cursor",
  gemini: "Gemini CLI",
};

/**
 * What one provider keeps from the start of a session at the repository root, apart from the rest
 * of the stored text it reads. Both are stored-text measurements, not loaded context or billing.
 */
export interface UpFrontContext {
  provider: SessionProvider;
  /** Files the provider keeps from the start: root instructions, rules that load at launch, and what Claude imports from them. */
  files: Component[];
  /** Stored-text tokens of `files`. */
  fileTokens: number;
  /** Of `files`, those measured in source bytes only, whose text is not counted. */
  sourceOnly: number;
  /**
   * Listed tokens of the skill manifests the provider lists at the root; never part of `fileTokens`.
   * For Claude Code, what fits its listing budget, so it can be less than `listingFullTokens`.
   */
  listingTokens: number;
  /** The same listings in full, before Claude Code drops descriptions to fit its budget. */
  listingFullTokens: number;
  /** Of those manifests, the ones whose listing is unresolved and left out of `listingTokens`. */
  listingUnresolved: number;
  /** `fileTokens` plus `listingTokens`: the stored text listed up front. */
  tokens: number;
  /**
   * Stored-text tokens of every other file the provider reads, kept for later, for a session started
   * in a subdirectory, or for other work such as code review; never the files in `skipped`.
   */
  onDemandTokens: number;
  /**
   * Root files the provider reads by convention but skips by default at this revision: `AGENTS.md`
   * and `.claude/AGENTS.md` beside a non-empty root Claude file for Claude Code, or `AGENTS.md`
   * beside a non-empty `AGENTS.override.md` for Codex.
   */
  skipped: number;
  /** Stored-text tokens of `skipped`. */
  skippedTokens: number;
  /** Files counted on demand that may be read up front, because Strata cannot tell. */
  unresolved: number;
}

/**
 * Split what a provider reads at one revision into the stored text it keeps from the start of a
 * session at the repository root and the rest. Up front are the root instruction files labeled
 * `upFront: "listed"` that the provider reads by `providerReads` (`.claude/AGENTS.md` for Claude
 * only), its own root rules labeled the same way, and, for Claude, every file reached by `@path`
 * imports from those and from its path-scoped root rules, plus the listings of the skill manifests
 * it reads, for Claude those in the root `.claude/skills` only, cut to
 * the part that fits its listing budget. Two defaults decide between root
 * files: Claude Code reads `AGENTS.md` only without a non-empty root `CLAUDE.md`,
 * `.claude/CLAUDE.md`, or `CLAUDE.local.md`, and Codex reads a non-empty `AGENTS.override.md`
 * instead of `AGENTS.md`. Everything else the provider reads is on demand: nested instructions,
 * path-scoped rules, skill manifests, commands, agents, and memory, except the root files those
 * defaults skip, counted in `skipped`. Claude keeps a file its imports reach even when another tool
 * owns it, so its up-front files can include one the Claude view does not list. Only labels and
 * folder names a shareable report keeps decide this, so such a report gives the same answer. A text
 * that symlinks give several paths counts once, up front when any of its paths is. The HTML report
 * embeds this function's source, so it may use only its arguments, `providerReads`, `importLinks`, and
 * `storedOnce`.
 */
export function upFrontContext(
  components: readonly Component[],
  provider: SessionProvider,
  geminiContextFiles?: readonly ContextFile[] | null,
): UpFrontContext {
  // A plugin package or unclassified `plugin.json` is written for others to install, so it does not show the tool is used.
  const configured = components.some(
    (component) =>
      component.provider === provider &&
      !component.pluginPackage &&
      !(component.category === "other" && component.path.endsWith("/plugin.json")),
  );
  const reads = components.filter((component) => providerReads(component, provider, geminiContextFiles, configured));
  // A rule's frontmatter is read by the tool that owns it; another tool reading its folder applies its own rules.
  const counts = (component: Component) => component.category !== "rules" || component.provider === provider;
  const claudeRoot = reads.some(
    (component) =>
      component.provider === "claude" &&
      component.category === "instructions" &&
      component.upFront === "listed" &&
      component.bytes > 0 &&
      !component.imported,
  );
  const override = reads.some(
    (component) => component.provider === "codex" && component.upFront === "listed" && component.bytes > 0,
  );
  // The other tools that read `AGENTS.md` do not look in `.claude` at the start of a session.
  const listed = (component: Component) =>
    component.upFront === "listed" && (provider === "claude" || component.path !== ".claude/AGENTS.md");
  const skip = (component: Component) =>
    listed(component) &&
    component.contextFile === "agents-md" &&
    ((provider === "claude" && claudeRoot) || (provider === "codex" && override));
  const direct = reads.filter((component) => listed(component) && counts(component) && !skip(component));
  const kept = new Set(direct.map((component) => component.path));
  if (provider === "claude") {
    const rules = reads.filter(
      (component) => component.category === "rules" && component.path.startsWith(".claude/rules/"),
    );
    const scoped = new Set(rules.filter((rule) => !listed(rule)).map((rule) => rule.path));
    const load = (roots: Component[], left?: Set<string>) => {
      for (const { target, status } of importLinks(components, roots)) {
        if (status === "resolved" && target !== null && !left?.has(target)) kept.add(target);
      }
    };
    // Claude Code loads the imports of every root rule at launch, a path-scoped one's too. The
    // path-scoped rule itself it loads only when a chain from an instruction file reaches it, not
    // from a rule, nor from `CLAUDE.local.md`, which it opens after the rules.
    load(direct.filter((component) => component.category !== "rules" && component.path !== "CLAUDE.local.md"));
    load([...direct, ...rules], scoped);
  }
  // An import loads its target whoever owns it, so Claude keeps another tool's file it imports.
  const files = [
    ...storedOnce((provider === "claude" ? components : reads).filter((component) => kept.has(component.path))),
  ];
  const fileTokens = files.reduce((sum, component) => sum + (component.estimatedTokens ?? 0), 0);
  // Claude Code lists skills in 1% of the context window: 30,000 characters for a 1M-token model. Its
  // own skills take about 6,300 of them and keep their text; repository skills share the rest.
  const listingBudget = 23_700;
  let listingFullTokens = 0;
  let listingCharacters = 0;
  let listingUnresolved = 0;
  let onDemandTokens = 0;
  let unresolved = 0;
  let skipped = 0;
  let skippedTokens = 0;
  // Claude Code lists a skill in a nested `.claude/skills` only once it works in that folder.
  const lists = ({ skill }: Component) =>
    skill?.role === "manifest" && (provider !== "claude" || skill.root.startsWith(".claude/skills/"));
  for (const { skill } of storedOnce(reads.filter(lists))) {
    listingFullTokens += skill?.listing?.tokens ?? 0;
    listingCharacters += skill?.listing?.characters ?? 0;
    if (skill?.listing?.status === "unresolved") listingUnresolved += 1;
  }
  const text = ({ path, link }: Component) => link?.target ?? path;
  const counted = new Set(files.map(text));
  for (const component of storedOnce(reads.filter((entry) => !counted.has(text(entry)) && !skip(entry)))) {
    counted.add(text(component));
    onDemandTokens += component.estimatedTokens ?? 0;
    if (component.upFront === "unresolved" && counts(component)) unresolved += 1;
  }
  // Another path to the text of a skipped file, such as a nested `CLAUDE.md` that links to it, still reads it.
  for (const component of reads) {
    if (counted.has(text(component)) || !skip(component)) continue;
    skipped += 1;
    skippedTokens += component.estimatedTokens ?? 0;
  }
  // Over the budget it drops whole descriptions, starting with the skills used least, which a
  // repository does not say. So this takes the share of the text that fits, not a choice of skills.
  const listingTokens =
    provider === "claude" && listingCharacters > listingBudget
      ? Math.round((listingFullTokens * listingBudget) / listingCharacters)
      : listingFullTokens;
  return {
    provider,
    files,
    fileTokens,
    sourceOnly: files.filter((component) => component.estimatedTokens === null).length,
    listingTokens,
    listingFullTokens,
    listingUnresolved,
    tokens: fileTokens + listingTokens,
    onDemandTokens,
    skipped,
    skippedTokens,
    unresolved,
  };
}

/** A provider's up-front totals at one side of a comparison, without the file list. */
export type UpFrontTotals = Omit<UpFrontContext, "provider" | "files"> & { fileCount: number };

export function upFrontTotals(context: UpFrontContext): UpFrontTotals {
  const { provider: _provider, files, ...totals } = context;
  return { ...totals, fileCount: files.length };
}

/** Whether a provider has stored text to split at all: tokens either side, or something unresolved. */
export function hasUpFront(totals: UpFrontTotals): boolean {
  return !!(
    totals.tokens ||
    totals.onDemandTokens ||
    totals.fileCount ||
    totals.skipped ||
    totals.listingUnresolved ||
    totals.unresolved
  );
}

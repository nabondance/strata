import { type ContextFile, categories, type Provider } from "./adapters.js";
import type { Component, RevisionSnapshot } from "./model.js";
import { countedDeltas, storedOnce } from "./stored-once.js";

export type ProviderView = "all" | Provider;

type Readable = Pick<Component, "provider" | "readers" | "contextFile">;

/**
 * Whether a provider reads a file at a revision: its own files and files that list it as a reader,
 * with two conditions. Gemini CLI reads `AGENTS.md` and `GEMINI.md` only while a revision's
 * `geminiContextFiles` names them (`GEMINI.md` alone by default). Cursor and Copilot read files they
 * do not own, such as `AGENTS.md` or `.claude/skills`, only at a revision that tracks their own
 * configuration (`configured`). Labels decide this, not paths, so a shareable report gives the same
 * answer. The HTML report embeds this function's source, so it must stay self-contained.
 */
export function providerReads(
  entry: Readable,
  provider: Provider,
  geminiContextFiles?: readonly ContextFile[] | null,
  configured?: boolean,
): boolean {
  if (provider === "gemini" && entry.contextFile)
    return (geminiContextFiles ?? ["gemini-md"]).includes(entry.contextFile);
  if (entry.provider === provider) return true;
  if ((provider === "cursor" || provider === "copilot") && !configured) return false;
  return !!entry.readers?.includes(provider);
}

/**
 * Project a revision for display. A file appears in the view of each provider that reads it, by
 * `providerReads`, and once in All. A settings change can bring a Gemini context file into or out
 * of the Gemini view without changing the file, and adding or removing the last Cursor or Copilot
 * file brings `AGENTS.md` and other files that tool reads for compatibility into or out of its view;
 * given the report's `table`, such a file is listed as added or removed. A text the provider reaches by
 * several paths counts once in the view's totals. The HTML report embeds this function's source, so it
 * may use only its arguments, `categories`, `providerReads`, `storedOnce`, and `countedDeltas`.
 */
export function viewRevision(
  revision: RevisionSnapshot,
  view: ProviderView,
  previous?: RevisionSnapshot,
  table?: readonly Component[],
): RevisionSnapshot {
  if (view === "all") return revision;
  // A revision tracks Cursor or Copilot configuration when it holds a file labeled with that tool, other
  // than a plugin package or an unclassified `plugin.json`, which is written for others to install.
  const configuredAt = (at: RevisionSnapshot | undefined) =>
    (view === "cursor" || view === "copilot") &&
    !!at?.components.some(
      (component) =>
        component.provider === view &&
        !component.pluginPackage &&
        !(component.category === "other" && component.path.endsWith("/plugin.json")),
    );
  const configuredNow = configuredAt(revision);
  const configuredBefore = configuredAt(previous);
  const includes = (entry: Readable, at: RevisionSnapshot | undefined) =>
    view === "shared" || view === "unknown"
      ? entry.provider === view
      : providerReads(entry, view, at?.geminiContextFiles, at === revision ? configuredNow : configuredBefore);
  // A manifest in a Claude skill folder is only a file to other tools, and an Agent Plugins manifest in an
  // agent's folder is a plugin only to the tools that read that format.
  const components = revision.components
    .filter((component) => includes(component, revision))
    .map((component) => {
      if (!component.plugins) return component;
      const othersFile = component.skill
        ? view !== "claude"
        : component.category === "other" && !component.readers?.includes(view);
      if (!othersFile) return component;
      const { plugins: _plugins, ...skillFile } = component;
      return skillFile;
    });
  const before = new Map(previous?.components.map((component) => [component.path, component]));
  const after = new Map(revision.components.map((component) => [component.path, component]));
  const categoryTotals = Object.fromEntries(
    categories.map((category) => [
      category,
      {
        count: 0,
        bytes: 0,
        estimatedTokens: 0,
        sourceOnlyCount: 0,
      },
    ]),
  ) as RevisionSnapshot["categoryTotals"];
  const once = storedOnce(components);
  const listed = storedOnce(components.filter((component) => component.skill?.listing));
  for (const component of once) {
    const total = categoryTotals[component.category];
    total.count += 1;
    total.bytes += component.bytes;
    total.estimatedTokens += component.estimatedTokens ?? 0;
    if (component.estimatedTokens === null) total.sourceOnlyCount += 1;
  }
  const rows: Array<Parameters<typeof countedDeltas>[0][number]> = [];
  const changes = [...revision.changes, ...flips()].flatMap((change) => {
    const oldComponent = before.get(change.previousPath ?? change.path);
    const newComponent = after.get(change.path);
    const oldVisible = oldComponent && includes(oldComponent, previous);
    const newVisible = newComponent && includes(newComponent, revision);
    if (oldVisible || newVisible)
      rows.push({ before: oldVisible ? oldComponent : undefined, after: newVisible ? newComponent : undefined });
    if (oldVisible && newVisible) return [change];
    if (oldVisible)
      return [
        {
          kind: "removed" as const,
          path: oldComponent.path,
          previousTokens: oldComponent.estimatedTokens,
          estimatedTokens: null,
          deltaTokens: 0,
          component: null,
        },
      ];
    if (newVisible)
      return [
        {
          kind: "added" as const,
          path: newComponent.path,
          previousTokens: null,
          estimatedTokens: newComponent.estimatedTokens,
          deltaTokens: 0,
          component: change.component,
        },
      ];
    return [];
  });
  const deltas = countedDeltas(
    rows,
    rows.length ? (previous?.components ?? []).filter((component) => includes(component, previous)) : [],
    components,
  );
  return {
    ...revision,
    components,
    componentCount: once.length,
    skillGroups: revision.skillGroups.filter((group) => includes(group, revision)),
    categoryTotals,
    estimatedTokens: once.reduce((sum, component) => sum + (component.estimatedTokens ?? 0), 0),
    skillListingTokens: listed.reduce((sum, component) => sum + (component.skill?.listing?.tokens ?? 0), 0),
    skillListingUnresolved: listed.filter((component) => component.skill?.listing?.status === "unresolved").length,
    changes: changes.map((change, index) => ({ ...change, deltaTokens: deltas[index]! })),
  };

  /** Unchanged files whose visibility a settings change flipped, as edits for the mapping above. */
  function flips(): RevisionSnapshot["changes"] {
    if (!previous || !table) return [];
    if (previous.geminiContextFiles === revision.geminiContextFiles && configuredBefore === configuredNow) return [];
    const touched = new Set(revision.changes.flatMap((change) => [change.path, change.previousPath]));
    return revision.components.flatMap((component) =>
      before.get(component.path) === component &&
      !touched.has(component.path) &&
      includes(component, previous) !== includes(component, revision)
        ? [
            {
              kind: "modified" as const,
              path: component.path,
              previousTokens: component.estimatedTokens,
              estimatedTokens: component.estimatedTokens,
              deltaTokens: 0,
              component: table.indexOf(component),
            },
          ]
        : [],
    );
  }
}

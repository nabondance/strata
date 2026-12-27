import type { Component } from "./model.js";

type Stored = Pick<Component, "path" | "provider" | "category" | "estimatedTokens" | "link" | "skill">;

/**
 * One component per stored text, so a total counts a file and the symlinks that lead to it once. A
 * text is identified by its real path, not its blob: two copies of a file are two texts. Of the
 * components that share one, this keeps a measured one over a source-only one, then the file itself
 * over a link. Between links, labels, the shorter listing, and then the fewer folders decide
 * (`CLAUDE.md` before `.claude/CLAUDE.md`), so a shareable report, whose paths sort differently, gives
 * the same totals. Pass the components of one view: a text counts wherever that view holds a path to
 * it. The HTML report embeds this function's source, so it must stay self-contained.
 */
export function storedOnce<T extends Stored>(components: readonly T[]): readonly T[] {
  if (!components.some((component) => component.link)) return components;
  const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  const compare = (a: T, b: T) =>
    Number(a.estimatedTokens === null) - Number(b.estimatedTokens === null) ||
    Number(Boolean(a.link)) - Number(Boolean(b.link)) ||
    order(a.provider, b.provider) ||
    order(a.category, b.category) ||
    (a.skill?.listing?.tokens ?? 0) - (b.skill?.listing?.tokens ?? 0) ||
    a.path.split("/").length - b.path.split("/").length;
  const kept = new Map<string, T>();
  for (const component of components) {
    const text = component.link?.target ?? component.path;
    const known = kept.get(text);
    if (!known || compare(component, known) < 0) kept.set(text, component);
  }
  const once = new Set(kept.values());
  return components.filter((component) => once.has(component));
}

/**
 * The tokens each changed path adds to the total, which counts a text once whatever number of paths
 * lead to it. `rows` hold every path that differs between the two inventories, with its component on
 * each side. The change of a text goes to one row, the path `storedOnce` counts it at when that path
 * changed, and the other rows get 0, so the results add up to the change of the total. The HTML
 * report embeds this function's source, so it may use only its arguments and `storedOnce`.
 */
export function countedDeltas(
  rows: ReadonlyArray<{ before?: Component | undefined; after?: Component | undefined }>,
  before: readonly Component[],
  after: readonly Component[],
): number[] {
  const tokens = (component: Component | undefined) => component?.estimatedTokens ?? 0;
  const linked = (component: Component) => component.link;
  if (!before.some(linked) && !after.some(linked)) return rows.map((row) => tokens(row.after) - tokens(row.before));
  const text = (component: Component) => component.link?.target ?? component.path;
  const counted = [before, after].map(
    (side) => new Map(storedOnce(side).map((component) => [text(component), component])),
  );
  const owners = new Map<string, { row: number; counted: boolean }>();
  for (const [row, sides] of rows.entries()) {
    for (const [side, component] of [sides.before, sides.after].entries()) {
      if (!component) continue;
      const isCounted = counted[side]!.get(text(component))?.path === component.path;
      const owner = owners.get(text(component));
      if (!owner || (isCounted && !owner.counted)) owners.set(text(component), { row, counted: isCounted });
    }
  }
  const deltas = rows.map(() => 0);
  for (const [key, { row }] of owners) deltas[row]! += tokens(counted[1]!.get(key)) - tokens(counted[0]!.get(key));
  return deltas;
}

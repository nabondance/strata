import type { Component } from "./model.js";

/** How a `@path` import fared at one revision. */
export type ImportStatus = "resolved" | "missing" | "external" | "depth-limit";

/** A `links to` edge from a Claude instruction file to the file a `@path` import names, at one revision. */
export interface ImportLink {
  kind: "links to";
  evidence: "claude-import";
  source: string;
  /** 1-based line of the import in `source`. */
  line: number;
  /**
   * The repository path the import names, whether or not a file has it, or null when it is external.
   * When it resolves through a symlink, the file the link leads to, with the path named in `symlink`.
   */
  target: string | null;
  /** Imports from `source` to the file it names; 1 for an import in a root file. */
  hop: number;
  status: ImportStatus;
  /** Set when the import points outside the repository, including one past the depth limit, whose status is `depth-limit`. */
  external?: true;
  /** Set when the import resolved through a symlink: the path the import names. */
  symlink?: string;
}

type Importing = Pick<Component, "path" | "link" | "contextFile" | "importRoot" | "imports"> & {
  category?: Component["category"];
};

/**
 * The `@path` imports Claude Code follows from a revision's inventory. Expansion follows imports to
 * the files present, by the shortest chain, up to four hops, and expands each file once. It starts at
 * each `CLAUDE.md` (marked `importRoot`), then at each Claude rule, then at each `CLAUDE.local.md`,
 * in the order Claude Code opens them. It starts apart at each `AGENTS.md` (`agents-md` context file)
 * that no `CLAUDE.md` or `CLAUDE.local.md` chain reaches; a file both expansions reach keeps the
 * shorter chain. A file reached in four hops is loaded, but its own imports are not: those are
 * `depth-limit`. An import of a path no file in the inventory has is `missing`, unless the path is a
 * symlink whose `symlinkTarget` the inventory has, which it then reaches; one outside the repository
 * is `external`. Labels and the file names a shareable report keeps decide the roots, so such a report
 * gives the same edges. Given `roots`, expansion starts only at those of them that are import roots,
 * in the same order. A file that symlinks give several paths is expanded once, and `source` names the
 * file itself where the inventory has it. The HTML report embeds this function's source, so it must
 * stay self-contained.
 */
export function importLinks(components: readonly Importing[], roots?: readonly Importing[]): ImportLink[] {
  const maxHops = 4;
  const byPath = new Map(components.map((component) => [component.path, component]));
  // The real path of a component's text: its own, or that of the file its symlink leads to.
  const text = ({ path, link }: Importing) => link?.target ?? path;
  const find = ({ target, symlinkTarget }: NonNullable<Importing["imports"]>[number]) => {
    const direct = target === null ? undefined : byPath.get(target);
    // A path that was a symlink somewhere in the history leads to its file wherever the path has none.
    const linked = direct || symlinkTarget === undefined ? undefined : byPath.get(symlinkTarget);
    return { reached: direct ?? linked, linked };
  };
  /** Hops from the nearest start to each file reached, taking each group of starts after the one before. */
  const reach = (...groups: Importing[][]) => {
    const hops = new Map<string, number>();
    for (const group of groups) {
      const queue: Importing[] = [];
      const visit = (component: Importing, hop: number) => {
        if (hops.has(text(component))) return;
        hops.set(text(component), hop);
        queue.push(component);
      };
      for (const start of group) visit(start, 0);
      // The queue grows while it is read.
      for (const source of queue) {
        const hop = hops.get(text(source))! + 1;
        if (hop > maxHops) continue;
        for (const entry of source.imports ?? []) {
          const { reached } = find(entry);
          if (reached) visit(reached, hop);
        }
      }
    }
    return hops;
  };
  const starts = (roots ?? components).filter((component) => component.importRoot);
  const agents = starts.filter((component) => component.contextFile === "agents-md");
  const rules = starts.filter((component) => component.category === "rules");
  const memory = starts.filter((component) => component.contextFile !== "agents-md" && component.category !== "rules");
  const isLocal = ({ path }: Importing) => path === "CLAUDE.local.md" || path.endsWith("/CLAUDE.local.md");
  const shared = memory.filter((component) => !isLocal(component));
  const local = memory.filter(isLocal);
  const hops = reach(shared, rules, local);
  // One that `CLAUDE.md` imports is a hop on that chain and starts none; a rule's import does not stop it.
  const claimed = agents.length ? reach(shared, local) : hops;
  for (const [path, hop] of reach(agents.filter((component) => !claimed.has(text(component))))) {
    if (hop < (hops.get(path) ?? Infinity)) hops.set(path, hop);
  }
  const links: ImportLink[] = [];
  const linked = new Map(components.flatMap((component) => (component.link ? [[text(component), component]] : [])));
  for (const [key, distance] of hops) {
    const hop = distance + 1;
    const source = byPath.get(key)?.imports ? byPath.get(key) : linked.get(key);
    for (const entry of source?.imports ?? []) {
      const { line, target, external, symlinkTarget } = entry;
      const { reached, linked: followed } = find(entry);
      // Claude Code does not expand a file past the limit at all, so even its external imports are `depth-limit`.
      const status: ImportStatus =
        hop > maxHops ? "depth-limit" : external ? "external" : reached ? "resolved" : "missing";
      links.push({
        kind: "links to",
        evidence: "claude-import",
        source: source!.path,
        line,
        target: followed ? symlinkTarget! : target,
        hop,
        status,
        ...(external ? { external } : {}),
        ...(followed ? { symlink: target! } : {}),
      });
    }
  }
  return links;
}

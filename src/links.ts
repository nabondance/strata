import { posix } from "node:path";
import { type Classification, classify } from "./adapters.js";
import { maxSymlinks, readLinks, type SymlinkEvent } from "./claude-imports.js";
import type { TreeEntry } from "./git.js";
import { type Ignored, ignoreNothing } from "./ignore.js";
import type { TrackedFile } from "./inventory.js";

/** One commit as analysis replays it; `addLinkedFiles` adds what the commit did to paths behind symlinks. */
interface LinkDelta {
  removed: string[];
  written: TrackedFile[];
  links?: SymlinkEvent[];
}

/** A path reached through the symlink `at`. */
interface LinkedPath {
  path: string;
  at: string;
}

/** A symlink that can give Claude Code an instruction file or a skill: the file, or a folder that holds it. */
const claudeLink = /(?:^|\/)(?:CLAUDE(?:\.local)?\.md|\.claude(?:\/skills(?:\/[^/]+(?:\/SKILL\.md)?)?)?)$/;

/** Only these files are counted through a link: `CLAUDE.md`, `CLAUDE.local.md`, and Claude skill manifests. */
const counted = ({ provider, category, importRoot, skillRole }: Classification) =>
  provider === "claude" && ((category === "instructions" && Boolean(importRoot)) || skillRole === "manifest");

/**
 * The path a file system reaches from `path`, following each symlink on the way, or null when that is
 * outside the repository, past `maxSymlinks`, or through a link whose text is not known.
 */
function resolvePath(path: string, links: ReadonlyMap<string, string | null>): string | null {
  const left = path.split("/").reverse();
  const real: string[] = [];
  let followed = 0;
  while (left.length) {
    const segment = left.pop()!;
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (real.pop() === undefined) return null;
      continue;
    }
    real.push(segment);
    const text = links.get(real.join("/"));
    if (text === undefined) continue;
    followed += 1;
    if (!text || text.startsWith("/") || followed > maxSymlinks) return null;
    real.pop();
    left.push(...text.split("/").reverse());
  }
  return real.join("/");
}

/**
 * How the symlinks of one tree lead to Claude's files. Returns a function that gives, for a regular
 * file, the paths Claude Code reaches it by. A linked skills folder is resolved once, so a skill added
 * to it needs no new look at the links.
 */
function linkedPaths(links: ReadonlyMap<string, string | null>, ignored: Ignored) {
  const files = new Map<string, LinkedPath[]>();
  const folders = new Map<string, LinkedPath[]>();
  const add = (into: Map<string, LinkedPath[]>, target: string | null, linked: LinkedPath) => {
    if (target === null) return;
    const known = into.get(target);
    if (known) known.push(linked);
    else into.set(target, [linked]);
  };
  const addFile = (path: string, at: string) => add(files, resolvePath(path, links), { path, at });
  const addSkills = (path: string, at: string) => {
    const folder = resolvePath(path, links);
    if (folder === null) return;
    add(folders, folder, { path, at });
    // The folder can itself hold links, to a skill or to a skill's manifest.
    for (const inner of links.keys()) {
      const [name, manifest, ...rest] = inner.startsWith(`${folder}/`) ? inner.slice(folder.length + 1).split("/") : [];
      if (name && !rest.length && (manifest === undefined || manifest === "SKILL.md"))
        addFile(`${path}/${name}/SKILL.md`, at);
    }
  };
  for (const at of links.keys()) {
    if (!claudeLink.test(at)) continue;
    const [name, parent] = at.split("/").reverse();
    if (name === ".claude") {
      addFile(`${at}/CLAUDE.md`, at);
      addFile(`${at}/CLAUDE.local.md`, at);
      addSkills(`${at}/skills`, at);
    } else if (parent === ".claude" && name === "skills") addSkills(at, at);
    else addFile(/^(?:CLAUDE(?:\.local)?|SKILL)\.md$/.test(name!) ? at : `${at}/SKILL.md`, at);
  }
  return (file: TrackedFile): TrackedFile[] => {
    const skill = posix.dirname(file.path);
    const inFolder = posix.basename(file.path) === "SKILL.md" ? (folders.get(posix.dirname(skill)) ?? []) : [];
    const linked = [
      ...(files.get(file.path) ?? []),
      ...inFolder.map(({ path, at }) => ({ path: `${path}/${posix.basename(skill)}/SKILL.md`, at })),
    ];
    return linked.flatMap(({ path, at }) => {
      const classification = classify(path);
      if (!classification || !counted(classification) || ignored(path)) return [];
      return [{ path, blob: file.blob, classification, link: { at, target: file.path } }];
    });
  };
}

/**
 * The text of the symlinks that `linkedPaths` can need, by blob: those that can give Claude a file,
 * and the links their destinations go through or hold. `versions` has every blob each link had. No
 * other link is read, which matters in a partial clone, where Git fetches each one.
 */
function readLinkTexts(repo: string, versions: ReadonlyMap<string, ReadonlySet<string>>): Map<string, string | null> {
  const texts = new Map<string, string | null>();
  const needed = new Set<string>();
  let found = [...versions.keys()].filter((path) => claudeLink.test(path));
  while (found.length) {
    readLinks(
      repo,
      found.flatMap((path) => [...versions.get(path)!]),
      texts,
    );
    const destinations = new Set<string>();
    for (const path of found) {
      needed.add(path);
      for (const blob of versions.get(path)!) {
        const text = texts.get(blob);
        if (text) destinations.add(posix.join(posix.dirname(path), text).replace(/\/$/, ""));
      }
    }
    found = [...versions.keys()].filter(
      (path) =>
        !needed.has(path) &&
        [...destinations].some((to) => to === path || to.startsWith(`${path}/`) || path.startsWith(`${to}/`)),
    );
  }
  return texts;
}

/** The files one commit's tree gives Claude through symlinks, among the `recognized` regular files it holds. */
export function treeLinks(
  repo: string,
  tree: readonly TreeEntry[],
  recognized: readonly TrackedFile[],
  ignored: Ignored = ignoreNothing,
): TrackedFile[] {
  const blobs = new Map(tree.flatMap(({ mode, blob, path }) => (mode === "120000" ? [[path, blob] as const] : [])));
  const texts = readLinkTexts(repo, new Map([...blobs].map(([path, blob]) => [path, new Set([blob])])));
  if (!texts.size) return [];
  const links = new Map([...blobs].flatMap(([path, blob]) => (texts.has(blob) ? [[path, texts.get(blob)!]] : [])));
  return recognized.flatMap(linkedPaths(links, ignored));
}

/**
 * Add the files Claude reaches through symlinks to a replayed history. At each commit that changes a
 * link, or a file one leads to, the link's paths are written to or removed from that commit's delta,
 * so the rest of analysis treats them as ordinary files. A file counts only where analysis already
 * recognizes the file the link leads to, so this reads the links' text and no other history.
 */
export function addLinkedFiles(repo: string, deltas: readonly LinkDelta[], ignored: Ignored = ignoreNothing): void {
  const versions = new Map<string, Set<string>>();
  for (const { path, link } of deltas.flatMap((delta) => delta.links ?? [])) {
    if (link === null) continue;
    const blobs = versions.get(path);
    if (blobs) blobs.add(link);
    else versions.set(path, new Set([link]));
  }
  const texts = readLinkTexts(repo, versions);
  if (!texts.size) return;

  const links = new Map<string, string | null>();
  const files = new Map<string, TrackedFile>();
  const linked = new Map<string, TrackedFile>();
  let through = linkedPaths(links, ignored);
  for (const delta of deltas) {
    const touched = new Map<string, TrackedFile | null>();
    for (const path of delta.removed) touched.set(path, files.get(path) ?? null);
    for (const file of delta.written) touched.set(file.path, files.get(file.path) ?? null);
    for (const path of delta.removed) files.delete(path);
    for (const file of delta.written) files.set(file.path, file);
    let relinked = false;
    for (const { path, link } of delta.links ?? []) {
      if (link !== null && texts.has(link)) links.set(path, texts.get(link)!);
      else if (!links.delete(path)) continue;
      relinked = true;
    }
    let before: TrackedFile[];
    let after: TrackedFile[];
    if (relinked) {
      through = linkedPaths(links, ignored);
      before = [...linked.values()];
      after = [...files.values()].flatMap(through);
    } else {
      before = [...touched.values()].flatMap((file) => (file ? through(file) : []));
      after = [...touched.keys()].flatMap((path) => (files.has(path) ? through(files.get(path)!) : []));
    }
    // Git's log names a link that changed as a path to remove, so one that still leads to a file is written again.
    const dropped = new Set(delta.removed);
    const now = new Set(after.map((file) => file.path));
    for (const { path } of before) {
      if (now.has(path)) continue;
      linked.delete(path);
      delta.removed.push(path);
    }
    for (const file of after) {
      const known = linked.get(file.path);
      const same =
        known?.blob === file.blob && known.link?.at === file.link?.at && known.link?.target === file.link?.target;
      if (same && !dropped.has(file.path)) continue;
      linked.set(file.path, file);
      delta.written.push(file);
    }
  }
}

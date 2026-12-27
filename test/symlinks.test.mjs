import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test from "node:test";
import { classify } from "../dist/adapters.js";
import { analyzeRepository } from "../dist/analyze.js";
import { maxSymlinks } from "../dist/claude-imports.js";
import { compareRevisions } from "../dist/compare.js";
import { expandRevisions } from "../dist/expand.js";
import { importLinks } from "../dist/import-links.js";
import { compareGitCommits, compareGitCommitsWithProviders, renderPullRequestDelta } from "../dist/pr-delta.js";
import { redactReport } from "../dist/privacy.js";
import { providerReads, viewRevision } from "../dist/provider-view.js";
import { renderHtml } from "../dist/report.js";
import { upFrontContext, upFrontTotals } from "../dist/up-front.js";
import { assertLineAgesMatchTrees } from "./line-age-oracle.mjs";
import { apiPlan } from "./provider-plans.mjs";
import { loadReportUi } from "./report-ui.mjs";
import { syntheticRepo } from "./synthetic-repo.mjs";

const views = ["all", "claude", "codex", "copilot", "cursor", "gemini", "shared"];
const skill = (name, body = `Do ${name}.`) => `---\nname: ${name}\ndescription: Use for ${name}.\n---\n${body}\n`;
const tokens = (text) => Math.ceil(Buffer.byteLength(text) / 4);

/** A synthetic repository that can also hold symlinks: `link(path, text)` replaces what is at `path`. */
function fixture() {
  const synthetic = syntheticRepo("strata-symlinks-");
  const remove = (path) => rmSync(join(synthetic.repo, path), { recursive: true, force: true });
  const link = (path, text) => {
    remove(path);
    mkdirSync(join(synthetic.repo, path, ".."), { recursive: true });
    symlinkSync(text, join(synthetic.repo, path));
  };
  return { ...synthetic, remove, link };
}

/**
 * The files an agent finds in a checked-out tree, read with the file system rather than with Strata:
 * every recognized file at its own path, and every path to one that a symlink gives a Claude skill or
 * `CLAUDE.md`. Each has the real file and the first symlink on the way.
 */
function treeFiles(root) {
  const found = [];
  const walk = (folder, at, parents) => {
    const real = realpathSync(join(root, folder));
    // A link to a folder that holds it would never end.
    if (parents.includes(real)) return;
    for (const name of readdirSync(join(root, folder))) {
      if (name === ".git") continue;
      const path = folder ? `${folder}/${name}` : name;
      let stats;
      try {
        stats = statSync(join(root, path));
      } catch {
        continue;
      }
      const link = at ?? (lstatSync(join(root, path)).isSymbolicLink() ? path : null);
      if (stats.isDirectory()) {
        walk(path, link, [...parents, real]);
        continue;
      }
      const classification = classify(path);
      if (!classification) continue;
      const target = relative(root, realpathSync(join(root, path)));
      if (link !== null) {
        if (target.startsWith("..") || !classify(target)) continue;
        const manifest =
          /(?:^|\/)\.claude\/skills\/[^/]+\/SKILL\.md$/.test(path) && classification.provider === "claude";
        const memory = /(?:^|\/)CLAUDE(?:\.local)?\.md$/.test(path) && classification.category === "instructions";
        // A `CLAUDE.md` in an ordinary linked folder is only read by work done through that folder.
        if (
          !manifest &&
          !(memory && (link === path || (/(?:^|\/)\.claude$/.test(link) && !path.slice(link.length + 1).includes("/"))))
        )
          continue;
      }
      found.push({ path, target, link, classification, size: stats.size });
    }
  };
  walk("", null, []);
  return found;
}

/** What a view counts in a tree: each real file once, measured where any of its paths is. */
function viewTotals(files, view) {
  const configured = files.some(
    ({ classification }) => classification.provider === view && !classification.pluginPackage,
  );
  const texts = new Map();
  for (const { target, classification, size } of files) {
    if (
      view === "shared"
        ? classification.provider !== view
        : view !== "all" && !providerReads(classification, view, null, configured)
    )
      continue;
    const measured = classification.instructionalText ? Math.ceil(size / 4) : null;
    texts.set(target, texts.get(target) ?? measured);
  }
  return { files: texts.size, tokens: [...texts.values()].reduce((sum, count) => sum + (count ?? 0), 0) };
}

const sum = (values) => values.reduce((total, value) => total + value, 0);

/**
 * Check every revision against its checked-out tree: the paths and where they lead, the totals of every
 * view, changes that add up to those totals, the age of the lines, and the same answer from `strata diff`.
 */
async function assertMatchesTrees(repo, options = {}) {
  const report = await analyzeRepository(repo, options);
  const revisions = expandRevisions(report);
  const checkout = realpathSync(mkdtempSync(join(tmpdir(), "strata-symlinks-tree-")));
  const git = (...args) => execFileSync("git", ["-C", checkout, ...args], { stdio: "ignore" });
  try {
    git("clone", "-q", repo, ".");
    for (const [index, revision] of revisions.entries()) {
      git("checkout", "-q", "--force", revision.id);
      git("clean", "-fdxq");
      const files = treeFiles(checkout);
      const label = (path, target, at) => (at ? `${path} (${at}) -> ${target}` : path);
      assert.deepEqual(
        revision.components.map(({ path, link }) => label(path, link?.target, link?.at)).sort(),
        files.map(({ path, target, link }) => label(path, target, link)).sort(),
        `files at revision ${index}`,
      );
      for (const view of views) {
        const at = (position) =>
          position < 0
            ? { estimatedTokens: 0 }
            : viewRevision(revisions[position], view, revisions[position - 1], report.components);
        const shown = at(index);
        const expected = viewTotals(files, view);
        const where = `${view} at revision ${index}`;
        assert.equal(shown.estimatedTokens, expected.tokens, `tokens of ${where}`);
        assert.equal(shown.componentCount, expected.files, `files of ${where}`);
        assert.equal(sum(Object.values(shown.categoryTotals).map((total) => total.estimatedTokens)), expected.tokens);
        assert.equal(sum(Object.values(shown.categoryTotals).map((total) => total.count)), expected.files);
        assert.equal(
          sum(shown.changes.map((change) => change.deltaTokens)),
          shown.estimatedTokens - at(index - 1).estimatedTokens,
          `changes of ${where}`,
        );
      }
      const delta = compareGitCommits(repo, revisions[0].id, revision.id, options);
      assert.deepEqual(delta.comparison, compareRevisions(revisions[0], revision), `diff to revision ${index}`);
      assert.equal(sum(delta.comparison.components.map((entry) => entry.deltaTokens)), delta.comparison.deltaTokens);
      for (const { provider, after } of delta.upFront)
        assert.deepEqual(after, upFrontTotals(upFrontContext(revision.components, provider, null)));
    }
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
  assertLineAgesMatchTrees(repo, report);
  return { report, revisions };
}

const upFront = (revision, provider = "claude") => upFrontContext(revision.components, provider, null);
const linksOf = (revision) =>
  revision.components.flatMap(({ path, link }) => (link ? [`${path} (${link.at}) -> ${link.target}`] : []));
const changesOf = (revision) => revision.changes.map(({ kind, path, deltaTokens }) => `${kind} ${path} ${deltaTokens}`);

test("matches the checked-out tree at every revision of a random history of files and symlinks", async () => {
  // A small generator with a fixed seed, so a failure repeats.
  let state = 15;
  const random = (size) => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return Math.floor((state / 2147483648) * size);
  };
  const pick = (list) => list[random(list.length)];
  const shapes = [];
  for (let history = 0; history < 2; history += 1) {
    const { repo, git, put, link, remove, commit, cleanup } = fixture();
    try {
      put("AGENTS.md", "Agents.\n");
      put("README.md", "Not configuration.\n");
      for (const name of ["a", "b"]) put(`.agents/skills/${name}/SKILL.md`, skill(name));
      const first = commit("Start");
      for (let step = 0; step < 30; step += 1) {
        const name = pick(["a", "b", "c"]);
        const up = pick(["", "pkg/"]);
        const back = up ? "../" : "";
        const text = pick([skill(name), skill(name, "Longer text for the same skill."), "Same text.\n"]);
        /** Replace a folder by one that holds only what `make` puts there. */
        const instead = (folder, make) => () => {
          remove(folder);
          make();
        };
        const claude = `${up}.claude/skills`;
        const change = pick([
          () => put(`${up}AGENTS.md`, pick(["Agents.\n", "Agents and more.\n", "Same text.\n"])),
          () => put(`.agents/skills/${name}/SKILL.md`, text),
          () => put(`.agents/skills/${name}/notes.md`, "Notes.\n"),
          () => put(`other/.agents/skills/${name}/SKILL.md`, text),
          () => put("GEMINI.md", "Gemini.\n"),
          () => put(".cursor/rules/style.mdc", "Cursor.\n"),
          () => remove(pick([`.agents/skills/${name}`, ".claude", "pkg/.claude", "AGENTS.md", "other"])),
          instead(`${up}CLAUDE.md`, () => put(`${up}CLAUDE.md`, "Claude.\n")),
          () => link(`${up}CLAUDE.md`, pick(["AGENTS.md", `${back}GEMINI.md`, "missing.md", "CLAUDE.md", "README.md"])),
          () => link(`${up}CLAUDE.local.md`, pick(["AGENTS.md", "CLAUDE.md"])),
          () => link(`${up}.claude/CLAUDE.md`, pick(["../AGENTS.md", "../CLAUDE.md"])),
          () => link(claude, pick([`${back}../.agents/skills`, `${back}../other/.agents/skills/`, `${back}../via`])),
          () => link("via", pick([".agents/skills", "other/.agents/skills"])),
          () => link(".agents/skills", "../other/.agents/skills"),
          () => link(`.agents/skills/${name}`, `../../other/.agents/skills/${name}`),
          () => link("pkg/.claude", pick(["../.claude", "../.agents"])),
          instead(claude, () => link(`${claude}/${name}`, `${back}../../.agents/skills/${pick(["a", "b"])}`)),
          instead(claude, () => link(`${claude}/${name}/SKILL.md`, `${back}../../../.agents/skills/a/SKILL.md`)),
          instead(claude, () => put(`${claude}/${name}/SKILL.md`, text)),
        ]);
        try {
          change();
        } catch (error) {
          // A link an earlier step left, to nothing or to itself, can be in the way of a file.
          assert.match(error.code, /^(?:E(?:LOOP|NOENT|EXIST|NOTDIR|ISDIR))$/);
        }
        commit(`Step ${step}`, { flags: ["--allow-empty"] });
      }
      assert.notEqual(git("rev-parse", "HEAD"), first);
      const { revisions } = await assertMatchesTrees(repo);
      shapes.push(...revisions.flatMap(linksOf));
    } finally {
      cleanup();
    }
  }
  // The seed must keep giving histories worth checking.
  const kinds = [
    /^CLAUDE\.md /,
    /^\.claude\/CLAUDE\.md /,
    /^pkg\//,
    /\(\.claude\/skills\)/,
    /\(\.claude\/skills\/\w\)/,
    /SKILL\.md\)/,
    /-> other/,
  ];
  for (const kind of kinds)
    assert.ok(
      shapes.some((shape) => kind.test(shape)),
      `no link like ${kind}`,
    );
});

test("counts Claude skills behind a linked folder, a linked skill, and a linked manifest, named by the link", async () => {
  const { repo, put, link, remove, commit, cleanup } = fixture();
  try {
    put(".agents/skills/review/SKILL.md", skill("review"));
    put(".agents/skills/review/scripts/check.sh", "exit 0\n");
    put(".agents/skills/plan/SKILL.md", skill("plan"));
    commit("Skills for Codex");
    link(".claude/skills", "../.agents/skills");
    commit("Link the folder");
    remove(".claude/skills");
    link(".claude/skills/audit", "../../.agents/skills/review");
    link(".claude/skills/plan/SKILL.md", "../../../.agents/skills/plan/SKILL.md");
    commit("Link one skill under another name, and one manifest");
    const { revisions } = await assertMatchesTrees(repo);

    assert.deepEqual(linksOf(revisions[1]), [
      ".claude/skills/plan/SKILL.md (.claude/skills) -> .agents/skills/plan/SKILL.md",
      ".claude/skills/review/SKILL.md (.claude/skills) -> .agents/skills/review/SKILL.md",
    ]);
    assert.deepEqual(linksOf(revisions[2]), [
      ".claude/skills/audit/SKILL.md (.claude/skills/audit) -> .agents/skills/review/SKILL.md",
      ".claude/skills/plan/SKILL.md (.claude/skills/plan/SKILL.md) -> .agents/skills/plan/SKILL.md",
    ]);
    // The stored text does not grow, and Claude lists what it did not reach before.
    for (const revision of revisions) assert.equal(revision.estimatedTokens, revisions[0].estimatedTokens);
    const listed = (...lines) => sum(lines.map(tokens));
    assert.deepEqual(
      revisions.map((revision) => upFront(revision).listingTokens),
      [
        0,
        listed("review\nUse for review.", "plan\nUse for plan."),
        listed("audit (review)\nUse for review.", "plan\nUse for plan."),
      ],
    );
    // A linked folder shows the resources of the skill it leads to; a linked manifest has none beside it.
    assert.deepEqual(
      revisions[2].skillGroups.map(({ root, resourceCount, link }) => [root, resourceCount, link?.target ?? null]),
      [
        [".agents/skills/plan", 0, null],
        [".agents/skills/review", 1, null],
        [".claude/skills/audit", 1, ".agents/skills/review/SKILL.md"],
        [".claude/skills/plan", 0, ".agents/skills/plan/SKILL.md"],
      ],
    );
  } finally {
    cleanup();
  }
});

test("counts a skill once per agent, and for Claude only where a root path reaches it", async () => {
  const { repo, put, link, commit, cleanup } = fixture();
  try {
    put(".claude/skills/real/SKILL.md", skill("real"));
    link(".claude/skills/again", "real");
    put("pkg/.claude/skills/nested/SKILL.md", skill("nested"));
    link("pkg/.claude/skills/real", "../../../.claude/skills/real");
    commit("Two names for one skill, and a nested one");
    link(".claude/skills/lifted", "../../pkg/.claude/skills/nested");
    commit("Reach the nested skill from the root");
    const { revisions } = await assertMatchesTrees(repo);
    const [apart, lifted] = revisions.map((revision) => upFront(revision));
    assert.equal(apart.listingTokens, tokens("real\nUse for real."));
    assert.equal(lifted.listingTokens, apart.listingTokens + tokens("lifted (nested)\nUse for nested."));
    assert.equal(revisions[1].skillListingTokens, tokens("real\nUse for real.") + tokens("nested\nUse for nested."));
    assert.equal(lifted.onDemandTokens, revisions[1].estimatedTokens);
  } finally {
    cleanup();
  }
});

test("reads a CLAUDE.md that links to AGENTS.md once, up front, with nothing skipped", async () => {
  const { repo, put, link, remove, commit, cleanup } = fixture();
  try {
    const shared = "Shared instructions.\n";
    put("AGENTS.md", shared);
    put(".github/copilot-instructions.md", "Copilot.\n");
    commit("Agents only");
    link("CLAUDE.md", "AGENTS.md");
    commit("Link CLAUDE.md to it");
    link(".claude/CLAUDE.md", "../AGENTS.md");
    commit("Link both Claude files to it");
    remove(".claude/CLAUDE.md");
    put(".claude/CLAUDE.md", "More for Claude.\n");
    commit("A real .claude/CLAUDE.md beside the link");
    const { revisions } = await assertMatchesTrees(repo);
    const starts = revisions.map((revision) => {
      const { files, fileTokens, skipped, onDemandTokens } = upFront(revision);
      return [files.map((file) => file.path).join(), fileTokens, skipped, onDemandTokens];
    });
    const both = tokens(shared) + tokens("More for Claude.\n");
    assert.deepEqual(starts, [
      ["AGENTS.md", tokens(shared), 0, 0],
      ["CLAUDE.md", tokens(shared), 0, 0],
      ["CLAUDE.md", tokens(shared), 0, 0],
      [".claude/CLAUDE.md,CLAUDE.md", both, 0, 0],
    ]);
    // Copilot reads both names, and one text.
    const copilot = tokens(shared) + tokens("Copilot.\n");
    assert.deepEqual(
      revisions.slice(0, 3).map((revision) => upFront(revision, "copilot").fileTokens),
      [copilot, copilot, copilot],
    );
    assert.deepEqual(changesOf(revisions[1]), ["added CLAUDE.md 0"]);
  } finally {
    cleanup();
  }
});

test("keeps AGENTS.md on demand when only a nested CLAUDE.md links to it", async () => {
  const { repo, put, link, commit, cleanup } = fixture();
  try {
    put("AGENTS.md", "Shared.\n");
    put("CLAUDE.md", "Claude.\n");
    commit("Claude skips AGENTS.md");
    link("pkg/CLAUDE.md", "../AGENTS.md");
    commit("Work in pkg reads it");
    const { revisions } = await assertMatchesTrees(repo);
    assert.deepEqual(
      revisions.map((revision) => {
        const { skipped, skippedTokens, onDemandTokens } = upFront(revision);
        return [skipped, skippedTokens, onDemandTokens];
      }),
      [
        [1, 2, 0],
        [0, 0, 2],
      ],
    );
  } finally {
    cleanup();
  }
});

test("replays links added, retargeted, edited behind, replaced, and removed", async () => {
  const { repo, git, put, link, remove, commit, cleanup } = fixture();
  try {
    put(".agents/skills/a/SKILL.md", skill("a"));
    put("old/.agents/skills/a/SKILL.md", skill("a"));
    put("old/.agents/skills/b/SKILL.md", skill("b"));
    commit("Two skill folders");
    const steps = [];
    const step = (message, expected) => {
      commit(message);
      steps.push([message, expected]);
    };
    const size = (name, body) => tokens(skill(name, body));

    link("via", "old/.agents/skills");
    link(".claude/skills", "../via");
    step("Link through another link", ["added .claude/skills/a/SKILL.md 0", "added .claude/skills/b/SKILL.md 0"]);
    // The two `a` skills are equal, so only the target moves.
    link("via", ".agents/skills");
    step("Move the link in the middle", [
      "modified .claude/skills/a/SKILL.md 0",
      "removed .claude/skills/b/SKILL.md 0",
    ]);
    put(".agents/skills/a/SKILL.md", skill("a", "A longer way to do a."));
    const grown = size("a", "A longer way to do a.") - size("a");
    step("Edit the target", [`modified .agents/skills/a/SKILL.md ${grown}`, "modified .claude/skills/a/SKILL.md 0"]);
    put(".agents/skills/c/SKILL.md", skill("c"));
    step("Add a skill to the linked folder", [
      `added .agents/skills/c/SKILL.md ${size("c")}`,
      "added .claude/skills/c/SKILL.md 0",
    ]);
    remove(".agents/skills/c");
    step("Remove it", [`removed .agents/skills/c/SKILL.md ${-size("c")}`, "removed .claude/skills/c/SKILL.md 0"]);
    git("mv", ".agents/skills/a", ".agents/skills/z");
    step("Rename a skill behind the link", [
      "renamed .agents/skills/z/SKILL.md 0",
      "removed .claude/skills/a/SKILL.md 0",
      "added .claude/skills/z/SKILL.md 0",
    ]);
    remove(".claude/skills");
    put(".claude/skills/z/SKILL.md", skill("z"));
    step("Replace the link by a copy", [`modified .claude/skills/z/SKILL.md ${size("z")}`]);
    remove(".claude/skills");
    link(".claude/skills", "../.agents/skills");
    step("And the copy by a link", [`modified .claude/skills/z/SKILL.md ${-size("z")}`]);
    remove(".claude/skills");
    step("Remove the link", ["removed .claude/skills/z/SKILL.md 0"]);
    link("CLAUDE.md", "AGENTS.md");
    step("Link to nothing yet", []);
    put("AGENTS.md", "Agents.\n");
    step("Give the link a file", ["added AGENTS.md 2", "added CLAUDE.md 0"]);
    remove("CLAUDE.md");
    link("CLAUDE.md", "./AGENTS.md");
    step("Write the same link another way", []);
    remove("CLAUDE.md");
    put("CLAUDE.md", "Agents.\n");
    step("Replace a file link by an equal copy", ["modified CLAUDE.md 2"]);

    const { revisions } = await assertMatchesTrees(repo);
    for (const [index, [message, expected]] of steps.entries())
      assert.deepEqual(changesOf(revisions[index + 1]).sort(), [...expected].sort(), message);
  } finally {
    cleanup();
  }
});

test("moving Claude's skills to .agents and linking back changes no total and makes no text new", async () => {
  const { repo, git, put, link, commit, cleanup } = fixture();
  try {
    for (const name of ["a", "b"]) put(`.claude/skills/${name}/SKILL.md`, skill(name));
    commit("Claude skills");
    mkdirSync(join(repo, ".agents"));
    git("mv", ".claude/skills", ".agents/skills");
    link(".claude/skills", "../.agents/skills");
    commit("Share them");
    const { report, revisions } = await assertMatchesTrees(repo);
    assert.equal(revisions[1].estimatedTokens, revisions[0].estimatedTokens);
    assert.equal(report.revisions[1].lineAge, undefined);
    assert.equal(upFront(revisions[1]).tokens, upFront(revisions[0]).tokens);
    assert.equal(revisions[1].componentCount, 2);
    assert.equal(revisions[1].components.length, 4);
  } finally {
    cleanup();
  }
});

test("resolves the imports of a linked CLAUDE.md from the file it leads to, once", async () => {
  const { repo, put, link, remove, commit, cleanup } = fixture();
  try {
    put("pkg/AGENTS.md", "@guide.md\n");
    put("pkg/guide.md", "The right guide.\n");
    put("guide.md", "A decoy beside the link.\n");
    link("CLAUDE.md", "pkg/AGENTS.md");
    commit("CLAUDE.md links into a folder");
    remove("CLAUDE.md");
    put("CLAUDE.md", "@pkg/CLAUDE.md\n@pkg/AGENTS.md\n");
    link("pkg/CLAUDE.md", "AGENTS.md");
    commit("Import the same file by its own path and by a link");
    const { revisions } = await assertImports(repo);
    assert.deepEqual(
      upFront(revisions[0]).files.map((file) => file.path),
      ["CLAUDE.md", "pkg/guide.md"],
    );
    // The linked path stores what the real file imports, and the decoy is not configuration.
    const [linked] = revisions[0].components;
    assert.deepEqual([linked.path, linked.imports], ["CLAUDE.md", [{ line: 1, target: "pkg/guide.md" }]]);
    assert.ok(!revisions[0].components.some((component) => component.path === "guide.md"));
    const edges = (revision) =>
      importLinks(revision.components).map(({ source, line, target, hop, status }) =>
        [source, line, target, hop, status].join(" "),
      );
    assert.deepEqual(edges(revisions[0]), ["pkg/AGENTS.md 1 pkg/guide.md 1 resolved"]);
    assert.deepEqual(edges(revisions[1]).sort(), [
      "CLAUDE.md 1 pkg/CLAUDE.md 1 resolved",
      "CLAUDE.md 2 pkg/AGENTS.md 1 resolved",
      "pkg/AGENTS.md 1 pkg/guide.md 1 resolved",
    ]);
    const { fileTokens, onDemandTokens } = upFront(revisions[1]);
    assert.equal(fileTokens, revisions[1].estimatedTokens);
    assert.equal(onDemandTokens, 0);
    assert.ok(!revisions[1].components.some((component) => component.path === "guide.md"));
  } finally {
    cleanup();
  }

  /** The tree oracle knows no imports, so here `strata diff` alone checks the history. */
  async function assertImports(root) {
    const report = await analyzeRepository(root);
    const revisions = expandRevisions(report);
    for (const revision of revisions)
      assert.deepEqual(
        compareGitCommits(root, revisions[0].id, revision.id).comparison,
        compareRevisions(revisions[0], revision),
      );
    return { report, revisions };
  }
});

test("follows no link that ends nowhere, at itself, or outside, and ends chains where macOS does", async () => {
  const { repo, put, link, commit, cleanup } = fixture();
  try {
    put("AGENTS.md", "Agents.\n");
    put(".agents/skills/a/SKILL.md", skill("a"));
    link("CLAUDE.md", "missing.md");
    link(".claude/CLAUDE.md", "CLAUDE.md");
    link("one/CLAUDE.md", "../two/CLAUDE.md");
    link("two/CLAUDE.md", "../one/CLAUDE.md");
    link("CLAUDE.local.md", "../../../outside/CLAUDE.md");
    link("abs/CLAUDE.md", "/etc/hosts");
    link(".claude/skills/up", "../..");
    link(".claude/skills/self", ".");
    link("pkg/.claude/skills", "..");
    // The longest chain that is followed, and one link more.
    link("chain/1", "../.agents/skills");
    for (let step = 2; step <= maxSymlinks; step += 1) link(`chain/${step}`, String(step - 1));
    link("long/.claude/skills", `../../chain/${maxSymlinks - 1}`);
    link("longer/.claude/skills", `../../chain/${maxSymlinks}`);
    commit("Links in every wrong shape");
    const report = await analyzeRepository(repo);
    const [revision] = expandRevisions(report);
    assert.deepEqual(linksOf(revision), [
      "long/.claude/skills/a/SKILL.md (long/.claude/skills) -> .agents/skills/a/SKILL.md",
    ]);
    // With no CLAUDE.md to read, Claude Code falls back to AGENTS.md.
    assert.deepEqual(
      upFront(revision).files.map((file) => file.path),
      ["AGENTS.md"],
    );
    assert.deepEqual(compareGitCommits(repo, "HEAD", "HEAD").comparison, compareRevisions(revision, revision));
    assert.ok(!JSON.stringify(report).includes("outside"));
  } finally {
    cleanup();
  }
});

test("--ignore drops a link, a path under it, its target, or a link in the middle", async () => {
  const { repo, put, link, commit, cleanup } = fixture();
  try {
    for (const name of ["a", "b"]) put(`.agents/skills/${name}/SKILL.md`, skill(name));
    link("via", ".agents/skills");
    link(".claude/skills", "../via");
    commit("A linked folder");
    const left = async (pattern) => {
      const { revisions } = { revisions: expandRevisions(await analyzeRepository(repo, { ignore: [pattern] })) };
      const { components } = compareGitCommits(repo, "HEAD", "HEAD", { ignore: [pattern] }).comparison;
      assert.deepEqual(components, []);
      return revisions[0].components.map((component) => component.path);
    };
    const own = [".agents/skills/a/SKILL.md", ".agents/skills/b/SKILL.md"];
    assert.deepEqual(await left(".claude/skills"), own);
    assert.deepEqual(await left(".claude/skills/a/"), [...own, ".claude/skills/b/SKILL.md"]);
    assert.deepEqual(await left(".agents/"), []);
    assert.deepEqual(await left("/via"), own);
    // The diff reads its two trees with the same patterns.
    put("AGENTS.md", "Agents.\n");
    const base = commit("Something else");
    put(".agents/skills/c/SKILL.md", skill("c"));
    commit("Another skill");
    const changed = (pattern) =>
      compareGitCommits(repo, base, "HEAD", { ignore: [pattern] }).comparison.components.map(({ path }) => path);
    assert.deepEqual(changed(".claude/skills/c/"), [".agents/skills/c/SKILL.md"]);
    assert.deepEqual(changed(".agents/"), []);
  } finally {
    cleanup();
  }
});

test("a shareable report aliases links and gives the same totals", async () => {
  const { repo, put, link, commit, cleanup } = fixture();
  try {
    // Names whose aliases sort in another order than they do.
    put(".agents/skills/zebra-secret/SKILL.md", skill("zebra-secret"));
    put("pkg-secret/AGENTS.md", "Nested.\n");
    link(".claude/skills/yak-secret", "../../.agents/skills/zebra-secret");
    link(".claude/skills/a-much-longer-secret", "../../.agents/skills/zebra-secret");
    link("pkg-secret/CLAUDE.md", "AGENTS.md");
    put(".cursor/rules/style.mdc", "Cursor.\n");
    commit("Names to hide");
    const report = await analyzeRepository(repo);
    const shareable = redactReport(report);
    const json = JSON.stringify(shareable);
    assert.ok(!json.includes("secret") && !renderHtml(shareable).includes("secret"));
    const [local] = expandRevisions(report);
    const [shared] = expandRevisions(shareable);
    const paths = new Set(shared.components.map((component) => component.path));
    for (const { path, link } of shared.components) {
      if (!link) continue;
      assert.ok(paths.has(link.target));
      assert.ok(path === link.at || path.startsWith(`${link.at}/`));
    }
    for (const view of views) {
      const figures = ({ estimatedTokens, componentCount, skillListingTokens }) => ({
        estimatedTokens,
        componentCount,
        skillListingTokens,
      });
      assert.deepEqual(figures(viewRevision(shared, view)), figures(viewRevision(local, view)));
    }
    for (const agent of ["claude", "copilot", "cursor"])
      assert.deepEqual(upFrontTotals(upFront(shared, agent)), upFrontTotals(upFront(local, agent)));
  } finally {
    cleanup();
  }
});

test("--precise sends a linked text once and totals it once per provider", async () => {
  const { repo, put, link, commit, cleanup } = fixture();
  try {
    put("AGENTS.md", "Shared.\n");
    const base = commit("Agents");
    link("CLAUDE.md", "AGENTS.md");
    put(".agents/skills/a/SKILL.md", skill("a"));
    link(".claude/skills", "../.agents/skills");
    commit("Links");
    const sent = [];
    const plan = () => {
      const { methods, fetchImpl } = apiPlan(async (_url, init) => {
        sent.push(JSON.parse(init.body).messages[0].content);
        return new Response(JSON.stringify({ input_tokens: 7 }), { status: 200 });
      });
      return { methods: { claude: methods.claude }, fetchImpl };
    };
    const report = await analyzeRepository(repo, { providerPlan: plan() });
    assert.deepEqual(sent.sort(), [skill("a"), "Shared.\n"].sort());
    assert.equal(report.revisions.at(-1).providerTokenTotals.claude, 14);
    sent.length = 0;
    const delta = await compareGitCommitsWithProviders(repo, base, "HEAD", { providerPlan: plan() });
    assert.equal(sent.length, 2);
    const [claude] = delta.providerTotals;
    assert.deepEqual([claude.provider, claude.beforeTokens, claude.afterTokens], ["claude", 7, 14]);
    assert.equal(claude.afterUpFrontTokens, 7 + tokens("a\nUse for a."));
  } finally {
    cleanup();
  }
});

test("shows linked paths beside the counted files in the report and the diff", async () => {
  const { repo, put, link, commit, cleanup } = fixture();
  try {
    put("AGENTS.md", "Shared.\n");
    for (const name of ["a", "b"]) put(`.agents/skills/${name}/SKILL.md`, skill(name));
    const base = commit("Shared files");
    link("CLAUDE.md", "AGENTS.md");
    link(".claude/skills", "../.agents/skills");
    commit("Links for Claude");

    const report = await analyzeRepository(repo);
    const { get } = loadReportUi(renderHtml(report));
    assert.equal(get("components").textContent, "3");
    assert.equal(get("components-linked").textContent, "+ 3 by symlink");
    assert.equal(get("files-total").textContent, "3 + 3 by symlink");
    assert.match(get("skill-count").textContent, /^2 skills \+ 2 by symlink · summaries /);
    const row = get("files").children.find((entry) => entry.children[0].textContent.startsWith("CLAUDE.md"));
    assert.equal(row.children[0].children[0].textContent, " symlink to AGENTS.md");
    const leaves = get("treemap").children.filter((child) => child.className === "treemap-leaf");
    assert.equal(leaves.length, 3);
    const agents = leaves.map((leaf) => leaf.attributes["aria-label"]).find((label) => label.startsWith("AGENTS.md"));
    assert.match(agents, /also at CLAUDE\.md \(symlink\)$/);
    const mapRow = get("config-map").children.find((child) => child.attributes["aria-label"]?.startsWith("CLAUDE.md"));
    assert.match(mapRow.attributes["aria-label"], /^CLAUDE\.md · symlink to AGENTS\.md, counted there/);
    assert.equal(mapRow.children.at(-1).textContent, "—");

    const delta = compareGitCommits(repo, base, "HEAD");
    assert.equal(delta.comparison.deltaTokens, 0);
    assert.equal(delta.comparison.deltaFiles, 0);
    const markdown = renderPullRequestDelta(delta);
    assert.match(
      markdown,
      /through a symlink, each text counted once: \.claude\/skills → \.agents\/skills \(2 added\); CLAUDE\.md → AGENTS\.md \(1 added\)\./,
    );
    assert.match(markdown, /\| CLAUDE\.md \| added \| 0 \(same text as AGENTS\.md\) \|/);
    assert.ok(!markdown.includes("| .claude/skills/a/SKILL.md"));
    assert.match(markdown, /\| Claude Code \| \d+ → \d+ \| \+\d+ \|/);
  } finally {
    cleanup();
  }
});

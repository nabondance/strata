import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import test from "node:test";
import { analyzeRepository } from "../dist/analyze.js";
import { expandRevisions } from "../dist/expand.js";
import { compareGitCommits, compareGitCommitsWithProviders, renderPullRequestDelta } from "../dist/pr-delta.js";
import { localPlan } from "../dist/precise.js";
import { redactReport } from "../dist/privacy.js";
import { viewRevision } from "../dist/provider-view.js";
import { renderHtml } from "../dist/report.js";
import { ruleUpFront } from "../dist/rule-loading.js";
import { upFrontContext } from "../dist/up-front.js";
import { syntheticRepo } from "./synthetic-repo.mjs";

test("reads from rule frontmatter whether a root rule loads at launch", () => {
  const claude = (text) => ruleUpFront(text, "claude");
  const cursor = (text) => ruleUpFront(text, "cursor");

  // Claude Code loads a rule without `paths` at launch; a `paths` string or list scopes it.
  assert.equal(claude("Always.\n"), "listed");
  assert.equal(claude("---\ndescription: ignored\n---\nAlways.\n"), "listed");
  assert.equal(claude('---\npaths: "src/**/*.ts"\n---\n'), null);
  assert.equal(claude("---\npaths: src/**/*.ts, test/**\n---\n"), null);
  assert.equal(claude('---\npaths: ["src/**", "test/**"]  # both\n---\n'), null);
  assert.equal(claude('---\npaths:\n  - "src/**"\n  # tests too\n  - test/**\n---\n'), null);
  // Frontmatter Strata cannot read, or a `paths` value that is empty or not a list, is unresolved.
  assert.equal(claude("---\npaths: [unclosed\n---\n"), "unresolved");
  assert.equal(claude("---\npaths: []\n---\n"), "unresolved");
  assert.equal(claude("---\npaths:\n---\n"), "unresolved");
  assert.equal(claude("---\npaths:\n  src: yes\n---\n"), "unresolved");
  assert.equal(claude("---\npaths: src\n"), "unresolved");
  // Claude Code reads patterns that only say "everything", or nothing, as no scope.
  for (const paths of [
    '"**"',
    "**",
    "/**",
    '"**/**"',
    '"**, /**"',
    '","',
    '["**", "/**"]',
    '[""]',
    '\n  - "**" # all\n  - /**',
    '\n  - ""',
  ]) {
    assert.equal(claude(`---\npaths: ${paths}\n---\n`), "listed", paths);
  }
  for (const paths of [
    '"**/*"',
    '"*"',
    '"**/"',
    '"**/**/**"',
    '"**, src/**"',
    '["**", "src/**"]',
    "[**]",
    "[**/*.ts]",
    '\n  - "**"\n  - src/**',
    // A quoted item with a YAML escape, such as `\b`, is valid.
    '\n  - "\\bsrc/**"',
  ]) {
    assert.equal(claude(`---\npaths: ${paths}\n---\n`), null, paths);
  }
  // The comment is part of the string Claude Code falls back to, so this one is a pattern after all.
  assert.equal(claude("---\npaths: ** # all\n---\n"), "unresolved");
  assert.equal(claude("---\npaths: /** # all\n---\n"), "listed");
  // An unquoted glob in a block list is not YAML, so Claude Code drops the frontmatter, whatever the field.
  for (const item of [
    "**/*.ts",
    "*",
    "{src,lib}/**",
    '{"src",lib}/**',
    "[ab]/**",
    "!src/**",
    "@x/**",
    '"src/**" x',
    '"src/**',
  ]) {
    assert.equal(claude(`---\npaths:\n  - ${item}\n---\n`), "listed", item);
  }
  assert.equal(claude('---\npaths:\n  - "src/**"\n  - **/*.ts\n---\n'), "listed");
  assert.equal(claude("---\nallowed-tools:\n- *.x\npaths: src/**\n---\n"), "listed");
  for (const item of [
    "[src/**]",
    "[src/**, lib/**]",
    "src/** # *",
    '"src/**\n    lib"',
    "src/**\n  - !lib/**",
    "*anchor",
  ]) {
    assert.equal(claude(`---\npaths:\n  - ${item}\n---\n`), null, item);
  }
  for (const field of [
    'tags:\n  - "*.x"',
    "tags:\n  - Use when: x",
    'tags:\n  - "a": b',
    'tags:\n  - {name: "a}b"}',
    "note: |\n  - *.x",
    "globs: *.x",
  ]) {
    assert.equal(claude(`---\n${field}\npaths: src/**\n---\n`), null, field);
  }
  // A quoted value that does not close as one may take `paths` with it.
  for (const text of ['"a" b', '"a', "'it's x'", '"\\d"']) {
    assert.equal(claude(`---\ndescription: ${text}\npaths: src/**\n---\n`), "unresolved", text);
    assert.equal(claude(`---\ndescription: ${text}\npaths: "**"\n---\n`), "listed", text);
    assert.equal(claude(`---\ndescription: ${text}\n---\n`), "listed", text);
  }
  for (const text of ['"a b" # c', '"a\n  b"', "'it''s'", "Use when: x"]) {
    assert.equal(claude(`---\ndescription: ${text}\npaths: src/**\n---\n`), null, text);
  }

  // Cursor applies a rule to every chat only with `alwaysApply: true`.
  assert.equal(cursor("---\nalwaysApply: true\n---\n"), "listed");
  assert.equal(cursor("---\nglobs: src/**\nalwaysApply: false\n---\n"), null);
  assert.equal(cursor("---\ndescription: When asked about tests\n---\n"), null);
  assert.equal(cursor("No frontmatter.\n"), null);
  assert.equal(cursor("---\nalwaysApply: sometimes\n---\n"), "unresolved");
  assert.equal(cursor("---\nalwaysApply: [true]\n---\n"), "unresolved");
});

test("separates what each agent lists up front from what it reads on demand", async () => {
  const { repo, git, put, commit, cleanup } = syntheticRepo("strata-up-front-");
  const estimate = (text) => Math.ceil(Buffer.byteLength(text) / 4);
  try {
    const body = "Steps that load only when the skill runs.\n".repeat(20);
    put("CLAUDE.md", "Root instructions.\n@docs/guide.md\n");
    put("docs/guide.md", "Guide imported at launch.\n");
    put("AGENTS.md", "Shared agent instructions.\n");
    put(".claude/rules/always.md", "A rule with no paths.\n");
    put(".claude/rules/scoped.md", '---\npaths:\n  - "src/**"\n---\nScoped rule.\n');
    put(".claude/rules/broken.md", "---\npaths: [unclosed\n---\nUnreadable rule.\n");
    put("pkg/CLAUDE.md", "Nested instructions.\n");
    put("pkg/.claude/rules/nested.md", "A nested rule.\n");
    put(".claude/skills/review/SKILL.md", `---\nname: review\ndescription: Review a diff\n---\n${body}`);
    put(".claude/commands/ship.md", "Ship it.\n");
    put(".claude/agents/helper.md", "A helper agent.\n");
    put("REVIEW.md", "Review guidance.\n");
    const first = commit("Claude and Codex");
    git("rm", "-q", "CLAUDE.md");
    put("AGENTS.md", "Shared agent instructions.\n@docs/guide.md\n");
    put("AGENTS.override.md", "Codex override.\n");
    commit("AGENTS.md only, with a Codex override");
    put("AGENTS.override.md", "");
    commit("Empty the override");
    put(".cursor/rules/always.mdc", "---\nalwaysApply: true\n---\nCursor always.\n");
    put(".cursor/rules/globbed.mdc", "---\nglobs: src/**\nalwaysApply: false\n---\nGlobbed.\n");
    put(".cursorrules", "Legacy rules.\n");
    put("GEMINI.md", "Gemini root.\n");
    put("pkg/GEMINI.md", "Gemini nested.\n");
    put(".gemini/system.md", "System prompt override.\n");
    put(".github/copilot-instructions.md", "Copilot root.\n");
    put(".github/instructions/ts.instructions.md", "---\napplyTo: '**/*.ts'\n---\nTypeScript.\n");
    const last = commit("Cursor, Gemini CLI, and Copilot");

    const report = await analyzeRepository(repo);
    const label = (path) => report.components.filter((component) => component.path === path).map((c) => c.upFront);
    assert.deepEqual(label("CLAUDE.md"), ["listed"]);
    assert.deepEqual(label(".claude/rules/always.md"), ["listed"]);
    assert.deepEqual(label(".claude/rules/scoped.md"), [undefined]);
    assert.deepEqual(label(".claude/rules/broken.md"), ["unresolved"]);
    assert.deepEqual(label("pkg/CLAUDE.md"), [undefined]);
    assert.deepEqual(label("pkg/.claude/rules/nested.md"), [undefined]);
    assert.deepEqual(label("REVIEW.md"), [undefined]);
    assert.deepEqual(label("docs/guide.md"), [undefined]);
    assert.deepEqual(label(".cursorrules"), ["unresolved"]);
    assert.deepEqual(label(".cursor/rules/always.mdc"), ["listed"]);
    assert.deepEqual(label(".cursor/rules/globbed.mdc"), [undefined]);
    assert.deepEqual(label(".gemini/system.md"), [undefined]);

    const revisions = expandRevisions(report);
    const at = (index, provider) =>
      upFrontContext(revisions[index].components, provider, revisions[index].geminiContextFiles);
    const paths = (context) => context.files.map((component) => component.path).sort();
    const listing = estimate("review\nReview a diff");

    // With a root CLAUDE.md, Claude Code reads it, what it imports, and rules without paths, not AGENTS.md.
    const claude = at(0, "claude");
    assert.deepEqual(paths(claude), [".claude/rules/always.md", "CLAUDE.md", "docs/guide.md"]);
    assert.equal(claude.listingTokens, listing);
    assert.equal(
      claude.fileTokens,
      claude.files.reduce((sum, component) => sum + component.estimatedTokens, 0),
    );
    assert.equal(claude.tokens, claude.fileTokens + listing);
    assert.equal(claude.unresolved, 1);
    // Up-front files and on-demand files partition what the Claude view counts.
    const claudeView = viewRevision(revisions[0], "claude");
    // AGENTS.md is skipped beside CLAUDE.md, so it is in neither figure; the three add up to the view.
    assert.equal(claude.skipped, 1);
    assert.equal(claude.skippedTokens, estimate("Shared agent instructions.\n"));
    assert.equal(claude.fileTokens + claude.onDemandTokens + claude.skippedTokens, claudeView.estimatedTokens);
    assert.ok(claude.onDemandTokens > estimate(body));
    assert.deepEqual(paths(at(0, "codex")), ["AGENTS.md"]);
    assert.equal(at(0, "codex").listingTokens, 0);
    for (const provider of ["copilot", "cursor", "gemini"]) assert.equal(at(0, provider).files.length, 0);

    // Without a root Claude file, Claude Code reads AGENTS.md and expands its imports; a nested CLAUDE.md does not count.
    assert.deepEqual(paths(at(1, "claude")), [".claude/rules/always.md", "AGENTS.md", "docs/guide.md"]);
    // Codex reads a non-empty override instead of AGENTS.md, and AGENTS.md again once the override is empty.
    assert.deepEqual(paths(at(1, "codex")), ["AGENTS.override.md"]);
    assert.equal(at(1, "codex").skipped, 1);
    assert.equal(at(1, "claude").skipped, 0);
    assert.deepEqual(paths(at(2, "codex")), ["AGENTS.md", "AGENTS.override.md"]);
    assert.equal(at(2, "codex").fileTokens, estimate("Shared agent instructions.\n@docs/guide.md\n"));

    const cursor = at(3, "cursor");
    assert.deepEqual(paths(cursor), [".cursor/rules/always.mdc", "AGENTS.md"]);
    assert.equal(cursor.unresolved, 1);
    assert.equal(cursor.listingTokens, listing);
    assert.deepEqual(paths(at(3, "gemini")), ["GEMINI.md"]);
    // Copilot reads Claude's rules with its own rules, so they are on demand for it and not unresolved.
    const copilot = at(3, "copilot");
    assert.deepEqual(paths(copilot), [".github/copilot-instructions.md", "AGENTS.md", "GEMINI.md"]);
    assert.equal(copilot.unresolved, 0);
    assert.equal(copilot.listingTokens, listing);

    // Labels, not paths, decide, so a shareable report gives the same totals.
    const shareable = expandRevisions(redactReport(report)).at(-1);
    for (const provider of ["claude", "codex", "copilot", "cursor", "gemini"]) {
      const { files, ...totals } = upFrontContext(shareable.components, provider, shareable.geminiContextFiles);
      const { files: localFiles, ...local } = at(3, provider);
      assert.deepEqual(totals, local);
      assert.equal(files.length, localFiles.length);
    }

    const html = renderHtml(report);
    assert.match(html, /<h2>At session start<\/h2>/);
    assert.match(html, /const upFrontContext = function upFrontContext\(/);
    assert.doesNotMatch(html, /Root instructions\.|Guide imported/);

    const delta = compareGitCommits(repo, first, last);
    const entry = (provider) => delta.upFront.find((item) => item.provider === provider);
    assert.deepEqual(
      delta.upFront.map(({ provider }) => provider),
      ["claude", "codex", "copilot", "cursor", "gemini"],
    );
    assert.equal(entry("claude").before.tokens, claude.tokens);
    assert.equal(entry("claude").after.tokens, at(3, "claude").tokens);
    assert.equal(entry("cursor").before.tokens, 0);
    assert.equal(entry("cursor").after.unresolved, 1);
    assert.equal(entry("codex").deltaTokens, at(3, "codex").tokens - at(0, "codex").tokens);
    const markdown = renderPullRequestDelta(delta);
    assert.match(markdown, /\| Agent \| At start \| Δ at start \| When needed \| Δ when needed \|/);
    assert.match(markdown, new RegExp(`\\| Cursor \\| 0 → ${cursor.tokens} \\| \\+${cursor.tokens} \\|`));
    assert.match(markdown, /Maybe read at start, counted as when needed: Claude Code 1 → 1, Cursor 0 → 1/);
    assert.match(renderPullRequestDelta(compareGitCommits(repo, last, last)), /only when needed: unchanged\./);

    const cli = spawnSync(
      process.execPath,
      [resolve("dist/cli.js"), "analyze", repo, "--format", "json", "--output", "-"],
      {
        encoding: "utf8",
      },
    );
    assert.equal(cli.status, 0, cli.stderr);
    assert.match(
      cli.stderr,
      new RegExp(
        `At session start: Claude Code ${at(3, "claude").tokens} tokens \\(${at(3, "claude").onDemandTokens} more when needed\\), Codex `,
      ),
    );
    assert.match(cli.stderr, /2 rules Strata could not read are counted as when needed\./);
  } finally {
    cleanup();
  }
});

test("follows Claude imports up front and skips AGENTS.md beside any root Claude file", async () => {
  const { repo, git, put, commit, cleanup } = syntheticRepo("strata-up-front-imports-");
  try {
    put("AGENTS.md", "Shared.\n");
    put("CLAUDE.local.md", "Personal notes.\n");
    commit("A local Claude file alone");
    git("rm", "-q", "CLAUDE.local.md");
    put(".claude/CLAUDE.md", "@../AGENTS.md\n@../GEMINI.md\n");
    put("GEMINI.md", "Gemini context.\n");
    commit("Import AGENTS.md and GEMINI.md");

    const revisions = expandRevisions(await analyzeRepository(repo));
    const at = (index) => upFrontContext(revisions[index].components, "claude", revisions[index].geminiContextFiles);
    const paths = (context) => context.files.map((component) => component.path).sort();
    // CLAUDE.local.md counts as a root Claude file, so AGENTS.md is skipped.
    assert.deepEqual(paths(at(0)), ["CLAUDE.local.md"]);
    assert.equal(at(0).skipped, 1);
    // An imported AGENTS.md is up front through the import; so is GEMINI.md, which Claude does not otherwise read.
    assert.deepEqual(paths(at(1)), [".claude/CLAUDE.md", "AGENTS.md", "GEMINI.md"]);
    assert.equal(at(1).skipped, 0);
    assert.equal(at(1).onDemandTokens, 0);
  } finally {
    cleanup();
  }
});

test("splits what Claude Code loads at launch from what it loads for work in a folder", async () => {
  const { repo, put, commit, cleanup } = syntheticRepo("strata-up-front-launch-");
  const skill = (name) => `---\nname: ${name}\ndescription: The ${name} skill\n---\nBody.\n`;
  const estimate = (text) => Math.ceil(Buffer.byteLength(text) / 4);
  try {
    put("CLAUDE.md", "");
    put("AGENTS.md", "Shared.\n");
    put(".claude/AGENTS.md", "Shared, in the Claude folder.\n@notes.md\n");
    put(".claude/notes.md", "Notes.\n");
    put(".claude/skills/root/SKILL.md", skill("root"));
    put("pkg/.claude/skills/nested/SKILL.md", skill("nested"));
    put("pkg/.claude/skills/broken/SKILL.md", "---\ndescription: [unread]\n---\nBody.\n");
    put(".cursorignore", "dist\n");
    const first = commit("An empty CLAUDE.md, .claude/AGENTS.md, and a nested skill folder");
    const scoped = (text) => `---\npaths: src/**\n---\n${text}`;
    put("CLAUDE.md", "Root.\n");
    put(".claude/rules/always.md", "@../../docs/always.md\n@other.md\n");
    put(".claude/rules/scoped.md", scoped("@../../docs/scoped.md\n"));
    put(".claude/rules/other.md", scoped("@../../docs/other.md\n"));
    put("pkg/.claude/rules/nested.md", "@../../../docs/nested.md\n");
    for (const name of ["always", "scoped", "other", "nested"]) put(`docs/${name}.md`, `Imported by ${name}.\n`);
    const second = commit("Rules that import");
    put("CLAUDE.md", "@.claude/rules/scoped.md\n");
    put(".claude/rules/always.md", "@../../AGENTS.md\n");
    commit("Import a scoped rule from CLAUDE.md and AGENTS.md from a rule");
    put("CLAUDE.md", "Root.\n");
    put("CLAUDE.local.md", "@.claude/rules/scoped.md\n");
    commit("Import a scoped rule from CLAUDE.local.md");

    const report = await analyzeRepository(repo);
    const revisions = expandRevisions(report);
    const at = (index, provider) => upFrontContext(revisions[index].components, provider);
    const paths = (context) => context.files.map((component) => component.path).sort();
    const listing = (name) => estimate(`${name}\nThe ${name} skill`);

    // An empty root Claude file does not hide AGENTS.md, and Claude Code reads .claude/AGENTS.md with it.
    const launch = at(0, "claude");
    assert.deepEqual(paths(launch), [".claude/AGENTS.md", ".claude/notes.md", "AGENTS.md", "CLAUDE.md"]);
    assert.equal(launch.skipped, 0);
    // Claude Code lists the skills of a nested .claude/skills later; an unreadable one there leaves nothing out.
    assert.equal(launch.listingTokens, listing("root"));
    assert.equal(launch.listingUnresolved, 0);
    assert.ok(launch.onDemandTokens >= estimate(skill("nested")));
    // Other tools keep .claude/AGENTS.md on demand, and their listings are not split by folder.
    assert.deepEqual(paths(at(0, "codex")), ["AGENTS.md"]);
    assert.ok(at(0, "codex").onDemandTokens > 0);
    assert.deepEqual(paths(at(0, "cursor")), ["AGENTS.md"]);
    assert.equal(at(0, "cursor").listingTokens, listing("root") + listing("nested"));
    assert.equal(at(0, "cursor").listingUnresolved, 1);

    // A root rule's imports load at launch, a path-scoped rule's too, but no path-scoped rule does; a
    // nested rule's imports wait for work in its folder.
    const rules = at(1, "claude");
    assert.deepEqual(paths(rules), [
      ".claude/rules/always.md",
      "CLAUDE.md",
      "docs/always.md",
      "docs/other.md",
      "docs/scoped.md",
    ]);
    assert.ok(revisions[1].components.some(({ path, imported }) => path === "docs/nested.md" && imported));
    // Both AGENTS.md files are skipped beside a CLAUDE.md with text.
    assert.equal(rules.skipped, 2);
    assert.equal(
      rules.fileTokens + rules.onDemandTokens + rules.skippedTokens,
      viewRevision(revisions[1], "claude").estimatedTokens,
    );
    // An import from an instruction file does load a path-scoped rule, and one from a rule loads AGENTS.md.
    assert.deepEqual(paths(at(2, "claude")), [
      ".claude/rules/always.md",
      ".claude/rules/scoped.md",
      "AGENTS.md",
      "CLAUDE.md",
      "docs/other.md",
      "docs/scoped.md",
    ]);
    assert.equal(at(2, "claude").skipped, 1);
    // Claude Code opens CLAUDE.local.md after the rules, so its import does not load a path-scoped one.
    assert.deepEqual(paths(at(3, "claude")), [
      ".claude/rules/always.md",
      "AGENTS.md",
      "CLAUDE.local.md",
      "CLAUDE.md",
      "docs/other.md",
      "docs/scoped.md",
    ]);

    // The folder names this reads are ones a shareable report keeps.
    const shareable = expandRevisions(redactReport(report));
    for (const index of revisions.keys()) {
      const { files, ...totals } = upFrontContext(shareable[index].components, "claude");
      const { files: localFiles, ...local } = at(index, "claude");
      assert.deepEqual(totals, local);
      assert.equal(files.length, localFiles.length);
    }
    const claude = compareGitCommits(repo, first, second).upFront.find(({ provider }) => provider === "claude");
    assert.equal(claude.before.tokens, launch.tokens);
    assert.equal(claude.after.tokens, rules.tokens);
  } finally {
    cleanup();
  }
});

test("counts the same imported files in analyze and diff when a rule meets a chain at the hop limit", async () => {
  const { repo, put, commit, cleanup } = syntheticRepo("strata-up-front-hops-");
  try {
    put("README.md", "Base.\n");
    const base = commit("No configuration");
    // Claude Code opens CLAUDE.md first, so d.md is four hops out and its import is not followed.
    put("CLAUDE.md", "@docs/a.md\n");
    put("docs/a.md", "@b.md\n");
    put("docs/b.md", "@c.md\n");
    put("docs/c.md", "@d.md\n");
    put("docs/d.md", "@e.md\n");
    put("docs/e.md", "Past the limit.\n");
    put(".claude/rules/rule.md", "@../../docs/d.md\n");
    const head = commit("A rule imports the last file of a CLAUDE.md chain");

    const report = await analyzeRepository(repo);
    const { components } = expandRevisions(report).at(-1);
    assert.ok(components.some(({ path }) => path === "docs/d.md"));
    assert.ok(!components.some(({ path }) => path === "docs/e.md"));
    const { files, ...totals } = upFrontContext(components, "claude");
    const { after } = compareGitCommits(repo, base, head).upFront.find(({ provider }) => provider === "claude");
    assert.deepEqual({ provider: "claude", ...after }, { ...totals, fileCount: files.length });
  } finally {
    cleanup();
  }
});

test("counts a Claude rule up front whatever its name, and one whose paths do not scope it", async () => {
  const { repo, git, put, commit, cleanup } = syntheticRepo("strata-up-front-rules-");
  try {
    put("CLAUDE.md", "Root.\n");
    put(".claude/rules/api.md", '---\npaths:\n  - "src/**/*.ts"\n---\nAPI rule.\n');
    commit("A scoped rule");
    put(".claude/rules/api.md", "---\npaths:\n  - src/**/*.ts\n  - **/*.tsx\n---\nAPI rule.\n");
    put(".claude/rules/all.md", '---\npaths: "**"\n---\nEverywhere.\n');
    commit("Forget the quotes");
    put(".claude/rules/api.md", '---\ndescription: "API" rule\npaths: src/**\n---\nAPI rule.\n');
    git("rm", "-q", ".claude/rules/all.md");
    commit("Break a quoted description");
    git("rm", "-q", ".claude/rules/api.md");
    put(".claude/rules/CLAUDE.md", "Rule one.\n@../../docs/guide.md\n");
    put("docs/guide.md", "Guide.\n");
    put(".claude/rules/CLAUDE.local.md", "Rule two.\n");
    put(".claude/rules/team/AGENTS.md", "Rule three.\n");
    put(".claude/rules/AGENTS.md", '---\npaths: "src/**"\n---\nRule four.\n');
    put(".claude/rules/REVIEW.md", "Rule five.\n");
    put(".claude/rules/AGENTS.override.md", "Rule six.\n");
    put("pkg/.claude/rules/CLAUDE.md", "Nested rule.\n");
    put(".cursorrules", "Legacy rules.\n");
    put(".github/copilot-instructions.md", "Copilot root.\n");
    commit("Name rules like instruction files");

    const revisions = expandRevisions(await analyzeRepository(repo));
    const at = (index, provider = "claude") => upFrontContext(revisions[index].components, provider);
    const paths = (components) => components.map((component) => component.path).sort();
    assert.deepEqual(paths(at(0).files), ["CLAUDE.md"]);
    assert.deepEqual(paths(at(1).files), [".claude/rules/all.md", ".claude/rules/api.md", "CLAUDE.md"]);
    assert.equal(at(1).unresolved, 0);
    assert.deepEqual(paths(at(2).files), ["CLAUDE.md"]);
    assert.equal(at(2).unresolved, 1);

    // The scoped AGENTS.md and the nested rule load on demand; an import in a rule is still followed.
    assert.deepEqual(paths(at(3).files), [
      ".claude/rules/AGENTS.override.md",
      ".claude/rules/CLAUDE.local.md",
      ".claude/rules/CLAUDE.md",
      ".claude/rules/REVIEW.md",
      ".claude/rules/team/AGENTS.md",
      "CLAUDE.md",
      "docs/guide.md",
    ]);
    assert.equal(at(3).skipped, 0);
    const rules = revisions[3].components.filter((component) => component.path.includes(".claude/rules/"));
    assert.ok(rules.every(({ provider, category }) => provider === "claude" && category === "rules"));

    // Codex and Cursor keep the files they read by name; Copilot reads the folder. None has them up front.
    const rulesReadBy = (provider) =>
      paths(viewRevision(revisions[3], provider).components).filter((path) => path.startsWith(".claude/rules/"));
    const agents = [".claude/rules/AGENTS.md", ".claude/rules/team/AGENTS.md"];
    assert.deepEqual(rulesReadBy("codex"), [".claude/rules/AGENTS.md", ".claude/rules/AGENTS.override.md", agents[1]]);
    assert.deepEqual(rulesReadBy("cursor"), agents);
    assert.equal(rulesReadBy("copilot").length, 6);
    // The rules Codex reads are still counted with its own encoding, in `diff` as in `analyze`.
    const counts = await analyzeRepository(repo, { providerPlan: localPlan() });
    const codexCounted = counts.components.filter((component) => component.providerTokenCounts?.codex);
    assert.deepEqual(paths(codexCounted), rulesReadBy("codex"));
    const delta = await compareGitCommitsWithProviders(repo, "HEAD~1", "HEAD", { providerPlan: localPlan() });
    const { afterTokens } = delta.providerTotals.find(({ provider }) => provider === "codex");
    assert.ok(afterTokens > 0);
    assert.equal(afterTokens, counts.revisions.at(-1).providerTokenTotals.codex);
    assert.deepEqual(paths(at(3, "codex").files), []);
    assert.deepEqual(paths(at(3, "cursor").files), []);
    assert.deepEqual(paths(at(3, "copilot").files), [".github/copilot-instructions.md", "CLAUDE.md"]);
  } finally {
    cleanup();
  }
});

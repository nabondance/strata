import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import test from "node:test";
import { analyzeRepository } from "../dist/analyze.js";
import { compareRevisions } from "../dist/compare.js";
import { expandRevisions } from "../dist/expand.js";
import { compareGitCommits, renderPullRequestDelta } from "../dist/pr-delta.js";
import { redactReport } from "../dist/privacy.js";
import { viewRevision } from "../dist/provider-view.js";
import { renderHtml } from "../dist/report.js";
import { listingText, readFrontmatter } from "../dist/skill-listing.js";
import { upFrontContext } from "../dist/up-front.js";
import { loadReportUi } from "./report-ui.mjs";
import { syntheticRepo } from "./synthetic-repo.mjs";

test("reads the listed name and description from the frontmatter subset", () => {
  const claude = (text, directory = "skill") => listingText(text, "claude", directory);
  const codex = (text) => listingText(text, "shared", "skill");

  assert.equal(
    claude("---\nname: review\ndescription: Review a diff\n---\nBody.\n", "review"),
    "review\nReview a diff",
  );
  // Claude Code defaults the description to the first body line, without its heading marks.
  assert.equal(claude("\n# Review\n\nReview carefully.\n", "code-review"), "code-review\nReview");
  assert.equal(claude("#NoSpace\n"), "skill\n#NoSpace");
  assert.equal(claude('---\ndescription: "# Kept"\n---\n'), "skill\n# Kept");
  assert.equal(claude(`## ${"a".repeat(100)}\n`), `skill\n${"a".repeat(100)}`);
  assert.equal(claude(`---\nwhen_to_use: Often\n---\n${"a".repeat(101)}\n`), `skill\n${"a".repeat(97)}... - Often`);
  assert.equal(claude("---\ndescription: Only a description\n---\n", "lint"), "lint\nOnly a description");
  assert.equal(claude("---\nallowed-tools: Read\n---\n\n", "empty"), "empty\nSkill");
  // It lists the directory name first, and a different declared name only when it has no other punctuation.
  assert.equal(claude("---\nname: lint:ci\ndescription: Lint\n---\n", "lint"), "lint (lint:ci)\nLint");
  assert.equal(claude("---\nname: Lint the code\ndescription: Lint\n---\n", "lint"), "lint\nLint");
  assert.equal(
    claude("---\ndescription: Deploy\nwhen_to_use: When asked to ship\n---\n"),
    "skill\nDeploy - When asked to ship",
  );
  assert.equal(claude(`---\ndescription: ${"a".repeat(1600)}\n---\n`), `skill\n${"a".repeat(1535)}…`);
  assert.equal(claude(`---\ndescription: a${"😀".repeat(1000)}\n---\n`), `skill\na${"😀".repeat(767)}…`);
  for (const value of ["true", "yes", "On", '"1"']) {
    assert.equal(claude(`---\ndescription: Deploy\ndisable-model-invocation: ${value}\n---\n`), "");
  }
  for (const value of ["false", "no", "y"]) {
    assert.equal(claude(`---\ndescription: Deploy\ndisable-model-invocation: ${value}\n---\n`), "skill\nDeploy");
  }

  // Plain, quoted, and block scalars, with comments and other fields around them.
  assert.equal(
    claude(
      "---\r\nname: 'it''s'   # quoted\r\nallowed-tools: [Read, Grep]\r\nmetadata:\r\n  owner: docs\r\ndescription: >-\r\n  Folded text\r\n  over lines.\r\n\r\n  Second paragraph.\r\n---\r\n",
    ),
    "skill\nFolded text over lines.\nSecond paragraph.",
  );
  assert.equal(claude('---\ndescription: "Tab\\tand \\u00e9"\n---\n'), "skill\nTab\tand é");
  assert.equal(claude("---\ndescription: |\n  Line one\n  Line two\n---\n"), "skill\nLine one\nLine two");
  assert.equal(claude("---\ndescription:\n  Plain over\n  two lines\n---\n"), "skill\nPlain over two lines");
  assert.equal(claude("---\nhooks:\n- matcher: Bash\ndescription: After a list\n---\n"), "skill\nAfter a list");

  // Values Strata does not read are unresolved rather than guessed.
  assert.equal(claude("---\ndescription: [a, b]\n---\n"), null);
  assert.equal(claude('---\ndescription: "spans\n  two lines"\n---\n'), null);
  assert.equal(claude("---\nname: a\nname: b\n---\n"), null);
  assert.equal(claude("---\ndescription: never closed\n"), null);
  assert.equal(readFrontmatter("---\n  indented: key\n---\n"), null);
  // An escape past the last code point, or value text after a comment line, is not readable YAML.
  assert.equal(claude('---\ndescription: "\\UFFFFFFFF"\n---\n'), null);
  assert.equal(claude('---\ndescription: "\\U0001F600"\n---\n'), "skill\n😀");
  assert.equal(claude("---\ndescription: first\n  # note\n  second\n---\n"), null);
  assert.equal(claude("---\ndescription: first\n  # trailing note\nname: n\n---\n"), "skill (n)\nfirst");

  // Claude Code keeps a one-line value holding `: ` as written, unless another line breaks the YAML too.
  const triggers = "description: Triggers: lint, test";
  assert.equal(claude(`---\n${triggers}\nallowed-tools: [Read, Grep]\n---\n`), "skill\nTriggers: lint, test");
  assert.equal(
    claude(`---\n${triggers}\nwhen_to_use: After: a fix\n---\n`),
    "skill\nTriggers: lint, test - After: a fix",
  );
  assert.equal(claude(`---\n${triggers}\ndisable-model-invocation: true\n---\n`), "");
  assert.equal(claude(`---\n${triggers}\n  and more\n---\n`), null);
  assert.equal(claude(`---\n${triggers}\nlicense: "MIT" x\n---\n`), null);
  assert.equal(claude(`---\n${triggers}\nlicense: |\n  MIT\n---\n`), null);
  assert.equal(claude(`---\n${triggers} # note\n---\n`), null);
  assert.equal(claude("---\ndescription : Triggers: lint, test\n---\n"), null);

  // Codex and Gemini CLI require both fields and ignore Claude-only ones.
  assert.equal(codex("---\nname: release\ndescription: Ship it\nwhen_to_use: Always\n---\n"), "release\nShip it");
  assert.equal(codex("---\nname: release\n---\nShip it.\n"), null);
  assert.equal(codex("Ship it.\n"), null);
  assert.equal(codex("---\nname: r\ndescription: Triggers: lint\n---\n"), null);
  assert.equal(
    listingText("---\nname: r\ndescription: d\ndisable-model-invocation: yes\n---\n", "cursor", "skill"),
    "r\nd",
  );
  assert.equal(codex("---\nname: r\ndescription: d\ndisable-model-invocation: true\n---\n"), "r\nd");
});

test("measures each manifest's listing separately from its stored tokens", async () => {
  const { repo, git, put, commit, cleanup } = syntheticRepo("strata-listing-");
  const estimate = (text) => Math.ceil(Buffer.byteLength(text) / 4);
  try {
    const body = "Long instructions that only load when the skill runs.\n".repeat(20);
    put(".claude/skills/review/SKILL.md", `Review this project carefully.\n${body}`);
    put(".claude/skills/deploy/SKILL.md", `---\ndescription: Deploy\ndisable-model-invocation: true\n---\n${body}`);
    put(".claude/skills/broken/SKILL.md", `---\ndescription: [one, two]\n---\n${body}`);
    put(".claude/skills/review/references/guide.md", "Reference.\n");
    put(".agents/skills/release/SKILL.md", `---\nname: release\ndescription: |\n  Prepare a release.\n---\n${body}`);
    put(".agents/skills/nameless/SKILL.md", `---\ndescription: No name\n---\n${body}`);
    put(".gemini/skills/latin/SKILL.md", Buffer.from([0x2d, 0x2d, 0x2d, 0x0a, 0xff, 0x0a]));
    put("CLAUDE.md", "Project instructions.\n");
    const added = commit("Add skills");
    git("mv", ".claude/skills/review", ".claude/skills/code-review");
    const renamed = commit("Rename a skill");

    const report = await analyzeRepository(repo);
    assert.equal(report.schemaVersion, 24);
    const listing = (path) => report.components.find((component) => component.path === path)?.skill?.listing;
    const reviewListing = {
      status: "listed",
      tokens: estimate("review\nReview this project carefully."),
      characters: "- review: Review this project carefully.\n".length,
    };
    assert.deepEqual(listing(".claude/skills/review/SKILL.md"), reviewListing);
    // The skill is listed by its directory name, so a rename changes the listing but not the file.
    assert.deepEqual(listing(".claude/skills/code-review/SKILL.md"), {
      status: "listed",
      tokens: estimate("code-review\nReview this project carefully."),
      characters: "- code-review: Review this project carefully.\n".length,
    });
    assert.deepEqual(listing(".claude/skills/deploy/SKILL.md"), { status: "hidden", tokens: 0 });
    assert.deepEqual(listing(".claude/skills/broken/SKILL.md"), { status: "unresolved", tokens: null });
    assert.deepEqual(listing(".agents/skills/release/SKILL.md"), {
      status: "listed",
      tokens: estimate("release\nPrepare a release."),
    });
    assert.deepEqual(listing(".agents/skills/nameless/SKILL.md"), { status: "unresolved", tokens: null });
    assert.deepEqual(listing(".gemini/skills/latin/SKILL.md"), { status: "unresolved", tokens: null });
    assert.equal(listing(".claude/skills/review/references/guide.md"), undefined);
    assert.equal(report.components.find((component) => component.path === "CLAUDE.md").skill, undefined);

    const revisions = expandRevisions(report);
    const latest = revisions.at(-1);
    const listed = latest.components.reduce((sum, component) => sum + (component.skill?.listing?.tokens ?? 0), 0);
    assert.equal(latest.skillListingTokens, listed);
    // The broken, nameless, and non-UTF-8 manifests are unresolved and counted apart.
    assert.equal(latest.skillListingUnresolved, 3);
    assert.equal(revisions[0].skillListingTokens, listed - 1);
    // The listing is never added to the category total.
    assert.equal(
      latest.categoryTotals.skills.estimatedTokens,
      latest.components
        .filter((component) => component.category === "skills")
        .reduce((sum, component) => sum + (component.estimatedTokens ?? 0), 0),
    );
    assert.ok(latest.skillListingTokens * 10 < latest.categoryTotals.skills.estimatedTokens);
    const group = latest.skillGroups.find((entry) => entry.root === ".claude/skills/code-review");
    assert.deepEqual(group.listing, listing(".claude/skills/code-review/SKILL.md"));
    assert.equal(group.resourceCount, 1);

    const claudeView = viewRevision(latest, "claude", revisions.at(-2), report.components);
    assert.equal(claudeView.skillListingTokens, listing(".claude/skills/code-review/SKILL.md").tokens);
    assert.equal(claudeView.skillListingUnresolved, 1);
    const codexView = viewRevision(latest, "codex", revisions.at(-2), report.components);
    assert.equal(codexView.skillListingTokens, listing(".agents/skills/release/SKILL.md").tokens);
    assert.equal(codexView.skillListingUnresolved, 1);

    // Aliased paths sort differently, so the listings are compared in any order.
    const listings = (subject) =>
      subject.components
        .flatMap((component) => (component.skill?.listing ? [JSON.stringify(component.skill.listing)] : []))
        .sort();
    assert.deepEqual(listings(redactReport(report)), listings(report));
    assert.doesNotMatch(JSON.stringify(report), /Review this project|Prepare a release/);

    const html = renderHtml(report);
    assert.match(html, />Summary<\/th>/);
    assert.doesNotMatch(html, /Review this project|Prepare a release/);

    // The HTML comparison and `strata diff` share one comparison, listings included.
    const compared = compareRevisions(revisions[0], latest);
    assert.deepEqual(compared.skillListing, {
      beforeTokens: revisions[0].skillListingTokens,
      afterTokens: latest.skillListingTokens,
      deltaTokens: 1,
      beforeManifests: 6,
      afterManifests: 6,
      beforeUnresolved: 3,
      afterUnresolved: 3,
    });
    assert.deepEqual(
      compared.components.map(({ path, listing }) => [path, listing]),
      [
        [
          ".claude/skills/code-review/SKILL.md",
          { before: null, after: listing(".claude/skills/code-review/SKILL.md"), deltaTokens: 11 },
        ],
        [".claude/skills/review/SKILL.md", { before: reviewListing, after: null, deltaTokens: -10 }],
        [".claude/skills/code-review/references/guide.md", undefined],
        [".claude/skills/review/references/guide.md", undefined],
      ],
    );

    put(
      ".agents/skills/release/SKILL.md",
      `---\nname: release\ndescription: |\n  Prepare and tag a release.\n---\n${body}`,
    );
    put(".claude/skills/broken/SKILL.md", `---\ndescription: Fixed\n---\n${body}`);
    const edited = commit("Edit two descriptions");
    const delta = compareGitCommits(repo, renamed, edited);
    assert.equal(delta.schemaVersion, 17);
    assert.deepEqual(delta.comparison.skillListing, {
      beforeTokens: latest.skillListingTokens,
      afterTokens:
        latest.skillListingTokens -
        estimate("release\nPrepare a release.") +
        estimate("release\nPrepare and tag a release.") +
        estimate("broken\nFixed"),
      deltaTokens: delta.comparison.skillListing.afterTokens - latest.skillListingTokens,
      beforeManifests: 6,
      afterManifests: 6,
      beforeUnresolved: 3,
      afterUnresolved: 2,
    });
    const markdown = renderPullRequestDelta(delta);
    assert.match(
      markdown,
      /Skill listings, the names and descriptions an agent keeps in context before a skill is used: \*\*\+\d+\*\* tokens \(\d+ → \d+\), measured separately from the stored text above; do not add them\. Manifests with unreadable frontmatter, not counted: 3 → 2\./,
    );
    assert.match(markdown, /\| File \| Change \| Δ tokens \| Δ listed \|/);
    assert.match(markdown, /\| \.agents\/skills\/release\/SKILL\.md \| edited \| \+\d+ \| \+2 \|/);
    assert.match(markdown, /\| \.claude\/skills\/broken\/SKILL\.md \| edited \| -?\d+ \| unresolved → 3 \|/);
    // Without a changed manifest the file table has no listing column, but the listing total stays.
    const unchanged = renderPullRequestDelta(compareGitCommits(repo, added, added));
    assert.doesNotMatch(unchanged, /Δ listed/);
    assert.match(unchanged, /Skill listings, .*\*\*0\*\* tokens/);

    // The command line names the listed total beside the stored one and counts unreadable manifests apart.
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
      /Skills: \d+ tokens of names and descriptions, \d+ in the skill files\. 2 manifests have frontmatter Strata could not read and are not counted\./,
    );
  } finally {
    cleanup();
  }
});

test("counts the skill listings Claude Code can fit in its budget at session start", async () => {
  const { repo, put, commit, cleanup } = syntheticRepo("strata-listing-budget-");
  const add = (from, to) => {
    for (let index = from; index < to; index += 1) {
      const description = `Use <x> ${"y".repeat(392)}`;
      put(`.claude/skills/s${100 + index}/SKILL.md`, `---\ndescription: ${description}\n---\nBody.\n`);
    }
  };
  try {
    // Each entry takes 415 characters, `<` and `>` escaped, so 57 fit in 23,700.
    put(".cursorignore", "dist\n");
    add(0, 57);
    const base = commit("Skills that fit");
    add(57, 120);
    const head = commit("More skills than fit");

    const report = await analyzeRepository(repo);
    const [fits, over] = expandRevisions(report);
    const manifest = fits.components.find((component) => component.skill);
    assert.deepEqual(manifest.skill.listing, { status: "listed", tokens: 102, characters: 415 });
    const within = upFrontContext(fits.components, "claude");
    assert.equal(within.listingTokens, 57 * 102);
    assert.equal(within.listingFullTokens, 57 * 102);
    const claude = upFrontContext(over.components, "claude");
    assert.equal(claude.listingFullTokens, 120 * 102);
    assert.equal(claude.listingTokens, Math.round((23_700 / 415) * 102));
    assert.equal(claude.tokens, claude.listingTokens);
    // The listings themselves are not cut, and neither is what another tool lists of the same skills.
    assert.equal(over.skillListingTokens, 120 * 102);
    assert.equal(upFrontContext(over.components, "cursor").listingTokens, 120 * 102);
    // Aliases change the order of the skills, not the figure.
    const shared = expandRevisions(redactReport(report)).at(-1);
    assert.equal(upFrontContext(shared.components, "claude").listingTokens, claude.listingTokens);

    const delta = compareGitCommits(repo, base, head);
    const { before, after } = delta.upFront.find(({ provider }) => provider === "claude");
    assert.deepEqual([before.listingTokens, after.listingTokens], [within.listingTokens, claude.listingTokens]);
    const note = `Claude Code drops skill descriptions to fit its listing budget: about ${within.tokens} → ${claude.tokens} of ${within.tokens} → ${120 * 102} tokens are counted.`;
    assert.ok(renderPullRequestDelta(delta).includes(note));
    const cli = spawnSync(process.execPath, [resolve("dist/cli.js"), "analyze", repo, "-o", "-", "-f", "json"], {
      encoding: "utf8",
    });
    assert.match(cli.stderr, /Claude Code drops skill descriptions .*: about 5825 of 12240 tokens are counted\./);
    const panelNote = loadReportUi(renderHtml(report)).get("upfront-note").textContent;
    assert.match(panelNote, /drops skill descriptions .*: about 5,825 of 12,240 tokens/);
  } finally {
    cleanup();
  }
});

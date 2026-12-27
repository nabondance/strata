import assert from "node:assert/strict";
import test from "node:test";
import {
  importPaths,
  maxImportHops,
  pathShaped,
  readImports,
  resolveImport,
  symlinkDestination,
} from "../dist/claude-imports.js";
import { importLinks } from "../dist/import-links.js";

test("a path-shaped import holds a slash or ends with a known file extension", () => {
  for (const path of ["mastra/server", "internal/test-utils/setup", "notes.md", "a.TXT", "x.mdc", ".claude/"]) {
    assert.equal(pathShaped(path), true, path);
  }
  for (const path of ["alice", "here", "john.doe", "README", "e2"]) assert.equal(pathShaped(path), false, path);
  // Only the targets of path-shaped imports are collected; the importing file's folder does not count.
  const shaped = new Set();
  readImports("Ask @alice or email @john.doe about @mastra/server and @notes.md.\n", "packages/CLAUDE.md", shaped);
  assert.deepEqual([...shaped], ["packages/mastra/server", "packages/notes.md"]);
});

test("reads @path imports where Claude Code does, outside code and comments", () => {
  const text = [
    "@AGENTS.md",
    "See @README for an overview and @package.json for scripts.",
    "- API conventions @Design\\ Docs/api-conventions.md",
    "- git workflow @docs/git.md#branches, and @./local.md",
    'Mail someone@example.com, or quote "@quoted.md", or write @@twice or @#heading.',
    "Keep `@literal.md` literal, but `code`@after-span.md imports.",
    "``a ` @inside-double.md``",
    "```md",
    "@fenced.md",
    "```",
    "~~~",
    "@tilde-fenced.md",
    "~~~~",
    "<!-- @commented.md",
    "still a comment @commented-too.md -->@after-comment.md",
    "An unmatched ` backtick leaves @open-tick.md as text.",
    "@~/.claude/personal.md and @/etc/absolute.md",
  ].join("\n");
  assert.deepEqual(importPaths(text), [
    { path: "AGENTS.md", line: 1 },
    { path: "README", line: 2 },
    { path: "package.json", line: 2 },
    { path: "Design Docs/api-conventions.md", line: 3 },
    { path: "docs/git.md", line: 4 },
    { path: "./local.md", line: 4 },
    { path: "after-span.md", line: 6 },
    // A comment that starts a line ends at its `-->`; the rest of that line is text.
    { path: "after-comment.md", line: 15 },
    { path: "open-tick.md", line: 16 },
    { path: "~/.claude/personal.md", line: 17 },
    { path: "/etc/absolute.md", line: 17 },
  ]);
  // A fence opened and never closed runs to the end of the file.
  assert.deepEqual(importPaths("@before.md\n```\n@never.md\n"), [{ path: "before.md", line: 1 }]);
  // A code span does not cross a blank line, so a lone backtick there is literal.
  assert.deepEqual(importPaths("a ` b\n\n@next.md `"), [{ path: "next.md", line: 3 }]);
  // A `<!--` with no `-->` in its paragraph, or inside a code span, is literal text and hides nothing.
  assert.deepEqual(importPaths("Start a comment with `<!--`.\n\n@docs/a.md\n"), [{ path: "docs/a.md", line: 3 }]);
  assert.deepEqual(importPaths("Use <!-- for comments\n\n@docs/a.md\n"), [{ path: "docs/a.md", line: 3 }]);
  assert.deepEqual(importPaths("x <!-- y @after-open.md"), [{ path: "after-open.md", line: 1 }]);
  // A comment inside a code span is code, and a code span inside a comment is comment.
  assert.deepEqual(importPaths("`<!--` @a.md `-->` @b.md\nsee <!-- `x` @c.md --> @d.md"), [
    { path: "a.md", line: 1 },
    { path: "b.md", line: 1 },
    { path: "d.md", line: 2 },
  ]);
  assert.deepEqual(importPaths("﻿@bom.md\r\n@crlf.md\r\n"), [
    { path: "bom.md", line: 1 },
    { path: "crlf.md", line: 2 },
  ]);
});

test("reads an import's path without the punctuation that ends its sentence or list item", () => {
  const text = [
    "- @styleguides/DOC.md: All /docs page types",
    "Mock with @internal/test-utils/setup, then see @CONTRIBUTING.md.",
    "Use fixtures (@e1, @e2) here; or @a.md; or @b.md! or @c.md? or @d.md...",
    "Quoted @q.md\" and @s.md' and [@bracketed.md] and {@braced.md}",
    "Keep @docs/file(1).md and @docs/list[0].md and @odd(.md)",
    "But not a lone @. or @.. or @:",
    "@docs/guide.md#setup.",
  ].join("\n");
  assert.deepEqual(importPaths(text), [
    { path: "styleguides/DOC.md", line: 1 },
    { path: "internal/test-utils/setup", line: 2 },
    { path: "CONTRIBUTING.md", line: 2 },
    { path: "e2", line: 3 },
    { path: "a.md", line: 3 },
    { path: "b.md", line: 3 },
    { path: "c.md", line: 3 },
    { path: "d.md", line: 3 },
    // A quote is part of the path, as in Claude Code, so these name no file.
    { path: 'q.md"', line: 4 },
    { path: "s.md'", line: 4 },
    { path: "docs/file(1).md", line: 5 },
    { path: "docs/list[0].md", line: 5 },
    { path: "odd(.md)", line: 5 },
    { path: "docs/guide.md", line: 7 },
  ]);
  // A package scope reads as an import of a path inside the importing file's directory.
  assert.deepEqual(readImports("# @mastra/server CLAUDE.md\n", "packages/server/CLAUDE.md"), [
    { line: 1, target: "packages/server/mastra/server" },
  ]);
});

const paths = (text) => importPaths(text).map(({ path }) => path);

test("reads a long run of spaces after `<a` in linear time", () => {
  const start = performance.now();
  assert.deepEqual(paths(`<a${" ".repeat(200_000)}\n@a.md`), ["a.md"]);
  assert.ok(performance.now() - start < 5000);
});

test("reads no import in frontmatter or an HTML block", () => {
  // Frontmatter ends at the next `---`; without one, or below the first line, there is none.
  assert.deepEqual(importPaths("---\nx: @a.md\n---\n@b.md"), [{ path: "b.md", line: 4 }]);
  assert.deepEqual(paths("\uFEFF--- \r\nx: @a.md\r\n---\r\n@b.md"), ["b.md"]);
  assert.deepEqual(paths("---\nx: @a.md\n\n@b.md"), ["a.md", "b.md"]);
  assert.deepEqual(paths("\n---\nx: @a.md\n---"), ["a.md"]);
  // A block that starts with a tag ends at the next blank line.
  for (const block of ["<important>\n@a.md\n</important>", '<my-rule id="x">\n- @a.md', "</note>\n@a.md", "<T>\n@a.md"])
    assert.deepEqual(importPaths(`${block}\n@b.md\n\n@c.md`), [{ path: "c.md", line: block.split("\n").length + 3 }]);
  assert.deepEqual(paths("<important>\n\n@a.md\n\n</important>"), ["a.md"]);
  // A block tag starts one with text on its line or below a paragraph; another tag needs neither.
  assert.deepEqual(paths("<div>see @a.md</div>"), []);
  assert.deepEqual(paths("text\n<details>\n@a.md"), []);
  assert.deepEqual(paths("<important>see @a.md now</important>"), ["a.md"]);
  assert.deepEqual(paths("text\n<important>\n@a.md"), ["a.md"]);
  assert.deepEqual(paths("# Title\n<important>\n@a.md"), []);
  assert.deepEqual(paths("<https://example.com>\n@a.md\n<your name, please>\n@b.md"), ["a.md", "b.md"]);
  // Raw text runs to its closing tag, past blank lines.
  assert.deepEqual(paths("<pre>\n\n@a.md\n</pre>\n@b.md"), ["b.md"]);
  // In a list item, a block also ends at the next item.
  assert.deepEqual(paths("- item\n  <details>\n  @a.md\n- @b.md"), ["b.md"]);
  assert.deepEqual(paths("- <note>\n  @a.md\n- @b.md"), ["b.md"]);
  // A closing tag below a list belongs to its last item, so a heading, item, or fence ends that block too.
  assert.deepEqual(paths("<important>\n\n- item\n</important>\n## Next\n@a.md"), ["a.md"]);
  assert.deepEqual(paths("- item\n</details>\n- see @a.md"), ["a.md"]);
  assert.deepEqual(paths("- item\n</details>\n```\n\n@a.md\n```\n@b.md"), ["b.md"]);
  // An opening tag ends the list instead.
  assert.deepEqual(paths("- item\n<important>\n## Next\n@a.md"), []);
  assert.deepEqual(paths("- item\n\n  text\n<important>\n@a.md"), []);
  assert.deepEqual(paths("- item\n  text\n  <note>\n  @a.md"), []);
  // Outside a list, indentation does not make a tag start a block, and an item does not end one.
  assert.deepEqual(paths("text\n  <example>\n  @a.md"), ["a.md"]);
  assert.deepEqual(paths("- item\n\ntext\n  <example>\n  @a.md"), ["a.md"]);
  assert.deepEqual(paths("  <example>\n- see @a.md"), []);
  assert.deepEqual(paths("    <div>\n@a.md"), ["a.md"]);
  assert.deepEqual(paths("</pre>\n@a.md"), ["a.md"]);
});

test("ends a path where Markdown closes the text around it", () => {
  for (const text of [
    "**see @a.md**",
    "_see @a.md_.",
    "***see @a.md***",
    "**(see @a.md)**",
    "**see the\nguide @a.md**, then",
    "**Note**: *see @a.md*",
    "[see @a.md](https://example.com)",
    '[**see @a.md**](x_(y) "title")',
    "see @a.md<br>",
    "**see `code` and @a.md**",
    "**`code` @a.md**: more",
    "<b>see @a.md</b>",
    'see @a.md<a href="x">y</a>',
    "<!-- note -->@a.md",
    "<!-- note\nmore --> <!-- @b.md --> @a.md",
  ])
    assert.deepEqual(paths(text), ["a.md"], text);
  // Unmatched or escaped markup is literal, and `_` inside a word closes nothing.
  assert.deepEqual(paths("see @a.md* or @b.md_"), ["a.md*", "b.md_"]);
  assert.deepEqual(paths("**Note** see @a.md**"), ["a.md**"]);
  assert.deepEqual(paths("\\*see @a.md*"), ["a.md*"]);
  assert.deepEqual(paths("- *one\n- see @a.md*"), ["a.md*"]);
  assert.deepEqual(paths("_see @snake_case.md_ and @docs/_partial.md"), ["snake_case.md", "docs/_partial.md"]);
  assert.deepEqual(paths("see @docs/*.md and @a.md](x) and ![see @b.md](x)"), ["docs/*.md", "a.md](x)", "b.md](x)"]);
  assert.deepEqual(paths("see @a.md<5 and @docs/<name>/b.md"), ["a.md<5", "docs/"]);
  // No text after an escaped tag or bracket joins the path.
  assert.deepEqual(paths("@docs/a\\<b>secret [@x see @docs/b\\](x)secret"), ["docs/a", "docs/b"]);
  // A tag may span lines; the lines below it keep their numbers.
  assert.deepEqual(importPaths('x <a\nhref="y">z</a>\n@a.md\n\n<!-- note --> @b.md'), [
    { path: "a.md", line: 3 },
    { path: "b.md", line: 5 },
  ]);
  // Emphasis inside a path breaks it, as in Claude Code.
  assert.deepEqual(paths("@src/__tests__/guide.md"), ["src/__tests"]);
  // The text after a comment that starts a line is not Markdown.
  assert.deepEqual(paths("<!-- note --> **see @a.md**"), ["a.md**"]);
  // The markup that opens around an `@` still hides it.
  assert.deepEqual(paths("**@a.md** [@b.md](x) <b>@c.md</b>"), []);
});

test("resolves a symlink's text against its own directory, inside the repository only", () => {
  assert.equal(
    symlinkDestination("../../.claude/skills/docs/COMPONENTS.md", "docs/styleguides/COMPONENTS.md"),
    ".claude/skills/docs/COMPONENTS.md",
  );
  assert.equal(symlinkDestination("sibling.md", "docs/link.md"), "docs/sibling.md");
  assert.equal(symlinkDestination("../../outside.md", "docs/link.md"), null);
  assert.equal(symlinkDestination("/etc/passwd", "docs/link.md"), null);
  assert.equal(symlinkDestination("", "docs/link.md"), null);
  assert.equal(symlinkDestination("folder/", "docs/link.md"), null);
  assert.equal(symlinkDestination("..", "docs/link.md"), null);
  // An import reaches the symlink's file only where the path it names has no file of its own.
  const root = {
    path: "CLAUDE.md",
    importRoot: true,
    imports: [{ line: 1, target: "docs/link.md", symlinkTarget: "shared/real.md" }],
  };
  const fields = ({ target, status, symlink }) => ({ target, status, symlink });
  assert.deepEqual(importLinks([root, { path: "shared/real.md" }]).map(fields), [
    { target: "shared/real.md", status: "resolved", symlink: "docs/link.md" },
  ]);
  assert.deepEqual(importLinks([root, { path: "docs/link.md" }, { path: "shared/real.md" }]).map(fields), [
    { target: "docs/link.md", status: "resolved", symlink: undefined },
  ]);
  assert.deepEqual(importLinks([root]).map(fields), [
    { target: "docs/link.md", status: "missing", symlink: undefined },
  ]);
});

test("resolves imports against the importing file's directory, inside the repository only", () => {
  assert.equal(resolveImport("AGENTS.md", "CLAUDE.md"), "AGENTS.md");
  assert.equal(resolveImport("AGENTS.md", ".claude/CLAUDE.md"), ".claude/AGENTS.md");
  assert.equal(resolveImport("../AGENTS.md", ".claude/CLAUDE.md"), "AGENTS.md");
  assert.equal(resolveImport("./docs/../guide.md", "packages/app/CLAUDE.md"), "packages/app/guide.md");
  assert.equal(resolveImport("../../outside.md", "packages/CLAUDE.md"), null);
  assert.equal(resolveImport("~/.claude/personal.md", "CLAUDE.md"), null);
  assert.equal(resolveImport("/etc/absolute.md", "CLAUDE.md"), null);
  // The repository root and directories are not files; analysis never reads their history.
  assert.equal(resolveImport(".", "CLAUDE.md"), ".");
  assert.equal(resolveImport("./", "docs/CLAUDE.md"), "docs/");
  // One entry per target, at its first line; each external import is kept.
  assert.deepEqual(readImports("@a.md\n@./a.md @~/x.md\n@~/y.md\n@../up.md", "docs/CLAUDE.md"), [
    { line: 1, target: "docs/a.md" },
    { line: 2, target: null, external: true },
    { line: 3, target: null, external: true },
    { line: 4, target: "up.md" },
  ]);
});

test("follows imports from the roots by the shortest chain, up to four hops", () => {
  const instructions = { provider: "claude", category: "instructions", importRoot: true };
  const imported = { provider: "claude", category: "instructions", imported: true };
  const links = importLinks([
    { path: "AGENTS.md", provider: "shared", category: "instructions", contextFile: "agents-md" },
    {
      path: "CLAUDE.md",
      ...instructions,
      imports: [
        { line: 1, target: "a.md" },
        { line: 2, target: "c.md" },
      ],
    },
    { path: "a.md", ...imported, imports: [{ line: 1, target: "b.md" }] },
    { path: "b.md", ...imported, imports: [{ line: 1, target: "c.md" }] },
    { path: "c.md", ...imported, imports: [{ line: 3, target: "d.md" }] },
    { path: "d.md", ...imported, imports: [{ line: 1, target: "e.md" }] },
    { path: "e.md", ...imported, imports: [{ line: 1, target: "f.md" }] },
    {
      path: "f.md",
      ...imported,
      imports: [
        { line: 1, target: "g.md" },
        { line: 2, target: null, external: true },
      ],
    },
    { path: "g.md", ...imported, imports: [{ line: 1, target: "CLAUDE.md" }] },
    // A rule is not a root, so its imports count only once something imports it.
    { path: ".claude/rules/r.md", provider: "claude", category: "rules", imports: [{ line: 1, target: "x.md" }] },
    // Neither is REVIEW.md, a Claude instruction file that sessions do not load.
    { path: "REVIEW.md", provider: "claude", category: "instructions", imports: [{ line: 1, target: "y.md" }] },
    {
      path: "CLAUDE.local.md",
      ...instructions,
      imports: [
        { line: 4, target: null, external: true },
        { line: 5, target: "gone.md" },
        // A path no file has is stored without its text.
        { line: 6, target: null },
      ],
    },
  ]);
  assert.deepEqual(
    links.map(({ source, target, hop, status }) => [source, target, hop, status]),
    [
      ["CLAUDE.md", "a.md", 1, "resolved"],
      ["CLAUDE.md", "c.md", 1, "resolved"],
      ["a.md", "b.md", 2, "resolved"],
      ["c.md", "d.md", 2, "resolved"],
      ["b.md", "c.md", 3, "resolved"],
      ["d.md", "e.md", 3, "resolved"],
      ["e.md", "f.md", 4, "resolved"],
      ["f.md", "g.md", 5, "depth-limit"],
      // Claude Code does not expand a file past the limit, so its external import is past the limit too.
      ["f.md", null, 5, "depth-limit"],
      ["CLAUDE.local.md", null, 1, "external"],
      ["CLAUDE.local.md", "gone.md", 1, "missing"],
      ["CLAUDE.local.md", null, 1, "missing"],
    ],
  );
  assert.ok(links.every((link) => link.kind === "links to" && link.evidence === "claude-import"));
  // An external import keeps that flag past the depth limit, so the report can say where it points.
  assert.deepEqual(
    links.filter((link) => link.external).map(({ source, line, status }) => [source, line, status]),
    [
      ["f.md", 2, "depth-limit"],
      ["CLAUDE.local.md", 4, "external"],
    ],
  );
  // `importLinks` is embedded in the HTML report, so it keeps its own copy of the limit; they must agree.
  assert.equal(maxImportHops, 4);
  assert.ok(importLinks.toString().includes(`maxHops = ${maxImportHops}`));
});

test("starts at CLAUDE.md, rules, then CLAUDE.local.md, and apart from them at AGENTS.md", () => {
  const agents = { provider: "shared", category: "instructions", contextFile: "agents-md", importRoot: true };
  const imported = { provider: "claude", category: "instructions", imported: true };
  const chain = [
    { path: "AGENTS.md", ...agents, imports: [{ line: 1, target: "a.md" }] },
    { path: "a.md", ...imported, imports: [{ line: 1, target: "b.md" }] },
    { path: "b.md", ...imported, imports: [{ line: 1, target: "c.md" }] },
    { path: "c.md", ...imported, imports: [{ line: 1, target: "d.md" }] },
    { path: "d.md", ...imported, imports: [{ line: 1, target: "e.md" }] },
    { path: "e.md", ...imported },
  ];
  const hops = (components) => importLinks(components).map(({ source, hop, status }) => `${source} ${hop} ${status}`);
  const claude = { path: "CLAUDE.md", provider: "claude", category: "instructions", importRoot: true };
  // Imported by CLAUDE.md, AGENTS.md is the first hop, so its chain meets the limit one file sooner.
  assert.deepEqual(hops([{ ...claude, imports: [{ line: 1, target: "AGENTS.md" }] }, ...chain]), [
    "CLAUDE.md 1 resolved",
    "AGENTS.md 2 resolved",
    "a.md 3 resolved",
    "b.md 4 resolved",
    "c.md 5 depth-limit",
  ]);
  // Without one, AGENTS.md starts the chain.
  assert.deepEqual(hops(chain), [
    "AGENTS.md 1 resolved",
    "a.md 2 resolved",
    "b.md 3 resolved",
    "c.md 4 resolved",
    "d.md 5 depth-limit",
  ]);
  // AGENTS.md still starts its own chain when a rule imports it, and an imported rule starts none.
  const rule = { path: ".claude/rules/r.md", provider: "claude", category: "rules", importRoot: true };
  assert.deepEqual(hops([{ ...rule, imports: [{ line: 1, target: "AGENTS.md" }] }, ...chain]), [
    ".claude/rules/r.md 1 resolved",
    ...hops(chain),
  ]);
  assert.deepEqual(
    hops([
      { ...rule, imports: [{ line: 1, target: "e.md" }] },
      { ...claude, imports: [{ line: 1, target: rule.path }] },
      { path: "e.md", ...imported },
    ]),
    ["CLAUDE.md 1 resolved", ".claude/rules/r.md 2 resolved"],
  );
  // Each file is expanded once, in the order Claude Code opens the starts: a rule's chain
  // reaches d.md at the limit, so an import of d.md in CLAUDE.local.md does not take that chain further.
  const files = chain.slice(1);
  const local = { path: "CLAUDE.local.md", provider: "claude", category: "instructions", importRoot: true };
  assert.deepEqual(
    hops([
      { ...local, imports: [{ line: 1, target: "d.md" }] },
      { ...rule, imports: [{ line: 1, target: "a.md" }] },
      ...files,
    ]),
    [
      ".claude/rules/r.md 1 resolved",
      "a.md 2 resolved",
      "b.md 3 resolved",
      "c.md 4 resolved",
      "d.md 5 depth-limit",
      "CLAUDE.local.md 1 resolved",
    ],
  );
  // AGENTS.md is expanded apart, so a file a rule reaches further out keeps AGENTS.md's shorter chain.
  assert.deepEqual(
    hops([
      { ...chain[0], imports: [{ line: 1, target: "d.md" }] },
      { ...rule, imports: [{ line: 1, target: "a.md" }] },
      ...files,
    ]).filter((link) => link.startsWith("d.md")),
    ["d.md 2 resolved"],
  );
  // A cycle ends where a file is already reached.
  assert.deepEqual(hops([{ ...chain[0], imports: [{ line: 1, target: "AGENTS.md" }] }]), ["AGENTS.md 1 resolved"]);
});

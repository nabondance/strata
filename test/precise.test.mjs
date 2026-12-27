import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { getEncoding } from "js-tiktoken";
import { analyzeRepository } from "../dist/analyze.js";
import { fileCountCache } from "../dist/count-cache.js";
import { expandRevisions } from "../dist/expand.js";
import { checkLimits, limitAnnotations, limitLines, limitMessages, limitResult } from "../dist/limits.js";
import { compareGitCommitsWithProviders, limitFigures, renderPullRequestDelta } from "../dist/pr-delta.js";
import { defaultModels, installHints, resolvePrecisePlan } from "../dist/precise.js";
import { redactReport } from "../dist/privacy.js";
import { countRemoteText } from "../dist/provider-count.js";
import { renderHtml } from "../dist/report.js";
import { syntheticRepo } from "./synthetic-repo.mjs";

const cliPath = resolve("dist/cli.js");
const noKeys = { ANTHROPIC_API_KEY: "", GEMINI_API_KEY: "", GOOGLE_API_KEY: "", GOOGLE_CLOUD_PROJECT: "" };

function fixture(
  files = {
    "CLAUDE.md": "Claude instructions.\n",
    "GEMINI.md": "Gemini instructions.\n",
    "AGENTS.md": "Shared instructions.\n",
  },
) {
  const { repo, put, commit, cleanup } = syntheticRepo("strata-precise-");
  try {
    for (const [path, content] of Object.entries(files)) put(path, content);
    commit("Add instructions");
  } catch (error) {
    // The caller removes the repository only once it has it.
    cleanup();
    throw error;
  }
  return repo;
}

/** Installed provider CLIs that print what `outputs` maps their arguments to, or fail. */
const cliStub = (outputs) => (command, args) => ({ output: outputs[`${command} ${args.join(" ")}`] ?? null });

const signedIn = cliStub({
  "ant auth print-credentials --access-token": "ant-session-token",
  "gcloud config get-value project": "strata-test-project",
  "gcloud auth print-access-token": "gcloud-session-token",
});

/** The text a count request carries, in either provider's request shape. */
const requestText = (body) => body.messages?.[0]?.content ?? body.contents?.[0]?.parts?.[0]?.text;

/**
 * Records each request and answers like the count endpoints, or with `status` for chosen hosts.
 * Claude endpoints count a file as 7 and the one-letter wrapper probe as 3, so 2 wrapper tokens are
 * subtracted; Gemini counts a file as 9 and the probe as 1, with no wrapper.
 */
function countServer(failing = {}) {
  const requests = [];
  const fetchImpl = async (url, init) => {
    const host = new URL(url).host;
    const body = JSON.parse(init.body);
    const probe = requestText(body) === "a";
    requests.push({ url, host, headers: init.headers, body, probe });
    if (failing[host]) return new Response("{}", { status: failing[host] });
    const claude = host === "api.anthropic.com" || url.includes("/publishers/anthropic/");
    const tokens = claude ? { input_tokens: probe ? 3 : 7 } : { totalTokens: probe ? 1 : 9 };
    return new Response(JSON.stringify(tokens), { status: 200, headers: { "content-type": "application/json" } });
  };
  const files = () => requests.filter((request) => !request.probe);
  return { requests, files, fetchImpl };
}

const summary = (report) =>
  Object.fromEntries(
    report.providerMeasurements.map(({ provider, accuracy, credential, recipient }) => [
      provider,
      [accuracy, credential ?? null, recipient ?? null],
    ]),
  );

test("--precise uses a signed-in account through the provider CLI, with default models", async () => {
  const repo = fixture();
  try {
    const { requests, files, fetchImpl } = countServer();
    const notices = [];
    const report = await analyzeRepository(repo, {
      providerPlan: resolvePrecisePlan({ env: noKeys, run: signedIn, fetchImpl }),
      onNotice: (line) => notices.push(line),
    });
    assert.equal(report.schemaVersion, 23);
    assert.deepEqual(summary(report), {
      claude: ["api-counted", "signed-in Anthropic account (ant auth login)", "api.anthropic.com"],
      gemini: ["api-counted", "signed-in Google Cloud account (gcloud, Vertex AI)", "aiplatform.googleapis.com"],
      codex: ["encoding-exact", null, null],
    });
    assert.deepEqual(
      report.providerMeasurements.map(({ model }) => model),
      [defaultModels.claude, defaultModels.gemini, "o200k_base"],
    );
    assert.ok(report.providerMeasurements.every((measured) => !measured.fallbacks));

    const claude = files().filter(({ host }) => host === "api.anthropic.com");
    assert.equal(claude.length, 2, "CLAUDE.md and AGENTS.md");
    assert.equal(claude[0].headers.authorization, "Bearer ant-session-token");
    assert.equal(claude[0].headers["anthropic-beta"], "oauth-2025-04-20");
    assert.equal(claude[0].headers["x-api-key"], undefined);
    const vertex = files().filter(({ host }) => host === "aiplatform.googleapis.com");
    assert.equal(vertex.length, 1, "GEMINI.md only; the fixture leaves AGENTS.md out of Gemini's context");
    assert.equal(
      vertex[0].url,
      `https://aiplatform.googleapis.com/v1/projects/strata-test-project/locations/global/publishers/google/models/${defaultModels.gemini}:countTokens`,
    );
    assert.equal(vertex[0].headers.authorization, "Bearer gcloud-session-token");
    assert.equal(files().length, 3, "Codex is counted locally");
    assert.equal(requests.filter(({ probe }) => probe).length, 2, "one wrapper probe per remote provider");
    assert.deepEqual(
      report.providerMeasurements.map(({ wrapperTokens }) => wrapperTokens),
      [2, 0, undefined],
    );

    const [revision] = expandRevisions(report);
    const agents = revision.components.find((component) => component.path === "AGENTS.md");
    assert.equal(agents.providerTokenCounts.claude.tokens, 5, "7 counted, less the 2-token wrapper");
    assert.equal(
      agents.providerTokenCounts.codex.tokens,
      getEncoding("o200k_base").encode("Shared instructions.\n").length,
    );
    assert.deepEqual(revision.providerTokenTotals, {
      claude: 10,
      gemini: 9,
      codex: revision.providerTokenTotals.codex,
    });
    assert.equal(notices.length, 2);
    assert.match(notices[0], /Sending 2 Claude instruction file versions to api\.anthropic\.com/);
    assert.match(notices[1], /Sending 1 Gemini instruction file version to aiplatform\.googleapis\.com/);

    const json = JSON.stringify(report);
    for (const secret of ["ant-session-token", "gcloud-session-token", "strata-test-project", "Shared instructions."]) {
      assert.ok(!json.includes(secret), secret);
      assert.ok(!notices.join("\n").includes(secret), secret);
    }
    const html = renderHtml(report);
    assert.match(html, /Text sent to: api\.anthropic\.com \(Claude\), aiplatform\.googleapis\.com \(Gemini\)/);
    assert.match(html, /<th class="num"[^>]*>Codex local exact<\/th>/);
    // The wrapper is in the column's hover text rather than a sentence.
    assert.match(html, /<th class="num" title="[^"]*less the 2-token message wrapper[^"]*">Claude API<\/th>/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

/** Run a report's script against a minimal DOM and return its elements by id. */
function runReport(html) {
  class Element {
    constructor() {
      this.children = [];
      this.style = {};
      this.listeners = {};
      this.classList = { add() {}, remove() {}, toggle() {} };
    }
    append(...children) {
      this.children.push(...children);
    }
    prepend(...children) {
      this.children.unshift(...children);
    }
    replaceChildren(...children) {
      this.children = children;
    }
    addEventListener(event, listener) {
      this.listeners[event] = listener;
    }
    setAttribute(name, value) {
      this[name] = value;
    }
    getBoundingClientRect() {
      return { top: 0, bottom: 0, right: 0, left: 0, width: 0, height: 0 };
    }
  }
  const elements = new Map();
  const document = {
    createElement: () => new Element(),
    getElementById: (id) => {
      if (!elements.has(id)) elements.set(id, new Element());
      return elements.get(id);
    },
  };
  const [d3Script, script] = [...html.matchAll(/<script>\n?([\s\S]*?)\n? {0,2}<\/script>/g)].map((match) => match[1]);
  const context = { document, Intl, setTimeout: () => 0, clearTimeout() {} };
  runInNewContext(d3Script, context);
  runInNewContext(script, context);
  return (id) => elements.get(id);
}

test("the HTML report describes the counting method in use and charts a provider's own counts", async () => {
  const repo = fixture();
  try {
    const { fetchImpl } = countServer();
    const report = await analyzeRepository(repo, {
      providerPlan: resolvePrecisePlan({ env: noKeys, run: signedIn, fetchImpl }),
    });
    const get = runReport(renderHtml(report));
    // All files: the estimate, with each provider's method summarized.
    assert.equal(get("measure-switch").hidden, true);
    assert.equal(get("tokens-label").textContent, "Estimated tokens");
    assert.equal(get("method").textContent, "Estimate: UTF-8 bytes ÷ 4 per file.");
    assert.equal(get("counting-summary").textContent, " · Claude API count · Gemini API count · Codex exact (local)");

    const rows = () =>
      get("counting-rows").children.map((row) =>
        row.children.map((cell) => cell.textContent || cell.children[0]?.textContent),
      );
    assert.equal(get("counting").hidden, false);
    assert.deepEqual(rows()[0].slice(0, 2), ["Claude", "API count"]);
    assert.equal(
      rows()[0][2],
      "claude-opus-5-5, counted by api.anthropic.com with signed-in Anthropic account (ant auth login)",
    );
    // The full description, wrapper included, stays one hover away.
    assert.match(get("counting-rows").children[0].title, /less the 2-token message wrapper measured by counting "a"/);
    assert.deepEqual(rows().at(-1), ["Codex", "Exact · local", "o200k_base, on this machine"]);
    assert.match(get("counting-note").textContent, /^All files adds providers together/);

    // The Claude tab opens on Claude's API counts and says so.
    get("provider-tabs")
      .children.find((tab) => tab.textContent === "Claude + shared")
      .listeners.click();
    assert.equal(get("measure-switch").hidden, false);
    assert.equal(get("tokens").textContent, "10");
    assert.equal(get("tokens-label").textContent, "Claude API-counted tokens");
    assert.equal(get("compare-tokens-label").textContent, "Claude API-counted tokens");
    assert.match(
      get("repo-meta")
        .children.map((part) => part.textContent)
        .join(""),
      /Claude API-counted tokens under claude-opus-5-5$/,
    );
    assert.equal(get("counting-note").textContent, "This view: Claude's own count.");
    assert.equal(get("method").hidden, true);
    assert.equal(get("counting-rows").children[0].className, "active");
    // Skill listings keep the report's own measurement, so this view names it rather than implying Claude's count.
    assert.equal(get("compare-listing-label").textContent, "Skill summary tokens (byte estimate)");
    assert.match(
      get("listing-note").textContent,
      /^Full text uses Claude counts and summaries the byte estimate, so do not compare them\. /,
    );

    // Switching back to the estimate restores its labels and helper.
    get("measure-switch")
      .children.find((button) => button.textContent === "Byte estimate")
      .listeners.click();
    assert.equal(get("tokens-label").textContent, "Estimated tokens");
    assert.match(get("method").textContent, /^Estimate: UTF-8 bytes ÷ 4 per file/);
    assert.equal(get("counting-note").textContent, "This view: the estimate.");
    assert.equal(get("compare-listing-label").textContent, "Skill summary tokens");
    assert.match(get("listing-note").textContent, /^The summary is part of the full text/);
    assert.equal(
      get("tokens").textContent,
      String(
        expandRevisions(report)[0]
          .components.filter((c) => c.path !== "GEMINI.md")
          .reduce((sum, c) => sum + c.estimatedTokens, 0),
      ),
    );

    // Codex is counted locally, and its tab says so.
    get("provider-tabs")
      .children.find((tab) => tab.textContent === "Codex + shared")
      .listeners.click();
    assert.equal(get("tokens-label").textContent, "Codex exact tokens");
    assert.equal(get("counting-note").textContent, "This view: Codex's own count.");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("--precise uses API keys from the environment when no account is signed in", async () => {
  const repo = fixture();
  try {
    const { requests, fetchImpl } = countServer();
    const report = await analyzeRepository(repo, {
      providerPlan: resolvePrecisePlan({
        env: { ...noKeys, ANTHROPIC_API_KEY: "anthropic-test-key", GOOGLE_API_KEY: "google-test-key" },
        run: cliStub({}),
        claudeModel: "claude-test-model",
        geminiModel: "gemini-test-model",
        fetchImpl,
      }),
    });
    assert.deepEqual(summary(report), {
      claude: ["api-counted", "ANTHROPIC_API_KEY", "api.anthropic.com"],
      gemini: ["api-counted", "GOOGLE_API_KEY", "generativelanguage.googleapis.com"],
      codex: ["encoding-exact", null, null],
    });
    assert.deepEqual(report.providerMeasurements[0].fallbacks, [
      "no signed-in Anthropic account: run `ant auth login`",
    ]);
    assert.deepEqual(report.providerMeasurements[1].fallbacks, [
      "no Google Cloud project: set GOOGLE_CLOUD_PROJECT or `gcloud config set project`",
    ]);
    assert.equal(report.providerMeasurements[0].model, "claude-test-model");
    assert.ok(requests.every(({ headers }) => !headers.authorization));
    assert.equal(requests.find(({ host }) => host === "api.anthropic.com").headers["x-api-key"], "anthropic-test-key");
    const gemini = requests.find(({ host }) => host === "generativelanguage.googleapis.com");
    assert.equal(gemini.headers["x-goog-api-key"], "google-test-key");
    assert.match(gemini.url, /\/v1beta\/models\/gemini-test-model:countTokens$/);
    const json = JSON.stringify(report);
    assert.ok(!json.includes("anthropic-test-key") && !json.includes("google-test-key"));
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("--precise falls back to the estimate without an account or key, and sends nothing", async () => {
  const repo = fixture();
  try {
    const { requests, fetchImpl } = countServer();
    const notices = [];
    const report = await analyzeRepository(repo, {
      providerPlan: resolvePrecisePlan({ env: noKeys, run: cliStub({}), fetchImpl }),
      onNotice: (line) => notices.push(line),
    });
    assert.equal(requests.length, 0);
    assert.deepEqual(notices, []);
    assert.deepEqual(summary(report), {
      claude: ["estimate", null, null],
      gemini: ["estimate", null, null],
      codex: ["encoding-exact", null, null],
    });
    assert.equal(report.providerMeasurements[0].model, null);
    assert.deepEqual(report.providerMeasurements[0].fallbacks, [
      "no signed-in Anthropic account: run `ant auth login`",
      "ANTHROPIC_API_KEY is not set",
      "no local exact Claude tokenizer exists",
    ]);
    const [revision] = expandRevisions(report);
    const claudeFile = revision.components.find((component) => component.path === "CLAUDE.md");
    assert.equal(claudeFile.providerTokenCounts.claude.tokens, claudeFile.estimatedTokens);
    assert.equal(claudeFile.providerTokenCounts.claude.accuracy, "estimate");
    const html = renderHtml(report);
    assert.match(html, /No text was sent to a provider\./);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a failing method is discarded whole, so one provider's counts never mix methods", async () => {
  const repo = fixture();
  try {
    // The signed-in Claude account is rejected; the key works. Vertex fails with no key behind it.
    const { requests, fetchImpl } = countServer({ "aiplatform.googleapis.com": 403 });
    let rejectedOnce = false;
    const mixed = async (url, init) => {
      if (init.headers.authorization === "Bearer ant-session-token" && !rejectedOnce) {
        rejectedOnce = true;
        const body = { type: "error", error: { type: "authentication_error", message: "invalid token for org-123" } };
        return new Response(JSON.stringify(body), { status: 401 });
      }
      return fetchImpl(url, init);
    };
    const notices = [];
    const report = await analyzeRepository(repo, {
      providerPlan: resolvePrecisePlan({
        env: { ...noKeys, ANTHROPIC_API_KEY: "anthropic-test-key" },
        run: signedIn,
        fetchImpl: mixed,
      }),
      onNotice: (line) => notices.push(line),
    });
    assert.deepEqual(summary(report), {
      claude: ["api-counted", "ANTHROPIC_API_KEY", "api.anthropic.com"],
      gemini: ["estimate", null, null],
      codex: ["encoding-exact", null, null],
    });
    assert.deepEqual(report.providerMeasurements[0].fallbacks, [
      "signed-in Anthropic account (ant auth login) failed: claude token count request failed with HTTP 401 (authentication_error: the credential was rejected)",
    ]);
    assert.deepEqual(report.providerMeasurements[1].fallbacks, [
      "signed-in Google Cloud account (gcloud, Vertex AI) failed: gemini token count request failed with HTTP 403",
      "GEMINI_API_KEY and GOOGLE_API_KEY are not set",
      "no local exact Gemini tokenizer exists",
    ]);
    const [revision] = expandRevisions(report);
    for (const component of revision.components) {
      const claude = component.providerTokenCounts?.claude;
      if (claude) assert.equal(claude.tokens, 5, `${component.path} is counted with the key, not a mix`);
    }
    assert.ok(requests.some(({ headers }) => headers["x-api-key"] === "anthropic-test-key"));
    assert.ok(
      notices.some((line) =>
        /HTTP 401 \(authentication_error: the credential was rejected\); trying the next method/.test(line),
      ),
    );
    // Paths stay out of the recorded reasons, which shareable reports keep.
    assert.ok(!JSON.stringify(report.providerMeasurements).includes(".md"));
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("--precise looks up credentials only for providers the history has instructions for", async () => {
  for (const [files, expected, commands] of [
    [{ "CLAUDE.md": "Claude only.\n" }, ["claude"], ["ant"]],
    [{ "GEMINI.md": "Gemini only.\n" }, ["gemini"], ["gcloud"]],
    [{ ".codex/config.toml": "model = 'gpt-5'\n", "README.md": "No instructions.\n" }, [], []],
  ]) {
    const repo = fixture(files);
    try {
      const ran = [];
      const run = (command, args) => {
        ran.push(command);
        return signedIn(command, args);
      };
      const { requests, fetchImpl } = countServer();
      const notices = [];
      const report = await analyzeRepository(repo, {
        providerPlan: resolvePrecisePlan({ env: noKeys, run, fetchImpl }),
        onNotice: (line) => notices.push(line),
      });
      const label = Object.keys(files).join(", ");
      assert.deepEqual(
        // A history with no counted provider's instructions has no provider fields at all.
        report.providerMeasurements?.map(({ provider }) => provider) ?? [],
        expected,
        label,
      );
      assert.deepEqual([...new Set(ran)], commands, label);
      assert.equal(notices.length, expected.filter((provider) => provider !== "codex").length, label);
      assert.equal(requests.length, expected.length * 2, `${label}: a wrapper probe and one file each`);
      assert.deepEqual(Object.keys(report.revisions.at(-1).providerTokenTotals ?? {}), expected, label);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }
});

test("rate limits are retried with the server's wait instead of falling back", async () => {
  const repo = fixture({ "CLAUDE.md": "Claude only.\n" });
  try {
    const { files, fetchImpl } = countServer();
    let limited = 0;
    const waits = [];
    const busy = async (url, init) => {
      if (limited < 2) {
        limited += 1;
        return new Response("{}", { status: 429, headers: { "retry-after": "3" } });
      }
      return fetchImpl(url, init);
    };
    const notices = [];
    const report = await analyzeRepository(repo, {
      providerPlan: {
        ...resolvePrecisePlan({ env: noKeys, run: signedIn, fetchImpl: busy }),
        sleep: async (milliseconds) => {
          waits.push(milliseconds);
        },
      },
      onNotice: (line) => notices.push(line),
    });
    assert.deepEqual(waits, [3000, 3000]);
    assert.equal(report.providerMeasurements[0].accuracy, "api-counted");
    assert.equal(report.providerMeasurements[0].fallbacks, undefined);
    assert.equal(files().length, 1);
    assert.equal(
      notices.filter((line) => /rate limiting requests \(HTTP 429\); sending fewer at once/.test(line)).length,
      1,
      "one notice per provider",
    );
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

/** Many Claude rule files, so counting them takes more requests than one burst. */
const manyRules = (count) =>
  Object.fromEntries([
    ["CLAUDE.md", "Claude instructions.\n"],
    ...Array.from({ length: count }, (_, index) => [`.claude/rules/rule-${index}.md`, `Rule ${index}.\n`]),
  ]);

const rateLimited = (retryAfter) =>
  new Response(JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "slow down" } }), {
    status: 429,
    headers: { "content-type": "application/json", ...(retryAfter ? { "retry-after": retryAfter } : {}) },
  });

test("a rate limit slows every request down instead of failing the method", async () => {
  const repo = fixture(manyRules(30));
  try {
    const { files, fetchImpl } = countServer();
    // A token bucket: 4 requests at once, refilled at 2 per second of waiting.
    let tokens = 4;
    let inFlight = 0;
    let limitedYet = false;
    let peakAfterLimit = 0;
    let refused = 0;
    const limited = async (url, init) => {
      inFlight += 1;
      if (limitedYet) peakAfterLimit = Math.max(peakAfterLimit, inFlight);
      await new Promise((resolve) => setImmediate(resolve));
      inFlight -= 1;
      if (tokens < 1) {
        limitedYet = true;
        refused += 1;
        return rateLimited("1");
      }
      tokens -= 1;
      return fetchImpl(url, init);
    };
    const notices = [];
    const report = await analyzeRepository(repo, {
      providerPlan: {
        ...resolvePrecisePlan({ env: noKeys, run: signedIn, fetchImpl: limited }),
        sleep: async (milliseconds) => {
          tokens = Math.min(4, tokens + (milliseconds / 1000) * 2);
        },
      },
      onNotice: (line) => notices.push(line),
    });
    const [claude] = report.providerMeasurements;
    assert.equal(claude.accuracy, "api-counted");
    assert.equal(claude.fallbacks, undefined);
    assert.equal(files().length, 31, "every file was counted once; refused requests never reached the counter");
    assert.ok(refused > 0, "the bucket did run out");
    assert.ok(peakAfterLimit < 8, `fewer requests ran at once after the limit (peak ${peakAfterLimit})`);
    assert.ok(notices.some((line) => /rate limiting requests \(HTTP 429\)/.test(line)));
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a rate limit that does not lift falls back after three minutes, and says a rerun continues from the cache", async () => {
  const repo = fixture(manyRules(20));
  const cacheDirectory = mkdtempSync(join(tmpdir(), "strata-cache-"));
  try {
    const cachePath = join(cacheDirectory, "provider-counts.json");
    const server = countServer();
    let answered = 0;
    const waits = [];
    // The probe and three files are counted, then the limit never lifts.
    const stuck = async (url, init) => {
      if (answered >= 4) return rateLimited("30");
      answered += 1;
      return server.fetchImpl(url, init);
    };
    const cache = fileCountCache(cachePath);
    const notices = [];
    const report = await analyzeRepository(repo, {
      providerPlan: {
        ...resolvePrecisePlan({ env: noKeys, run: signedIn, fetchImpl: stuck, cache }),
        sleep: async (milliseconds) => {
          waits.push(milliseconds);
        },
      },
      onNotice: (line) => notices.push(line),
    });
    cache.save();
    // One shared pause at a time, until three minutes pass with no count. A count that lands just
    // after the first pause starts resets that clock, so there may be one pause more.
    assert.ok(waits.every((wait) => wait === 30_000));
    assert.ok(waits.length === 6 || waits.length === 7, `${waits.length} pauses`);
    const [claude] = report.providerMeasurements;
    assert.equal(claude.accuracy, "estimate");
    assert.match(
      claude.fallbacks[0],
      /failed: claude token count requests were rate limited \(HTTP 429, rate_limit_error: the account's rate limit for this endpoint\) for 180 s with no count returned$/,
    );
    assert.ok(
      notices.includes(
        "  Claude counting stopped at the endpoint's rate limit, not because of a file. 3 counts came back first and are saved in the local cache; run again in a few minutes and only the 18 file versions still uncounted will be sent.",
      ),
      notices.join("\n"),
    );

    const rerun = countServer();
    const again = fileCountCache(cachePath);
    const second = await analyzeRepository(repo, {
      providerPlan: resolvePrecisePlan({ env: noKeys, run: signedIn, fetchImpl: rerun.fetchImpl, cache: again }),
      onNotice: () => {},
    });
    assert.equal(rerun.requests.length, 18, "only the uncounted files; the probe is cached");
    assert.equal(second.providerMeasurements[0].accuracy, "api-counted");
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(cacheDirectory, { recursive: true, force: true });
  }
});

test("a rate limit with retry-after 0 still runs out of patience", async () => {
  const repo = fixture({ "CLAUDE.md": "Claude only.\n" });
  try {
    const waits = [];
    const notices = [];
    const report = await analyzeRepository(repo, {
      providerPlan: {
        ...resolvePrecisePlan({ env: noKeys, run: signedIn, fetchImpl: async () => rateLimited("0") }),
        sleep: async (milliseconds) => {
          waits.push(milliseconds);
        },
      },
      onNotice: (line) => notices.push(line),
    });
    assert.ok(
      waits.every((wait) => wait === 1000),
      "each pause lasts at least a second",
    );
    assert.equal(waits.length, 180);
    assert.equal(report.providerMeasurements[0].accuracy, "estimate");
    assert.ok(notices.some((line) => line.endsWith("No count was saved; run again in a few minutes.")));
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("once one request fails, the others stop instead of waiting out rate limits", async () => {
  const repo = fixture(manyRules(20));
  try {
    const server = countServer();
    let files = 0;
    const waits = [];
    const broken = async (url, init) => {
      if (requestText(JSON.parse(init.body)) === "a") return server.fetchImpl(url, init);
      files += 1;
      return files === 1 ? new Response("{}", { status: 400 }) : rateLimited("30");
    };
    const report = await analyzeRepository(repo, {
      providerPlan: {
        ...resolvePrecisePlan({ env: noKeys, run: signedIn, fetchImpl: broken }),
        sleep: async (milliseconds) => {
          waits.push(milliseconds);
        },
      },
      onNotice: () => {},
    });
    assert.ok(waits.length <= 1, `${waits.length} pauses`);
    assert.match(report.providerMeasurements[0].fallbacks[0], /HTTP 400/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("counts are cached between runs, so unchanged file versions are not sent again", async () => {
  const repo = fixture();
  const cacheDirectory = mkdtempSync(join(tmpdir(), "strata-cache-"));
  try {
    const cachePath = join(cacheDirectory, "provider-counts.json");
    const run = async () => {
      const server = countServer();
      const cache = fileCountCache(cachePath);
      const notices = [];
      const report = await analyzeRepository(repo, {
        providerPlan: resolvePrecisePlan({ env: noKeys, run: signedIn, fetchImpl: server.fetchImpl, cache }),
        onNotice: (line) => notices.push(line),
      });
      cache.save();
      return { report, requests: server.requests, notices };
    };
    const first = await run();
    assert.equal(first.requests.length, 5);
    const second = await run();
    assert.equal(second.requests.length, 0, "everything, including the wrapper probes, came from the cache");
    assert.deepEqual(second.report.providerMeasurements, first.report.providerMeasurements);
    assert.deepEqual(second.report.components, first.report.components);
    assert.match(
      second.notices[0],
      /Using cached Claude counts for all 2 instruction file versions; no instruction text sent\./,
    );
    const stored = readFileSync(cachePath, "utf8");
    assert.ok(!stored.includes("instructions"), "the cache holds counts, not text");
    assert.ok(!stored.includes("CLAUDE.md"), "the cache holds blob IDs, not paths");
    assert.equal(statSync(cachePath).mode & 0o777, 0o600);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(cacheDirectory, { recursive: true, force: true });
  }
});

test("--precise --dry-run says what would be used and sent, and sends nothing", async () => {
  const repo = fixture();
  try {
    const { requests, fetchImpl } = countServer();
    const notices = [];
    await analyzeRepository(repo, {
      providerPlan: resolvePrecisePlan({
        env: { ...noKeys, ANTHROPIC_API_KEY: "anthropic-test-key" },
        run: cliStub({}),
        fetchImpl,
        dryRun: true,
      }),
      onNotice: (line) => notices.push(line),
    });
    assert.equal(requests.length, 0);
    assert.deepEqual(notices, [
      `Claude: would send 2 instruction file versions to api.anthropic.com to count with ${defaultModels.claude}, using ANTHROPIC_API_KEY.`,
      "  Skipped: no signed-in Anthropic account: run `ant auth login`.",
      "Gemini: would use the byte estimate for 1 instruction file version; nothing sent.",
      "  Skipped: no Google Cloud project: set GOOGLE_CLOUD_PROJECT or `gcloud config set project`.",
      "  Skipped: GEMINI_API_KEY and GOOGLE_API_KEY are not set.",
      "  Skipped: no local exact Gemini tokenizer exists.",
      `Codex: would count 1 instruction file version locally with o200k_base; nothing sent.`,
    ]);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("without an Anthropic account or key, Claude is counted through a signed-in gcloud on Vertex AI", async () => {
  const repo = fixture({ "CLAUDE.md": "Claude only.\n" });
  try {
    const { files, fetchImpl } = countServer();
    const report = await analyzeRepository(repo, {
      providerPlan: resolvePrecisePlan({
        env: noKeys,
        run: cliStub({
          "gcloud config get-value project": "strata-test-project",
          "gcloud auth print-access-token": "gcloud-session-token",
        }),
        fetchImpl,
      }),
    });
    assert.deepEqual(summary(report), {
      claude: ["api-counted", "signed-in Google Cloud account (gcloud, Vertex AI)", "aiplatform.googleapis.com"],
    });
    const [request] = files();
    assert.equal(
      request.url,
      "https://aiplatform.googleapis.com/v1/projects/strata-test-project/locations/global/publishers/anthropic/models/count-tokens:rawPredict",
    );
    assert.equal(request.headers.authorization, "Bearer gcloud-session-token");
    assert.equal(request.body.model, defaultModels.claude);
    assert.equal(expandRevisions(report)[0].providerTokenTotals.claude, 5);

    // A gcloud that is installed but not ready is not mentioned to someone who only uses Claude.
    const unready = resolvePrecisePlan({ env: noKeys, run: cliStub({}) }).methods.claude();
    assert.ok(unready.every((method) => !/Google Cloud|gcloud/.test(method.reason ?? "")));
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("strata diff --precise adds each provider's totals at both commits", async () => {
  const repo = fixture({ "CLAUDE.md": "Claude only.\n" });
  try {
    const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
    const base = git("rev-parse", "HEAD");
    writeFileSync(join(repo, "AGENTS.md"), "Shared instructions.\n");
    git("add", "-A");
    git("commit", "-q", "-m", "Add AGENTS.md");
    const head = git("rev-parse", "HEAD");
    const { fetchImpl } = countServer();
    const delta = await compareGitCommitsWithProviders(repo, base, head, {
      providerPlan: resolvePrecisePlan({ env: noKeys, run: signedIn, fetchImpl }),
    });
    assert.equal(delta.schemaVersion, 16);
    const codexTokens = getEncoding("o200k_base").encode("Shared instructions.\n").length;
    assert.deepEqual(
      delta.providerTotals.map(({ provider, beforeTokens, afterTokens, deltaTokens }) => [
        provider,
        beforeTokens,
        afterTokens,
        deltaTokens,
      ]),
      [
        ["claude", 5, 10, 5],
        ["codex", 0, codexTokens, codexTokens],
      ],
    );
    const markdown = renderPullRequestDelta(delta);
    assert.match(
      markdown,
      /\| Claude \| api-counted, claude-opus-5-5 via api\.anthropic\.com, less a 2-token message wrapper per file \| 5 \| 10 \| \+5 \|/,
    );
    assert.match(markdown, /Instruction text was sent for counting to api\.anthropic\.com\./);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("--limit-measurement provider checks session-start limits against each agent's own count", async () => {
  // Claude counts each file as 5; its skill listing, "x\nDoes x.", stays in the estimate: 3 tokens.
  const repo = fixture({
    "CLAUDE.md": "Claude only.\n",
    ".claude/skills/x/SKILL.md": "---\nname: x\ndescription: Does x.\n---\nBody.\n",
  });
  try {
    const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
    const base = git("rev-parse", "HEAD");
    writeFileSync(join(repo, "AGENTS.md"), "Shared instructions.\n");
    git("add", "-A");
    git("commit", "-q", "-m", "Add AGENTS.md");
    const head = git("rev-parse", "HEAD");
    const { fetchImpl } = countServer();
    const delta = await compareGitCommitsWithProviders(repo, base, head, {
      providerPlan: resolvePrecisePlan({ env: noKeys, run: signedIn, fetchImpl }),
    });
    const codexTokens = getEncoding("o200k_base").encode("Shared instructions.\n").length;
    // Claude skips AGENTS.md beside CLAUDE.md, so its session start is unchanged.
    assert.deepEqual(
      delta.providerTotals.map(({ provider, beforeUpFrontTokens, afterUpFrontTokens }) => [
        provider,
        beforeUpFrontTokens,
        afterUpFrontTokens,
      ]),
      [
        ["claude", 8, 8],
        ["codex", 0, codexTokens],
      ],
    );
    const claudeEstimate = delta.upFront.find((entry) => entry.provider === "claude").after.tokens;
    assert.equal(claudeEstimate, 7);
    const limits = [
      { name: "limit-up-front-tokens", agent: "claude", value: 7 },
      { name: "limit-up-front-tokens", agent: "codex", value: codexTokens },
      { name: "limit-tokens", agent: null, value: 100000 },
    ];
    const estimated = checkLimits(limits, limitFigures(delta));
    assert.deepEqual(
      estimated.map(({ agent, result, measurement }) => [agent, result, measurement]),
      [
        [null, "within", undefined],
        ["claude", "within", undefined],
        // The estimate puts Codex's AGENTS.md at 6 tokens; its own count is lower.
        ["codex", "over", undefined],
      ],
    );
    const own = checkLimits(limits, limitFigures(delta, "provider"));
    assert.deepEqual(
      own.map(({ agent, after, result, measurement }) => [agent, after, result, measurement]),
      [
        [null, delta.comparison.afterTokens, "within", undefined],
        ["claude", 8, "over", "provider"],
        ["codex", codexTokens, "within", "provider"],
      ],
    );
    const markdown = renderPullRequestDelta({ ...delta, limits: own });
    assert.match(markdown, /Session-start limits marked own count use the agent's own count of the files it keeps/);
    assert.match(markdown, /\| Claude \| [^\n]* \| 8 → 8 \(0\) \|/);
    assert.match(markdown, /At session start adds skill listings, in the byte estimate/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("an absolute session-start limit needs only the head's own count, an increase both", async () => {
  // At the base, Claude imports GEMINI.md, which Gemini owns and so is not counted for Claude.
  const repo = fixture({ "CLAUDE.md": "Claude only.\n@GEMINI.md\n", "GEMINI.md": "Gemini instructions.\n" });
  try {
    const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
    const base = git("rev-parse", "HEAD");
    writeFileSync(join(repo, "CLAUDE.md"), "Claude only.\n");
    git("add", "-A");
    git("commit", "-q", "-m", "Drop the import");
    const head = git("rev-parse", "HEAD");
    const { fetchImpl } = countServer();
    const delta = await compareGitCommitsWithProviders(repo, base, head, {
      providerPlan: resolvePrecisePlan({ env: noKeys, run: signedIn, fetchImpl }),
    });
    const claude = delta.providerTotals.find(({ provider }) => provider === "claude");
    assert.equal(claude.beforeUpFrontTokens, undefined);
    assert.equal(claude.afterUpFrontTokens, 5);
    assert.match(renderPullRequestDelta(delta), /\| Claude \| [^\n]* \| — → 5 \|/);
    const checks = checkLimits(
      [
        { name: "limit-up-front-tokens", agent: "claude", value: 4 },
        { name: "limit-up-front-increase", agent: "claude", value: 100 },
      ],
      limitFigures(delta, "provider"),
    );
    assert.deepEqual(
      checks.map(({ name, before, after, result, uncounted }) => [name, before, after, result, uncounted]),
      [
        ["limit-up-front-tokens", null, 5, "over", undefined],
        ["limit-up-front-increase", null, null, "no-count", "partial"],
      ],
    );
    assert.match(limitMessages(checks)[1], /a file it keeps at session start has no count of its own\.$/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a session-start limit without the agent's own count is not applied", async () => {
  const repo = fixture({ "CLAUDE.md": "Claude only.\n", "AGENTS.md": "Shared instructions.\n" });
  try {
    const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
    const base = git("rev-parse", "HEAD");
    mkdirSync(join(repo, ".github"));
    writeFileSync(join(repo, ".github/copilot-instructions.md"), "Copilot.\n");
    git("add", "-A");
    git("commit", "-q", "-m", "Add Copilot");
    const head = git("rev-parse", "HEAD");
    // No account and no key: Claude falls back to the estimate, and nothing is sent.
    const { requests, fetchImpl } = countServer();
    const delta = await compareGitCommitsWithProviders(repo, base, head, {
      providerPlan: resolvePrecisePlan({ env: noKeys, run: cliStub({}), fetchImpl }),
    });
    assert.equal(requests.length, 0);
    assert.equal(delta.providerTotals.find(({ provider }) => provider === "claude").afterUpFrontTokens, undefined);
    const figures = limitFigures(delta, "provider");
    const checks = checkLimits([{ name: "limit-up-front-tokens", agent: null, value: 1 }], figures);
    assert.deepEqual(
      checks.map(({ agent, result, uncounted }) => [agent, result, uncounted]),
      [
        ["claude", "no-count", "estimate"],
        ["codex", "over", undefined],
        ["copilot", "no-count", "none"],
      ],
    );
    assert.equal(limitResult(checks), "over");
    const unchecked = checks.filter(({ result }) => result === "no-count");
    assert.deepEqual(limitMessages(unchecked, delta.providerMeasurements), [
      "Limit not applied: --limit-up-front-tokens 1 not applied to Claude Code: --limit-measurement provider needs Claude Code's own count, and its own count fell back to the byte estimate in this run: no signed-in Anthropic account: run `ant auth login`; ANTHROPIC_API_KEY is not set.",
      "Limit not applied: --limit-up-front-tokens 1 not applied to Copilot: --limit-measurement provider needs Copilot's own count, and Strata has no count of its own for it.",
    ]);
    assert.match(
      limitLines(checks)[0],
      /Over 1 of 3 limits set for this run; 2 not applied without an agent's own count\./,
    );
    // With only the agent that has no count, no limit was checked, so the step passes.
    // Once its file is removed, Copilot keeps nothing at the head, so it is checked as zero.
    const reversed = await compareGitCommitsWithProviders(repo, head, base, {
      providerPlan: resolvePrecisePlan({ env: noKeys, run: cliStub({}), fetchImpl }),
    });
    const removed = checkLimits(
      [
        { name: "limit-up-front-tokens", agent: "copilot", value: 1 },
        { name: "limit-up-front-increase", agent: "copilot", value: 1 },
      ],
      limitFigures(reversed, "provider"),
    );
    assert.deepEqual(
      removed.map(({ name, after, result, measurement }) => [name, after, result, measurement]),
      [
        ["limit-up-front-tokens", 0, "within", undefined],
        ["limit-up-front-increase", 0, "within", undefined],
      ],
    );
    const claudeOnly = checkLimits([{ name: "limit-up-front-tokens", agent: "claude", value: 1 }], figures);
    assert.equal(limitResult(claudeOnly), "none");
    assert.match(limitLines(claudeOnly)[0], /^The 1 limit set for this run was not applied\.$/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("an empty file needs no count, so it never switches a session-start limit off", async () => {
  // Claude imports GEMINI.md, which another tool owns; it is also all Gemini keeps.
  const repo = fixture({ "CLAUDE.md": "Hi.\n", "GEMINI.md": "" });
  try {
    const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
    const base = git("rev-parse", "HEAD");
    writeFileSync(join(repo, "CLAUDE.md"), "Claude instructions.\n@GEMINI.md\n");
    git("add", "-A");
    git("commit", "-q", "-m", "Import an empty file");
    const head = git("rev-parse", "HEAD");
    const { fetchImpl } = countServer();
    // Claude has a key and Gemini has no credential.
    const delta = await compareGitCommitsWithProviders(repo, base, head, {
      providerPlan: resolvePrecisePlan({
        env: { ...noKeys, ANTHROPIC_API_KEY: "anthropic-test-key" },
        run: cliStub({}),
        fetchImpl,
      }),
    });
    const claude = delta.providerTotals.find(({ provider }) => provider === "claude");
    assert.deepEqual([claude.beforeUpFrontTokens, claude.afterUpFrontTokens], [5, 5]);
    const checks = checkLimits(
      [
        { name: "limit-up-front-tokens", agent: null, value: 4 },
        { name: "limit-up-front-increase", agent: null, value: 4 },
      ],
      limitFigures(delta, "provider"),
    );
    assert.deepEqual(
      checks.map(({ name, agent, before, after, result, measurement }) => [
        name,
        agent,
        before,
        after,
        result,
        measurement,
      ]),
      [
        ["limit-up-front-tokens", "claude", 5, 5, "over", "provider"],
        ["limit-up-front-tokens", "gemini", 0, 0, "within", undefined],
        ["limit-up-front-increase", "claude", 5, 5, "within", "provider"],
        ["limit-up-front-increase", "gemini", 0, 0, "within", undefined],
      ],
    );
    // `strata analyze` checks the last revision the same way, here without any provider count.
    writeFileSync(join(repo, "CLAUDE.md"), "");
    git("commit", "-q", "-a", "-m", "Empty it");
    const analyzed = spawnSync(
      process.execPath,
      [
        ...[cliPath, "analyze", repo, "--format", "json", "--output", join(repo, ".git", "report.json")],
        ...["--limit-up-front-tokens", "4", "--limit-measurement", "provider"],
      ],
      { encoding: "utf8" },
    );
    assert.equal(analyzed.status, 0, analyzed.stderr);
    assert.match(analyzed.stdout, /^Within all 2 limits set for this run\.$/m);
    assert.doesNotMatch(analyzed.stderr, /Limit not applied/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a limit switched off by a failed count says why, without a credential, path, or file text", async () => {
  const text = "Private instructions about project Zephyr.\n";
  const repo = fixture({ "CLAUDE.md": text });
  const moved = `${repo}-moved`;
  try {
    const head = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const key = "anthropic-test-key";
    const reasonWith = async (fetchImpl, run = cliStub({})) => {
      const delta = await compareGitCommitsWithProviders(repo, head, head, {
        providerPlan: resolvePrecisePlan({ env: { ...noKeys, ANTHROPIC_API_KEY: key }, run, fetchImpl }),
      });
      const checks = checkLimits(
        [{ name: "limit-up-front-tokens", agent: "claude", value: 1 }],
        limitFigures(delta, "provider"),
      );
      assert.deepEqual(
        checks.map(({ result, uncounted }) => [result, uncounted]),
        [["no-count", "estimate"]],
      );
      const [message] = limitMessages(checks, delta.providerMeasurements);
      const [annotation] = limitAnnotations(checks, "error", delta.providerMeasurements);
      const reason = message.split("fell back to the byte estimate in this run: ")[1];
      assert.ok(annotation.startsWith("::warning title=Strata context limit not applied::"));
      assert.ok(annotation.endsWith(reason), annotation);
      const recorded = JSON.stringify(delta.providerMeasurements);
      for (const secret of [key, "Zephyr", "CLAUDE.md", repo, head]) {
        assert.ok(!message.includes(secret) && !recorded.includes(secret), secret);
      }
      return reason;
    };
    // The endpoint's error code is kept, but not its message, which could repeat what was sent.
    const rejected = async (_url, init) =>
      new Response(
        JSON.stringify({ error: { type: "authentication_error", message: `bad key ${key}: ${init.body}` } }),
        { status: 401 },
      );
    assert.equal(
      await reasonWith(rejected, () => "missing"),
      "the Anthropic CLI (`ant`) is not installed; ANTHROPIC_API_KEY failed: claude token count request failed with HTTP 401 (authentication_error: the credential was rejected).",
    );
    // Git's own message names the repository's path, so it is not repeated either.
    const { fetchImpl } = countServer();
    const vanishing = async (url, init) => {
      const response = await fetchImpl(url, init);
      renameSync(repo, moved);
      return response;
    };
    assert.equal(
      await reasonWith(vanishing),
      "no signed-in Anthropic account: run `ant auth login`; ANTHROPIC_API_KEY failed: a file version could not be read or counted.",
    );
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(moved, { recursive: true, force: true });
  }
});

test("a method that fails after sending some files still discloses where they went", async () => {
  const repo = fixture({ "CLAUDE.md": "Claude instructions.\n", "AGENTS.md": "Shared instructions.\n" });
  try {
    const { fetchImpl } = countServer();
    const rejectShared = async (url, init) =>
      requestText(JSON.parse(init.body)).startsWith("Shared")
        ? new Response("{}", { status: 400 })
        : fetchImpl(url, init);
    const report = await analyzeRepository(repo, {
      providerPlan: resolvePrecisePlan({
        env: { ...noKeys, ANTHROPIC_API_KEY: "anthropic-test-key" },
        run: cliStub({}),
        fetchImpl: rejectShared,
      }),
    });
    const [claude] = report.providerMeasurements;
    assert.equal(claude.accuracy, "estimate");
    assert.deepEqual(claude.alsoSentTo, ["api.anthropic.com"]);
    const html = renderHtml(report);
    assert.match(html, /Text sent to: api\.anthropic\.com \(Claude\)/);
    assert.equal(
      runReport(html)("counting-rows").children[0].children[2].textContent,
      "count failed after text was sent to api.anthropic.com",
    );
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("blank instruction files count as zero without a request", async () => {
  const repo = fixture({ "CLAUDE.md": "", "AGENTS.md": "  \n\t\n" });
  try {
    const { requests, fetchImpl } = countServer();
    const notices = [];
    const report = await analyzeRepository(repo, {
      providerPlan: resolvePrecisePlan({ env: noKeys, run: signedIn, fetchImpl }),
      onNotice: (line) => notices.push(line),
    });
    // Nothing is sent, not even the wrapper probe, so no host is named as a recipient.
    assert.equal(requests.length, 0);
    assert.ok(
      notices.includes("Claude instruction files are all empty; no instruction text sent."),
      notices.join("\n"),
    );
    const [claude] = report.providerMeasurements;
    assert.equal(claude.accuracy, "api-counted");
    assert.equal(claude.recipient, undefined);
    assert.equal(claude.wrapperTokens, undefined);
    assert.equal(expandRevisions(report)[0].providerTokenTotals.claude, 0);
    assert.doesNotMatch(renderHtml(report), /Text sent to/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("Claude text goes to Google Cloud only without an Anthropic account or key", () => {
  const ran = [];
  const run = (command, args) => {
    ran.push(`${command} ${args.join(" ")}`);
    return cliStub({
      "gcloud config get-value project": "strata-test-project",
      "gcloud auth print-access-token": "gcloud-session-token",
    })(command, args);
  };
  const withKey = resolvePrecisePlan({
    env: { ...noKeys, ANTHROPIC_API_KEY: "anthropic-test-key" },
    run,
  }).methods.claude();
  assert.ok(!withKey.some((method) => method.kind === "vertex-claude"));
  assert.ok(!ran.some((command) => command.startsWith("gcloud")), "gcloud is not even run");
  const withoutKey = resolvePrecisePlan({ env: noKeys, run }).methods.claude();
  assert.equal(withoutKey.find((method) => method.kind !== "unavailable").kind, "vertex-claude");
});

test("credential problems are named precisely", () => {
  const apache = resolvePrecisePlan({
    env: noKeys,
    run: (command, args) =>
      command === "ant" && args[0] === "-version"
        ? { output: "Apache Ant(TM) version 1.10.14 compiled on August 16 2023" }
        : { output: null },
  }).methods.claude();
  assert.match(apache[0].reason, /Apache Ant, not the Anthropic CLI/);
  const signedOut = resolvePrecisePlan({
    env: noKeys,
    run: (command, args) =>
      command === "ant" && args[0] === "--version" ? { output: "ant version 1.41.0" } : { output: null },
  }).methods.claude();
  assert.equal(signedOut[0].reason, "no signed-in Anthropic account: run `ant auth login`");
  const badKey = resolvePrecisePlan({ env: { ...noKeys, ANTHROPIC_API_KEY: "sk-ant\nsplit" }, run: cliStub({}) });
  assert.ok(
    badKey.methods
      .claude()
      .some((method) => method.reason === "ANTHROPIC_API_KEY contains characters an HTTP header cannot carry"),
  );
});

test("the count cache merges with counts another run saved meanwhile", () => {
  const directory = mkdtempSync(join(tmpdir(), "strata-cache-"));
  try {
    const path = join(directory, "provider-counts.json");
    const first = fileCountCache(path);
    const second = fileCountCache(path);
    first.set("anthropic\0m\0a", 1);
    second.set("anthropic\0m\0b", 2);
    first.save();
    second.save();
    const reopened = fileCountCache(path);
    assert.equal(reopened.get("anthropic\0m\0a"), 1);
    assert.equal(reopened.get("anthropic\0m\0b"), 2);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("--precise explains how to install a provider CLI that is missing", () => {
  const plan = resolvePrecisePlan({ env: noKeys, run: () => "missing" });
  assert.deepEqual(plan.methods.claude()[0], { kind: "unavailable", reason: installHints.ant });
  assert.deepEqual(plan.methods.gemini()[0], { kind: "unavailable", reason: installHints.gcloud });
  assert.match(installHints.ant, /not installed.*brew install anthropics\/tap\/ant.*ant auth login/);
  assert.match(installHints.gcloud, /not installed.*gcloud auth login/);

  // The real runner, on a PATH that has Git but neither provider CLI.
  const repo = fixture();
  const bin = mkdtempSync(join(tmpdir(), "strata-bin-"));
  try {
    const gitPath = execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim();
    symlinkSync(join(gitPath, "git"), join(bin, "git"));
    const result = spawnSync(process.execPath, [cliPath, "analyze", repo, "--precise", "--format", "json", "-o", "-"], {
      encoding: "utf8",
      env: { ...process.env, ...noKeys, PATH: bin },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(
      result.stderr,
      /Skipped: the Anthropic CLI \(`ant`\) is not installed; .*brew install anthropics\/tap\/ant/,
    );
    assert.match(result.stderr, /Skipped: the Google Cloud CLI \(`gcloud`\) is not installed/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(bin, { recursive: true, force: true });
  }
});

test("strata analyze --precise reports each provider's method and what it skipped", () => {
  const repo = fixture();
  const bin = mkdtempSync(join(tmpdir(), "strata-bin-"));
  try {
    // Provider CLIs that are installed but signed out.
    for (const name of ["ant", "gcloud"]) {
      writeFileSync(join(bin, name), "#!/bin/sh\nexit 1\n");
      chmodSync(join(bin, name), 0o755);
    }
    const output = join(repo, "report.json");
    const result = spawnSync(
      process.execPath,
      [cliPath, "analyze", repo, "--precise", "--format", "json", "-o", output],
      {
        encoding: "utf8",
        env: { ...process.env, ...noKeys, PATH: `${bin}${delimiter}${process.env.PATH}` },
      },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Claude: \d+ tokens latest, byte estimate\./);
    assert.match(result.stdout, /Skipped: no signed-in Anthropic account: run `ant auth login`\./);
    assert.match(result.stdout, /Skipped: ANTHROPIC_API_KEY is not set\./);
    assert.match(result.stdout, /Codex: \d+ tokens latest, encoding-exact with o200k_base\./);
    assert.doesNotMatch(result.stderr, /Sending/);
    const report = JSON.parse(readFileSync(output, "utf8"));
    assert.deepEqual(
      report.providerMeasurements.map(({ accuracy }) => accuracy),
      ["estimate", "estimate", "encoding-exact"],
    );

    for (const [args, message] of [
      [["--tokenizer", "openai-o200k_base"], /Unknown option '--tokenizer'/],
      [["--precise", "--model", "gpt-4o"], /Unknown option '--model'/],
      [["--precise", "--codex-model", "gpt-5"], /Unknown option '--codex-model'/],
      [["--provider-api"], /Unknown option '--provider-api'/],
      [["--precise", "--claude-model", ""], /--claude-model needs a model name/],
      [["--dry-run"], /require --precise/],
    ]) {
      const invalid = spawnSync(process.execPath, [cliPath, "analyze", repo, ...args], { encoding: "utf8" });
      assert.equal(invalid.status, 2, args.join(" "));
      assert.match(invalid.stderr, message);
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(bin, { recursive: true, force: true });
  }
});

test("a failed count names the provider's error reason, never its message", async () => {
  const body = {
    error: {
      code: 403,
      message: "Enable billing on project #secret-project-42",
      status: "PERMISSION_DENIED",
      details: [{ reason: "BILLING_DISABLED", metadata: { consumer: "projects/secret-project-42" } }],
    },
  };
  const method = { kind: "vertex", model: "gemini-test", secret: "token", project: "p", location: "global" };
  const failure = await countRemoteText("gemini", method, "text", {
    fetchImpl: async () => new Response(JSON.stringify(body), { status: 403 }),
  }).catch((error) => error.message);
  assert.equal(
    failure,
    "gemini token count request failed with HTTP 403 (BILLING_DISABLED: enable billing on the Google Cloud project; Vertex AI requires it even for token counts)",
  );
  const unexplained = await countRemoteText("gemini", method, "text", {
    fetchImpl: async () => new Response("<html>Forbidden</html>", { status: 403 }),
  }).catch((error) => error.message);
  assert.equal(unexplained, "gemini token count request failed with HTTP 403");
  // The hint fits the endpoint, and only the hints Strata defines are used.
  const failWith = (kind, reason) =>
    countRemoteText("gemini", { ...method, kind }, "text", {
      fetchImpl: async () => new Response(JSON.stringify({ error: { details: [{ reason }] } }), { status: 403 }),
    }).catch((error) => error.message);
  assert.match(
    await failWith("gemini-api", "SERVICE_DISABLED"),
    /\(SERVICE_DISABLED: enable the Gemini API \(generativelanguage/,
  );
  assert.match(await failWith("vertex", "SERVICE_DISABLED"), /\(SERVICE_DISABLED: enable the Vertex AI API/);
  assert.match(await failWith("gemini-api", "constructor"), /HTTP 403 \(constructor\)$/);
});

test("the HTML report says per provider which one was counted exactly and which was estimated", async () => {
  const repo = fixture();
  try {
    const { fetchImpl } = countServer();
    const report = await analyzeRepository(repo, {
      providerPlan: resolvePrecisePlan({
        env: { ...noKeys, GEMINI_API_KEY: "gemini-test-key" },
        run: () => "missing",
        fetchImpl,
      }),
    });
    const get = runReport(renderHtml(report));
    const rows = get("counting-rows").children.map((row) =>
      row.children.map((cell) => cell.textContent || cell.children[0]?.textContent),
    );
    assert.deepEqual(rows[0], ["Claude", "Estimate", "no account or API key found"]);
    assert.deepEqual(rows[1], [
      "Gemini",
      "API count",
      "gemini-3.8-flash, counted by generativelanguage.googleapis.com with GEMINI_API_KEY",
    ]);
    assert.match(get("counting-rows").children[0].title, /ANTHROPIC_API_KEY is not set/);
    assert.ok(!renderHtml(report).includes("gemini-test-key"));
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a file that is not UTF-8 text sends nothing and leaves its provider on the estimate", async () => {
  const repo = fixture({ "CLAUDE.md": "Claude instructions.\n", "AGENTS.md": Buffer.from([0x53, 0xff, 0xfe, 0x0a]) });
  try {
    const { requests, fetchImpl } = countServer();
    const report = await analyzeRepository(repo, {
      providerPlan: resolvePrecisePlan({ env: noKeys, run: signedIn, fetchImpl }),
    });
    // AGENTS.md is read by Claude and Codex, so both use the estimate; Gemini does not read it.
    assert.equal(requests.filter((request) => request.host === "api.anthropic.com").length, 0);
    const [claude, codex] = report.providerMeasurements;
    assert.equal(claude.accuracy, "estimate");
    assert.equal(claude.alsoSentTo, undefined);
    assert.equal(
      claude.fallbacks.at(-1),
      "1 instruction file version is not valid UTF-8 text, so none were counted as text or sent",
    );
    assert.equal(codex.accuracy, "estimate");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("counts for a -latest model alias are not cached, since the alias moves", async () => {
  const repo = fixture({ "GEMINI.md": "Gemini instructions.\n" });
  const cacheDir = mkdtempSync(join(tmpdir(), "strata-cache-"));
  try {
    const run = async () => {
      const { files, fetchImpl } = countServer();
      const cache = fileCountCache(join(cacheDir, "provider-counts.json"));
      await analyzeRepository(repo, {
        providerPlan: resolvePrecisePlan({
          env: { ...noKeys, GEMINI_API_KEY: "gemini-test-key" },
          run: () => "missing",
          geminiModel: "gemini-flash-latest",
          fetchImpl,
          cache,
        }),
      });
      cache.save();
      return files().length;
    };
    assert.equal(await run(), 1);
    assert.equal(await run(), 1);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(cacheDir, { recursive: true, force: true });
  }
});

test("a provider's error message reaches neither the JSON nor the HTML report", async () => {
  const repo = fixture({ "GEMINI.md": "Gemini instructions.\n" });
  try {
    const body = {
      error: {
        code: 403,
        message: "Billing is disabled for project secret-project-42",
        details: [{ reason: "BILLING_DISABLED", metadata: { consumer: "projects/secret-project-42" } }],
      },
    };
    const report = await analyzeRepository(repo, {
      providerPlan: resolvePrecisePlan({
        env: noKeys,
        run: signedIn,
        fetchImpl: async () => new Response(JSON.stringify(body), { status: 403 }),
      }),
    });
    const [gemini] = report.providerMeasurements;
    assert.equal(gemini.accuracy, "estimate");
    assert.match(gemini.fallbacks.join("\n"), /BILLING_DISABLED/);
    for (const output of [JSON.stringify(report), renderHtml(report)]) {
      assert.doesNotMatch(output, /secret-project-42|Billing is disabled/);
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("--shareable keeps precise counts and labels and aliases every path and ID", async () => {
  const repo = fixture({ "docs/private-plan/CLAUDE.md": "Claude instructions.\n", "GEMINI.md": "Gemini.\n" });
  try {
    const { fetchImpl } = countServer({ "aiplatform.googleapis.com": 403 });
    const analyzed = await analyzeRepository(repo, {
      providerPlan: resolvePrecisePlan({
        env: { ...noKeys, GEMINI_API_KEY: "gemini-test-key" },
        run: signedIn,
        fetchImpl,
      }),
    });
    const report = redactReport(analyzed);
    assert.deepEqual(summary(report), summary(analyzed));
    assert.deepEqual(expandRevisions(report)[0].providerTokenTotals, expandRevisions(analyzed)[0].providerTokenTotals);
    // Gemini fell back from Vertex AI to the key; the recorded failure names no path or ID.
    assert.match(
      report.providerMeasurements[1].fallbacks[0],
      /failed: gemini token count request failed with HTTP 403/,
    );
    const html = renderHtml(report);
    for (const output of [JSON.stringify(report), html]) {
      assert.doesNotMatch(output, /private-plan|strata-precise-|strata-test-project/);
      for (const id of [analyzed.revisions[0].id, ...analyzed.components.map((component) => component.blob)]) {
        assert.ok(!output.includes(id), id);
      }
    }
    assert.match(
      html,
      /Shareable export: repository, folder, file, server, and plugin names and IDs are replaced with aliases\. Tool convention names/,
    );
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

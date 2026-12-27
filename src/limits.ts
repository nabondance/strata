import { signed } from "./format.js";
import type { Component } from "./model.js";
import type { ProviderMeasurementMetadata } from "./provider-count.js";
import { type SessionProvider, sessionProviderNames, sessionProviders, type UpFrontContext } from "./up-front.js";

/**
 * Opt-in token limits for `strata diff` and `strata analyze`. A limit compares a stored-text figure
 * with a number of tokens the user chose; being over it says nothing about whether the configuration
 * got worse.
 */
export const limitNames = [
  "limit-tokens",
  "limit-increase",
  "limit-up-front-tokens",
  "limit-up-front-increase",
] as const;
export type LimitName = (typeof limitNames)[number];

/**
 * What session-start limits are checked against: the byte estimate, the default, or each agent's own
 * count of the files it keeps (Codex's local count, Claude's and Gemini's with `--precise`).
 */
export const limitMeasurements = ["estimate", "provider"] as const;
export type LimitMeasurement = (typeof limitMeasurements)[number];

/**
 * Why an agent's session-start figure has no count of its own, so a limit measured with it is not
 * applied: `none` exists for the agent (Copilot, Cursor), it was `not-counted` in this run (Claude or
 * Gemini without `--precise`), its count fell back to the `estimate`, or it is `partial`, because a
 * file it keeps has no count of its own.
 */
export type UncountedReason = "none" | "not-counted" | "estimate" | "partial";

export interface Limit {
  name: LimitName;
  /** The one agent a session-start limit applies to; null applies it to every agent, or to the total. */
  agent: SessionProvider | null;
  /** Tokens. */
  value: number;
}

export interface LimitCheck {
  name: LimitName;
  /**
   * The agent whose session-start tokens were checked; null for the stored instructional text total,
   * or for a session-start limit without an agent that applied to no agent.
   */
  agent: SessionProvider | null;
  /** Tokens. */
  limit: number;
  /** Tokens at the base; null when there is no base, as in `strata analyze`, or when not applied. */
  before: number | null;
  /** Tokens at the head, or at the latest revision; null when not applied. */
  after: number | null;
  /**
   * A session-start limit without an agent that applied to no agent: `no-agent` when no agent keeps
   * text at session start, `replaced` when each that does has its own limit of the same kind.
   * `no-count` when the limit is measured with the agent's own count and it has none; see `uncounted`.
   */
  result: "within" | "over" | "no-agent" | "replaced" | "no-count";
  /** `provider` on a session-start limit checked against the agent's own count, under `--limit-measurement provider`. */
  measurement?: "provider";
  /** With `no-count`: why the agent has no count of its own. */
  uncounted?: UncountedReason;
}

const notApplied = (result: LimitCheck["result"]) =>
  result === "no-agent" || result === "replaced" || result === "no-count";
const unassigned = (result: LimitCheck["result"]) => result === "no-agent" || result === "replaced";

/**
 * Whether an agent keeps text at session start: up-front tokens or files. The one rule for which
 * agents a session-start limit without an agent covers; one that only reads on demand has nothing to limit.
 */
export function keepsUpFront(totals: { tokens: number; fileCount: number }): boolean {
  return totals.tokens > 0 || totals.fileCount > 0;
}

/** Tokens at both sides; `before` is null when there is no base, as in `strata analyze`. */
export interface LimitFigure {
  before: number | null;
  after: number;
}

/** The figures limits are checked against. */
export interface LimitFigures {
  /** In the run's measurement, the byte estimate. */
  total: LimitFigure;
  /**
   * Session-start tokens of each agent that keeps text at session start at either side: in the
   * byte estimate, or, with `measurement: "provider"`, in the agent's own count.
   */
  upFront: Map<SessionProvider, LimitFigure>;
  /** With `measurement: "provider"`: each agent that keeps text at session start but has no count of its own at the head, and why. */
  uncounted?: Map<SessionProvider, UncountedReason>;
  /** The same at the base, which only increase limits need; such an agent's figure has a `null` before. */
  uncountedBase?: Map<SessionProvider, UncountedReason>;
  /** With `measurement: "provider"`: the agents whose figure comes from their own count, at a side where they keep text. */
  ownCounted?: Set<SessionProvider>;
  measurement?: LimitMeasurement;
}

const countedAgents = ["claude", "codex", "gemini"] as const satisfies readonly SessionProvider[];

/**
 * An agent's own count of what it keeps at session start: its count of each file it keeps, plus
 * skill listings, which no provider counts and stay in the byte estimate. A file measured in source
 * bytes only adds nothing, as in the estimate, and neither does an empty file. `measured` is how the
 * agent was counted in the run, if at all; `countOf` gives a file's own count, if it has one.
 */
export function ownUpFrontTokens(
  context: UpFrontContext,
  measured: { accuracy: string } | undefined,
  countOf: (component: Component) => number | undefined,
): number | UncountedReason {
  if (!(countedAgents as readonly string[]).includes(context.provider)) return "none";
  // Not counted in this run, even when it keeps only skill listings: --precise would count it.
  if (!measured) return "not-counted";
  if (measured.accuracy === "estimate") return "estimate";
  let tokens = context.listingTokens;
  for (const component of context.files) {
    // Source-only or empty: no text to count.
    if (!component.estimatedTokens) continue;
    const count = countOf(component);
    if (count === undefined) return "partial";
    tokens += count;
  }
  return tokens;
}

const takesAgent = (name: LimitName) => name === "limit-up-front-tokens" || name === "limit-up-front-increase";
const isIncrease = (name: LimitName) => name === "limit-increase" || name === "limit-up-front-increase";

/** Read each flag's values, such as `8000` or `claude=8000`. Throws on a malformed or repeated limit. */
export function parseLimits(values: Partial<Record<LimitName, readonly string[] | undefined>>): Limit[] {
  const limits: Limit[] = [];
  for (const name of limitNames) {
    for (const raw of values[name] ?? []) {
      const match = /^(?:([a-z]+)=)?(\d{1,15})$/.exec(raw.trim());
      if (!match) {
        throw new Error(
          `--${name} must be a whole number of tokens${takesAgent(name) ? ", optionally after an agent name such as claude=" : ""}, not ${raw}`,
        );
      }
      const [, agentName, number] = match;
      if (agentName !== undefined && !takesAgent(name)) throw new Error(`--${name} does not take an agent name`);
      if (agentName !== undefined && !(sessionProviders as readonly string[]).includes(agentName)) {
        throw new Error(
          `Unknown agent ${agentName} in --${name}; use ${new Intl.ListFormat("en", { type: "disjunction" }).format(sessionProviders)}`,
        );
      }
      const agent = (agentName ?? null) as SessionProvider | null;
      if (limits.some((limit) => limit.name === name && limit.agent === agent)) {
        throw new Error(
          `--${name} is set twice${agent ? ` for ${agent}` : takesAgent(name) ? " for every agent" : ""}`,
        );
      }
      limits.push({ name, agent, value: Number(number) });
    }
  }
  return limits;
}

function check(limit: Limit, agent: SessionProvider | null, figure: LimitFigure, own: boolean): LimitCheck {
  const { before, after } = figure;
  // Increase limits always have a base: `strata analyze`, which has none, does not accept them.
  const measured = isIncrease(limit.name) ? after - (before ?? 0) : after;
  const result = measured > limit.value ? "over" : "within";
  return {
    name: limit.name,
    agent,
    limit: limit.value,
    before,
    after,
    result,
    ...(own ? { measurement: "provider" } : {}),
  };
}

/**
 * Check each limit. A session-start limit without an agent applies to every agent that keeps text at
 * session start at either side, except one given its own limit of the same kind; when that leaves no
 * agent it gives one `no-agent` or `replaced` entry, so it is never lost. A limit for one agent is checked even when
 * that agent keeps nothing at session start, as zero tokens.
 */
export function checkLimits(limits: readonly Limit[], figures: LimitFigures): LimitCheck[] {
  const checks: LimitCheck[] = [];
  for (const name of limitNames) {
    const named = limits.filter((limit) => limit.name === name);
    if (!takesAgent(name)) {
      for (const limit of named) checks.push(check(limit, null, figures.total, false));
      continue;
    }
    const own = figures.measurement === "provider";
    const keeps = (agent: SessionProvider) => figures.upFront.has(agent) || !!figures.uncounted?.has(agent);
    const general = named.find((limit) => limit.agent === null);
    let applied = false;
    for (const agent of sessionProviders) {
      const limit = named.find((candidate) => candidate.agent === agent) ?? (keeps(agent) ? general : undefined);
      if (!limit) continue;
      if (limit === general) applied = true;
      const uncounted =
        figures.uncounted?.get(agent) ?? (isIncrease(name) ? figures.uncountedBase?.get(agent) : undefined);
      if (uncounted) {
        checks.push({
          name,
          agent,
          limit: limit.value,
          before: null,
          after: null,
          result: "no-count",
          measurement: "provider",
          uncounted,
        });
        continue;
      }
      const figure = figures.upFront.get(agent) ?? { before: figures.total.before === null ? null : 0, after: 0 };
      // An agent that keeps nothing is checked as zero, which takes no count of its own.
      checks.push(check(limit, agent, figure, own && !!figures.ownCounted?.has(agent)));
    }
    if (general && !applied) {
      const result = sessionProviders.some(keeps) ? "replaced" : "no-agent";
      checks.push({ name, agent: null, limit: general.value, before: null, after: null, result });
    }
  }
  return checks;
}

const tokens = (count: number) => `${count} token${count === 1 ? "" : "s"}`;

function subject(check: LimitCheck): string {
  if (check.agent !== null) return `${sessionProviderNames[check.agent]} at session start`;
  return takesAgent(check.name) ? "every agent at session start" : "stored instructional text";
}

/** The change as a share of the base, such as " (+10.1%)", or nothing when the base had no tokens. */
function share(check: LimitCheck): string {
  const before = check.before ?? 0;
  if (before <= 0) return "";
  return ` (${signed(Math.round((((check.after ?? 0) - before) * 1000) / before) / 10)}%)`;
}

const uncountedWhy: Record<UncountedReason, string> = {
  none: "Strata has no count of its own for it",
  "not-counted": "it was not counted with its own tokens in this run; add --precise with a credential",
  estimate: "its own count fell back to the byte estimate in this run",
  partial: "a file it keeps at session start has no count of its own",
};

/** How a provider was counted in the run, as `providerMeasurements` records it. */
export type RunMeasurement = Pick<ProviderMeasurementMetadata, "provider" | "fallbacks">;

/**
 * Why an agent's count fell back, such as ": ANTHROPIC_API_KEY is not set", from the reasons the run
 * recorded. Those name a missing credential or a failed method, never a credential's value or file
 * content. It leaves out how to install a missing CLI, and that no local tokenizer exists, which no
 * one can act on.
 */
function fallbackWhy(agent: SessionProvider, measurements: readonly RunMeasurement[]): string {
  const reasons = (measurements.find(({ provider }) => provider === agent)?.fallbacks ?? [])
    .filter((reason) => !reason.startsWith("no local exact "))
    .map((reason) => (reason.includes(" failed: ") ? reason : reason.split("; ")[0]!));
  return reasons.length ? `: ${reasons.join("; ")}` : "";
}

interface LimitNote {
  over: boolean;
  text: string;
}

/** What to say about each limit passed or applied to no agent; nothing for those within. */
function limitNotes(checks: readonly LimitCheck[], measurements: readonly RunMeasurement[]): LimitNote[] {
  return checks.flatMap((check): LimitNote[] => {
    if (check.result === "within") return [];
    if (check.result === "no-count") {
      const agent = sessionProviderNames[check.agent!];
      const why = `${uncountedWhy[check.uncounted!]}${check.uncounted === "estimate" ? fallbackWhy(check.agent!, measurements) : ""}`;
      return [
        {
          over: false,
          text: `--${check.name} ${check.limit} not applied to ${agent}: --limit-measurement provider needs ${agent}'s own count, and ${why}.`,
        },
      ];
    }
    if (notApplied(check.result)) {
      const why =
        check.result === "no-agent"
          ? "none keeps text at session start"
          : "each agent that keeps text at session start has its own limit";
      return [{ over: false, text: `--${check.name} ${check.limit} applied to no agent: ${why}.` }];
    }
    const what = `${subject(check)}${check.measurement === "provider" ? ", in its own count," : ""}`;
    const delta = (check.after ?? 0) - (check.before ?? 0);
    return [
      {
        over: true,
        text: isIncrease(check.name)
          ? `${what} grew by ${tokens(delta)}${share(check)}, more than the ${check.limit} set with --${check.name}.`
          : `${what} is ${tokens(check.after ?? 0)}, more than the ${check.limit} set with --${check.name}.`,
      },
    ];
  });
}

/**
 * One line per limit that was passed or not applied, for the terminal. With the run's
 * `measurements`, a limit not applied because a count fell back also says why it did.
 */
export function limitMessages(checks: readonly LimitCheck[], measurements: readonly RunMeasurement[] = []): string[] {
  return limitNotes(checks, measurements).map(
    ({ over, text }) => `${over ? "Over limit" : "Limit not applied"}: ${text}`,
  );
}

/**
 * The same notes as GitHub Actions workflow commands: an error, or a warning under `--on-limit warn`,
 * for each limit passed, and a warning for each limit not applied.
 */
export function limitAnnotations(
  checks: readonly LimitCheck[],
  level: "error" | "warning",
  measurements: readonly RunMeasurement[] = [],
): string[] {
  const command = (text: string) => text.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
  return limitNotes(checks, measurements).map(({ over, text }) =>
    over
      ? `::${level} title=Strata context limit::${command(text)}`
      : `::warning title=Strata context limit not applied::${command(text)}`,
  );
}

/**
 * The overall result of a run's checks: `over` when a limit was passed, `within` when every limit
 * checked was met, and `none` when no limit was checked, because none was set or none applied.
 */
export function limitResult(checks: readonly LimitCheck[] | undefined): "none" | "within" | "over" {
  const checked = (checks ?? []).filter((check) => !notApplied(check.result));
  if (!checked.length) return "none";
  return checked.some((check) => check.result === "over") ? "over" : "within";
}

/** A one-line summary of the checks, such as "Over 1 of 3 limits set for this run." */
export function limitSummary(checks: readonly LimitCheck[]): string {
  const over = checks.filter((check) => check.result === "over").length;
  const unused = checks.filter((check) => unassigned(check.result)).length;
  const uncounted = checks.filter((check) => check.result === "no-count").length;
  const within = checks.length - over - unused - uncounted;
  const limits = `${checks.length} limit${checks.length === 1 ? "" : "s"}`;
  if (!over && !within) {
    if (uncounted) {
      return checks.length === 1
        ? "The 1 limit set for this run was not applied."
        : `None of the ${limits} set for this run was applied.`;
    }
    return checks.length === 1
      ? "The 1 limit set for this run applied to no agent."
      : `None of the ${limits} set for this run applied to an agent.`;
  }
  const lead = over
    ? `Over ${over} of ${limits}`
    : within === checks.length
      ? `Within ${checks.length === 1 ? "the" : "all"} ${limits}`
      : `Within ${within} of ${limits}`;
  const notes = [
    ...(unused ? [`${unused} applied to no agent`] : []),
    ...(uncounted ? [`${uncounted} not applied without an agent's own count`] : []),
  ];
  return `${lead} set for this run${notes.map((note) => `; ${note}`).join("")}.`;
}

/** The Markdown table of checks for `strata diff`. */
export function limitLines(checks: readonly LimitCheck[]): string[] {
  if (!checks.length) return [];
  const over = checks.some((check) => check.result === "over");
  const summary = limitSummary(checks);
  const results: Record<LimitCheck["result"], string> = {
    over: "**Over**",
    within: "Within",
    "no-agent": "Not applied: no agent keeps text at session start",
    replaced: "Not applied: each agent has its own limit",
    "no-count": "Not applied: no count of its own",
  };
  const rows = checks.map((check) => {
    const what = subject(check);
    const label = `${what[0]!.toUpperCase()}${what.slice(1)}${check.measurement === "provider" && check.result !== "no-count" ? " (own count)" : ""}${isIncrease(check.name) ? ", increase" : ""}`;
    const measured =
      check.after === null
        ? "—"
        : isIncrease(check.name)
          ? `${signed(check.after - (check.before ?? 0))}${share(check)}`
          : check.before === null
            ? String(check.after)
            : `${check.before} → ${check.after}`;
    return `| ${label} | ${measured} | ${check.limit} | ${results[check.result]} |`;
  });
  return [
    over ? `**${summary}**` : summary,
    "",
    "| Limit | Measured | Set to | Result |",
    "| --- | ---: | ---: | --- |",
    ...rows,
    "",
    "These limits were set for this run. Being over one means a figure passed the number chosen for it, not that the configuration got worse.",
    "",
    ...(checks.some((check) => check.measurement === "provider")
      ? [
          "Session-start limits marked own count use the agent's own count of the files it keeps, plus skill listings in the byte estimate. The other limits use the byte estimate.",
          "",
        ]
      : []),
  ];
}

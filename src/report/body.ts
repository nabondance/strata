import { brandUrl, markSvg } from "../brand.js";
import type { Report } from "../model.js";
import { textRecipients } from "../provider-count.js";
import { providerName } from "../provider-counting.js";
import type { ReportOrigin } from "../report.js";
import { escapeHtml } from "./escape-html.js";
import { tokenAdjective } from "./token-adjective.js";

/** The page markup: the masthead and every panel, empty until the script fills them. */
export function reportBody(report: Report, origin?: ReportOrigin): string {
  const adjective = tokenAdjective(report);
  const accuracyLabels = { "api-counted": "API", "encoding-exact": "local exact", estimate: "estimate" } as const;
  const measured = report.providerMeasurements ?? [];
  // Only Codex is counted without --precise, and it never sends text, so the note is for --precise runs.
  const precise = measured.some(({ provider }) => provider !== "codex");
  const sentTo = measured.filter((entry) => textRecipients(entry).length);
  const providerColumns = measured
    .map(
      (measured) =>
        `<th class="num" title="${escapeHtml([measured.accuracy, measured.model, measured.method, measured.credential].filter(Boolean).join(" · "))}">${providerName[measured.provider]} ${accuracyLabels[measured.accuracy]}</th>`,
    )
    .join("");
  const providerNote = [
    measured.length > 1 ? "Provider columns are each provider's own count and are never added together." : "",
    sentTo.length
      ? `Text sent to: ${sentTo.map((entry) => `${escapeHtml(textRecipients(entry).join(" and "))} (${providerName[entry.provider]})`).join(", ")}.`
      : precise
        ? "No text was sent to a provider."
        : "",
  ]
    .filter(Boolean)
    .join(" ");

  return `  <header>
    <div class="masthead">
      <div class="header-top"><a class="brand" href="${brandUrl}" target="_blank" rel="noopener noreferrer" title="Strata on npm">${markSvg(30)}<span class="wordmark">STRATA</span></a></div>
      <h1 id="repo"></h1>
      <p class="repo-meta"><span id="repo-meta"></span><span id="repo-ignore" hidden></span></p>
      <div class="stats">
        <div class="stat"><span>Selected revision</span><strong id="date"></strong></div>
        <div class="stat"><span id="tokens-label">${adjective} tokens</span><strong id="tokens"></strong></div>
        <div class="stat"><span>Tracked components</span><strong id="components"></strong><small class="stat-note" id="components-linked"></small></div>
        <div class="stat"><span>Last change</span><strong id="delta"></strong><small class="stat-note" id="delta-when"></small></div>
      </div>
    </div>
    <div class="silhouette" id="silhouette" aria-hidden="true"></div>
  </header>
  <main>
    <p class="notice warning" id="shallow" hidden>Shallow clone: earlier history is missing.</p>
    <p class="notice warning" id="plugins-left-out" hidden>Partial clone: plugin manifests and marketplace files are not read, so the plugin results may be incomplete. A full clone includes them.</p>
    <p class="notice warning" id="submodules" hidden></p>
    ${report.privacy.mode === "shareable" ? '<p class="notice">Shareable export: repository, folder, file, server, and plugin names and IDs are replaced with aliases. Tool convention names such as <code>.claude</code> and <code>AGENTS.md</code> are kept.</p>' : ""}
    <section class="panel empty-state" id="empty-state" aria-labelledby="empty-heading" hidden></section>
    <details class="notice" id="counting-notice"><summary>Stored text, not session context · how tokens are counted<span class="counting-summary" id="counting-summary"></span></summary><p id="method"></p><table class="counting" id="counting" hidden><tbody id="counting-rows"></tbody></table><p id="counting-note" hidden></p></details>
    <p class="notice submodule-note" id="submodules-unchecked" hidden></p>
    <div id="report-panels">
    <nav class="provider-tabs" id="provider-tabs" aria-label="Configuration view"></nav>
    <p class="view-note" id="view-note"></p>
    <div class="measure-switch" id="measure-switch" role="group" aria-label="Count with" hidden></div>
    <section class="panel">
      <div class="panel-head"><h2>Stored instruction history</h2><div class="revision" id="revision"></div></div>
      <div class="legend" id="legend"></div>
      <div class="measure-switch chart-spacing" id="chart-spacing" role="group" aria-label="Space the bars by"></div>
      <div class="history-plot" id="history-plot">
        <div class="history-ticks" id="chart-ticks" aria-hidden="true"></div>
        <div class="chart-scroll"><div class="chart" id="chart"></div><div class="chart-brush" id="chart-brush" aria-hidden="true" hidden></div></div>
        <div class="history-tip" id="chart-tip" aria-hidden="true" hidden></div>
        <input id="slider" type="range" aria-label="Select revision">
        <div class="timeline-meta"><span id="timeline-start"></span><span class="history-dates" id="timeline-dates" aria-hidden="true"></span><span id="timeline-end"></span></div>
        <div class="chart-overview" id="chart-overview" hidden>
          <div class="overview-strip" id="overview-strip"><div class="overview-plot" id="overview-plot" aria-hidden="true"></div><div class="overview-window" id="overview-window" role="slider" tabindex="0" aria-label="Zoomed range" aria-valuemin="0" aria-valuemax="100"></div></div>
          <div class="overview-meta"><span id="overview-start"></span><span id="overview-note"></span><span id="overview-end"></span></div>
        </div>
        <p class="history-steps" id="chart-steps" hidden></p>
      </div>
    </section>
    <section class="panel" aria-labelledby="treemap-heading">
      <h2 id="treemap-heading">Configuration at this revision</h2>
      <div class="legend" id="treemap-legend" hidden></div>
      <div class="treemap" id="treemap" role="group" aria-label="Token-size treemap of instructional components"></div>
      <p class="treemap-hover" id="treemap-hover" aria-live="polite"></p>
    </section>
    <section class="panel" aria-labelledby="map-heading">
      <div class="panel-head"><h2 id="map-heading">Configuration map</h2><div class="map-tools" role="group" aria-label="Folders"><button type="button" id="map-expand">Open all folders</button><button type="button" id="map-collapse">Close all folders</button></div></div>
      <div class="legend"><span title="The arrow points at the imported file."><i class="map-key"></i>Claude @path import</span><span><i class="map-key dashed"></i>Import to or from a closed folder</span><span><i class="swatch hollow"></i>Source-only file or folder, measured in bytes</span></div>
      <div class="config-map" id="config-map" role="tree" aria-labelledby="map-heading"></div>
      <p class="treemap-hover" id="map-hover" aria-live="polite"></p>
    </section>
    <details class="panel" id="age-panel" hidden>
      <summary><h2>Instruction age</h2><span class="summary-count" id="age-count"></span></summary>
      <p class="muted">Instruction text still present, layered by the period it was added, oldest at the bottom.</p>
      <details class="notice"><summary>How instruction age is measured</summary><p>Lines are matched by their exact text in every instruction file, so a line moved into a skill keeps its age, and an edited line starts again. Text removed and later restored counts as new, including a file that leaves and rejoins because an import was dropped and restored. Weighed by the bytes of nonblank lines, and always across all files, whatever the view. Periods follow author dates.</p></details>
      <div class="legend age-legend" id="age-legend"></div>
      <div class="chart-scroll"><div class="chart age-chart" id="age-chart" role="group" aria-label="Instruction text by the period it was added"></div></div>
      <div class="timeline-meta"><span id="age-start"></span><span id="age-end"></span></div>
      <p class="muted" id="age-note"></p>
    </details>
    <details class="panel" id="upfront-panel" hidden>
      <summary><h2>At session start</h2><span class="summary-count" id="upfront-count"></span></summary>
      <p class="muted">For a session opened at the repository root.</p>
      <div class="table-wrap"><table><thead><tr><th>Agent</th><th class="num" title="Files read when the session opens">Files</th><th class="num" title="Root instructions, always-on rules, and the files that root instructions and rules import">Instructions</th><th class="num" title="Each skill's name and description; the rest of a skill is read when it is used">Skill summaries</th><th class="num" title="Instructions plus skill summaries: everything read when the session opens">Total at start</th><th class="num" title="Skills, scoped rules, commands, agents, and instructions in subfolders">When needed</th></tr></thead><tbody id="upfront-rows"></tbody></table></div>
      <p class="muted" id="upfront-note" style="white-space: pre-line"></p>
      <div class="table-wrap" id="upfront-files-wrap" hidden><table><thead><tr><th>Read at start</th><th>Kind</th><th class="num">Tokens</th></tr></thead><tbody id="upfront-files"></tbody></table></div>
    </details>
    <details class="panel" id="skills-panel">
      <summary><h2>Skill bundles</h2><span class="summary-count" id="skill-count"></span></summary>
      <div class="table-wrap"><table><thead><tr><th>Skill</th><th>Provider</th><th>Main file</th><th class="num" title="Tokens in SKILL.md, read when the skill is used">Full text</th><th class="num" title="Name and description, seen before the skill is used">Summary</th><th class="num">Extra files</th><th class="num">Extra bytes</th></tr></thead><tbody id="skill-groups"></tbody></table></div>
      <p class="muted" id="listing-note"></p>
      <button class="skill-toggle" id="skill-toggle" type="button" aria-expanded="false" hidden></button>
    </details>
    <details class="panel" id="imports-panel" hidden>
      <summary><h2>Claude imports</h2><span class="summary-count" id="imports-count"></span></summary>
      <p class="muted">Files that CLAUDE.md, CLAUDE.local.md, AGENTS.md, and Claude rules pull in with @path, up to four levels deep.</p>
      <div class="table-wrap"><table><thead><tr><th>File</th><th class="num">Line</th><th>Imports</th><th class="num" title="1 means imported directly by the starting file">Depth</th><th>Status</th></tr></thead><tbody id="imports"></tbody></table></div>
      <button class="more" id="imports-more" type="button" hidden></button>
    </details>
    <details class="panel" id="mcp-panel" hidden>
      <summary><h2>MCP servers</h2><span class="summary-count" id="mcp-count"></span></summary>
      <details class="notice"><summary>Defined, not necessarily loaded</summary><p>Some tools ask before starting a project server and others start it once the folder is trusted, and user configuration is outside Git. Strata never starts a server, so the tool definitions a server sends are not measured.</p></details>
      <div class="table-wrap"><table><thead><tr><th>Server</th><th title="Local starts a process on your machine; remote connects to a URL">Runs</th><th>Defined in</th><th>Provider</th></tr></thead><tbody id="mcp-servers"></tbody></table></div>
      <button class="more" id="mcp-servers-more" type="button" hidden></button>
    </details>
    <details class="panel" id="plugins-panel" hidden>
      <summary><h2>Agent plugins</h2><span class="summary-count" id="plugins-count"></span></summary>
      <details class="notice"><summary>Named, not necessarily loaded</summary><p>Enabled does not mean installed, and a plugin defined in this repository does nothing until something enables it. Strata does not fetch a plugin or estimate what one outside Git adds.</p></details>
      <div class="table-wrap"><table><thead><tr><th>Plugin</th><th>State</th><th>Named in</th><th>For</th></tr></thead><tbody id="plugins"></tbody></table></div>
      <button class="more" id="plugins-more" type="button" hidden></button>
    </details>
    <section class="panel" aria-labelledby="compare-heading">
      <h2 id="compare-heading">Compare revisions</h2>
      <div class="compare-controls">
        <label>Baseline revision<select id="baseline"></select></label>
        <label>Target revision<select id="target"></select></label>
      </div>
      <p class="muted compare-span" id="compare-span"></p>
      <div class="compare-summary">
        <span><span id="compare-tokens-label">${adjective} stored-text tokens</span><strong id="compare-tokens"></strong></span>
        <span>Tracked files<strong id="compare-files"></strong></span>
        <span id="compare-kept-wrap" hidden title="Instruction text at the baseline revision that is still present, line for line, at the target revision, across all files"><span id="compare-kept-label">Instruction text kept</span><strong id="compare-kept"></strong><small class="compare-kept-bytes" id="compare-kept-bytes"></small></span>
        <span id="compare-mcp-wrap" hidden>MCP servers<strong id="compare-mcp"></strong></span>
        <span id="compare-plugins-wrap" hidden>Plugin references<strong id="compare-plugins"></strong></span>
        <span id="compare-listing-wrap" hidden><span id="compare-listing-label">Skill summary tokens</span><strong id="compare-listing"></strong></span>
      </div>
      <div class="muted compare-mcp-names" id="compare-mcp-names" hidden></div>
      <div class="muted compare-mcp-names" id="compare-plugin-names" hidden></div>
      <div class="grid">
        <div class="compare-section"><h3>By provider</h3><div class="table-wrap"><table><thead><tr><th>Provider</th><th class="num">Δ files</th><th class="num">Δ tokens</th></tr></thead><tbody id="compare-providers"></tbody></table></div></div>
        <div class="compare-section"><h3>By category</h3><div class="table-wrap"><table><thead><tr><th>Category</th><th class="num">Δ files</th><th class="num">Δ tokens</th></tr></thead><tbody id="compare-categories"></tbody></table></div></div>
      </div>
      <div class="compare-section"><h3>Changed components</h3><div class="table-wrap"><table><thead><tr><th>Path</th><th>Provider</th><th>Category</th><th>Change</th><th class="num">Δ tokens</th><th class="num">Δ summary</th></tr></thead><tbody id="compare-components"></tbody></table></div><button class="more" id="compare-components-more" type="button" hidden></button><p class="muted" id="compare-moved" hidden>A moved file can appear as a removal plus an addition.</p></div>
    </section>
    <details class="panel" id="files-panel"${precise ? " open" : ""}>
      <summary><h2>Tracked components</h2><span class="summary-count" id="files-total"></span></summary>
      <div class="inventory-controls">
        <label>Provider<select id="provider-filter"><option value="">All providers</option></select></label>
        <label>Category<select id="category-filter"><option value="">All categories</option></select></label>
        <label class="search">Path search<input id="path-search" type="search" placeholder="Filter by path" autocomplete="off"></label>
        <button id="clear-filters" type="button">Clear filters</button>
      </div>
      <p class="inventory-count" id="inventory-count" aria-live="polite" hidden></p>
      ${providerNote ? `<p class="muted provider-note">${providerNote}</p>` : ""}
      <div class="table-wrap"><table><thead><tr><th>Path</th><th>Provider</th><th>Category</th><th class="num">Tokens</th><th class="num">Bytes</th>${providerColumns}</tr></thead><tbody id="files"></tbody></table></div><button class="more" id="files-more" type="button" hidden></button></details>
    </div>
    <footer>Made with <a href="${brandUrl}" target="_blank" rel="noopener noreferrer">Strata</a>${origin ? ` ${escapeHtml(origin.version)} on ${escapeHtml(origin.date)}` : ""}.</footer>
  </main>`;
}

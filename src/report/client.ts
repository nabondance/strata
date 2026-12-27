import { categories } from "../adapters.js";
import { compareRevisions } from "../compare.js";
import { configMap } from "../config-map.js";
import { expandRevisions, fillRevisions } from "../expand.js";
import { importLinks } from "../import-links.js";
import { instructionAgePeriods, instructionAges, sharePercent } from "../instruction-age.js";
import type { Report } from "../model.js";
import { categoryColors, categoryInk, categoryShade, categoryShadeInk } from "../palette.js";
import { providerName } from "../provider-counting.js";
import { providerReads, viewRevision } from "../provider-view.js";
import { countedDeltas, storedOnce } from "../stored-once.js";
import {
  timelineBuckets,
  timelineDateTicks,
  timelineEdges,
  timelinePosition,
  timelineRevision,
  timelineScale,
  timelineSpan,
  timelineStepsNote,
  timelineTimeBars,
  timelineZoom,
} from "../timeline.js";
import { layoutTreemap, shorterTreemapNames, treemapNames } from "../treemap.js";
import { sessionProviderNames, upFrontContext } from "../up-front.js";
import { ageScript } from "./client/age.js";
import { compareScript } from "./client/compare.js";
import { emptyScript } from "./client/empty.js";
import { filesScript } from "./client/files.js";
import { historyScript } from "./client/history.js";
import { importsScript } from "./client/imports.js";
import { labelsScript } from "./client/labels.js";
import { mapScript } from "./client/map.js";
import { renderScript } from "./client/render.js";
import { silhouetteScript } from "./client/silhouette.js";
import { skillsScript } from "./client/skills.js";
import { startScript } from "./client/start.js";
import { stateScript } from "./client/state.js";
import { treemapScript } from "./client/treemap.js";
import { upFrontScript } from "./client/up-front.js";
import { viewsScript } from "./client/views.js";
import { tokenAdjective } from "./token-adjective.js";

/** The panel parts, in the order the report joins them; a test joins them in reverse to show order does not matter. */
export const panelScripts = [
  historyScript,
  viewsScript,
  filesScript,
  treemapScript,
  skillsScript,
  mapScript,
  importsScript,
  labelsScript,
  upFrontScript,
  compareScript,
  ageScript,
  renderScript,
  silhouetteScript,
  emptyScript,
];

/**
 * The report's script. Its parts share one scope. The data block and the shared state come first; the panel parts
 * after them only declare state and functions, so their order does not matter; the start part runs last.
 */
export function clientScript(report: Report, panels: readonly string[] = panelScripts): string {
  const serialized = JSON.stringify(report)
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
  const categoryNames = JSON.stringify(categories);
  const compareSource = compareRevisions.toString();
  const fillSource = fillRevisions.toString();
  const expandSource = expandRevisions.toString();
  const treemapSource = layoutTreemap.toString();
  const viewSource = viewRevision.toString();
  const readsSource = providerReads.toString();
  const timelineSource = timelineBuckets.toString();
  const importsSource = importLinks.toString();
  const upFrontSource = upFrontContext.toString();
  const mapSource = configMap.toString();
  const agesSource = instructionAges.toString();
  const periodsSource = instructionAgePeriods.toString();
  const shareSource = sharePercent.toString();
  const data = `    const data = ${serialized};
    const categories = ${categoryNames};
    const fillRevisions = ${fillSource};
    const expandRevisions = ${expandSource};
    const storedOnce = ${storedOnce.toString()};
    const countedDeltas = ${countedDeltas.toString()};
    const compareRevisions = ${compareSource};
    const providerReads = ${readsSource};
    const viewRevision = ${viewSource};
    const timelineBuckets = ${timelineSource};
    const timelineScale = ${timelineScale.toString()};
    const timelineDateTicks = ${timelineDateTicks.toString()};
    const timelineStepsNote = ${timelineStepsNote.toString()};
    const timelineEdges = ${timelineEdges.toString()};
    const timelineTimeBars = ${timelineTimeBars.toString()};
    const timelinePosition = ${timelinePosition.toString()};
    const timelineRevision = ${timelineRevision.toString()};
    const timelineZoom = ${timelineZoom.toString()};
    const timelineSpan = ${timelineSpan.toString()};
    const importLinks = ${importsSource};
    const upFrontContext = ${upFrontSource};
    const configMap = ${mapSource};
    const instructionAges = ${agesSource};
    const instructionAgePeriods = ${periodsSource};
    const sharePercent = ${shareSource};
    const agentNames = ${JSON.stringify(sessionProviderNames)};
    const hierarchy = d3.hierarchy;
    const treemap = d3.treemap;
    const layoutTreemap = ${treemapSource};
    const treemapNames = ${treemapNames.toString()};
    const shorterTreemapNames = ${shorterTreemapNames.toString()};
    const providerColumns = (data.providerMeasurements ?? []).map((measured) => measured.provider);
    const colors = ${JSON.stringify(categoryColors)};
    const inks = ${JSON.stringify(categoryInk)};
    const shades = ${JSON.stringify(categoryShade)};
    const shadeInks = ${JSON.stringify(categoryShadeInk)};
    const tokenAdjective = ${JSON.stringify(tokenAdjective(report))};
    const providerNames = ${JSON.stringify(providerName)};`;
  return [data, stateScript, ...panels, startScript].join("\n\n");
}

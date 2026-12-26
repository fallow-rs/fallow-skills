import { plural } from "./plural.ts";
import type { ProjectRef } from "./contracts.ts";
import { boolean, isRecord, number, record, string, type Json } from "./json.ts";

export interface ImpactTotals {
  total: number;
  deadCode: number | null;
  complexity: number | null;
  duplication: number | null;
}

/** The local Impact history of one project, read from `fallow project impact --format json`. */
export interface Impact {
  project: ProjectRef;
  enabled: boolean;
  /** When tracking recorded its first run. Null when the history is empty. */
  since: string | null;
  /** The newest full-project run. Null until fallow records one. */
  latest: ImpactTotals | null;
  /** Findings now minus findings in the full-project run before it. Negative is better. */
  change: number | null;
  /** Findings that disappeared while tracking was on. Null until fallow has a run to compare with. */
  cleared: number | null;
  /** Commits that the gate blocked and that passed later. */
  contained: number | null;
}

/** The command that turns on tracking for one project. Only the user may run it. */
export const IMPACT_ENABLE_COMMAND = "fallow project impact enable";

const toTotals = (value: unknown): ImpactTotals | null => {
  if (!isRecord(value)) return null;
  // Fallow 3 names the field `total_issues`.
  const total = number(value["total_findings"]) ?? number(value["total_issues"]);
  if (total === null) return null;
  return {
    total,
    deadCode: number(value["dead_code"]),
    complexity: number(value["complexity"]),
    duplication: number(value["duplication"]),
  };
};

const toCleared = (raw: Json): number | null => {
  const cleared = number(raw["resolved_total"]);
  return cleared === 0 && raw["attribution_active"] === false ? null : cleared;
};

export const toImpact = (raw: Json, project: ProjectRef): Impact => ({
  project,
  enabled: boolean(raw["enabled"]) ?? false,
  since: string(raw["first_recorded"]),
  latest: toTotals(raw["project_surfacing"]),
  change: number(record(raw["project_trend"])["total_delta"]),
  cleared: toCleared(raw),
  contained: number(raw["containment_count"]),
});

/** The trend in words, without the number: the view shows the number next to it. */
export const changeLabel = (change: number): string => {
  if (change === 0) return "Same as previous scan";
  return change < 0 ? "Fewer than previous scan" : "More than previous scan";
};

export const impactSummary = (impact: Impact) => ({
  project: impact.project,
  enabled: impact.enabled,
  trackedSince: impact.since,
  findingsInLatestFullScan: impact.latest,
  changeSincePreviousFullScan: impact.change,
  findingsCleared: impact.cleared,
  commitsBlockedThenCleared: impact.contained,
  ...(impact.enabled
    ? {}
    : {
        enable: IMPACT_ENABLE_COMMAND,
        guidance: "Impact is off. Tell the user the enable command. Do not run it without their approval.",
      }),
});

const latestText = (impact: Impact): string =>
  impact.latest === null
    ? "No full-project scan is recorded yet."
    : `${plural(impact.latest.total, "finding")} in the latest full scan.`;

const changeText = (change: number | null): string[] =>
  change === null ? [] : [change === 0 ? "Same as the previous scan." : `${Math.abs(change)} ${changeLabel(change).toLowerCase()}.`];

export const impactText = (impact: Impact): string =>
  [
    `Fallow Impact for ${impact.project.name}.`,
    ...(impact.enabled ? [] : [`Tracking is off. The user can turn it on with \`${IMPACT_ENABLE_COMMAND}\`.`]),
    latestText(impact),
    ...changeText(impact.change),
    impact.cleared === null
      ? "Fallow counts cleared findings from the next scan."
      : `${plural(impact.cleared, "finding")} cleared while tracking.`,
  ].join(" ");

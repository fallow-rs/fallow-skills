import { CATEGORY_ORDER, emptyCategoryCounts } from "./categories.ts";
import type {
  AuditResult,
  CloneInstance,
  Finding,
  FindingAction,
  Hotspot,
  Level,
  ProjectRef,
  Report,
  Score,
  Target,
  Vitals,
} from "./contracts.ts";
import { array, boolean, isRecord, number, record, string, type Json } from "./json.ts";
import { relativePath } from "./path.ts";
import { complexityRule, isComplexityRule, DUPLICATION_RULE, ruleForId, ruleForKey, type RuleInfo } from "./rules.ts";

/** The app renders at most this many findings; counts still cover every finding. */
const REPORT_FINDINGS_LIMIT = 1500;

const SHELL_SAFE = /^[\w@%+=:,./-]+$/;

const quote = (value: string): string =>
  SHELL_SAFE.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;

const toLevel = (value: unknown): Level => {
  if (value === "error" || value === "critical") return "error";
  if (value === "warn" || value === "warning" || value === "high" || value === "moderate")
    return "warn";
  return "info";
};

const LEVEL_RANK: Record<Level, number> = { error: 0, warn: 1, info: 2 };

/**
 * Names and paths come from the analyzed repository and reach the model. Remove control
 * characters and line breaks, keep backticks out of code spans, and cap the length.
 */
const clean = (text: string, max: number): string => {
  const flat = text
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ")
    .replace(/`/g, "'")
    .trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

const cleanOrNull = (text: string | null, max: number): string | null =>
  text === null ? null : clean(text, max);

/** Makes a fallow path repo-relative with forward slashes, whatever form fallow printed. */
export const repoPath = (root: string, path: string): string => clean(relativePath(root, path), 400);

const toActions = (value: unknown): FindingAction[] =>
  array(value)
    .filter(isRecord)
    .map((action) => ({
      type: string(action["type"]) ?? "action",
      description: string(action["description"]) ?? "",
      autoFixable: boolean(action["auto_fixable"]) ?? false,
      comment: string(action["comment"]),
    }))
    .filter((action) => action.description.length > 0);

const firstImporter = (item: Json): Json => record(array(item["imported_from"])[0]);

const symbolOf = (item: Json): string | null => {
  const symbol =
    string(item["export_name"]) ??
    string(item["type_name"]) ??
    string(item["member_name"]) ??
    string(item["package_name"]) ??
    string(item["specifier"]) ??
    string(item["component_name"]) ??
    string(item["name"]);
  return cleanOrNull(symbol, 160);
};

const pathOf = (item: Json): string | null =>
  string(item["path"]) ??
  string(item["from_path"]) ??
  string(item["file"]) ??
  string(array(item["files"])[0]) ??
  string(firstImporter(item)["path"]);

const code = (value: string): string => `\`${value}\``;

interface MessageContext {
  info: RuleInfo;
  item: Json;
  symbol: string | null;
  parent: string | null;
}

type MessageFormatter = (context: MessageContext) => string;

const exportMessage: MessageFormatter = ({ info, item, symbol }): string => {
  const name = code(symbol ?? "?");
  return item["is_type_only"] === true || info.rule === "unused-type"
    ? `Type export ${name} is never imported.`
    : `Export ${name} is never imported.`;
};

const memberMessage: MessageFormatter = ({ symbol, parent }): string =>
  parent === null
    ? `Member ${code(symbol ?? "?")} is never used.`
    : `Member ${code(`${parent}.${symbol ?? "?"}`)} is never used.`;

const dependencyMessage: MessageFormatter = ({ item, symbol }): string =>
  `${code(symbol ?? "?")} is listed in ${cleanOrNull(string(item["location"]), 40) ?? "package.json"} but never imported.`;

const cycleMessage: MessageFormatter = ({ info, item }): string => {
  const files = array(item["files"]).length;
  return files > 0 ? `${info.title} through ${files} files.` : `${info.title}.`;
};

const defaultMessage: MessageFormatter = ({ info, symbol }): string =>
  symbol === null ? `${info.title}.` : `${info.title}: ${code(symbol)}.`;

const MESSAGE_FORMATTERS = new Map<string, MessageFormatter>([
  ["unused-file", (): string => "No entry point reaches this file."],
  ["unused-export", exportMessage],
  ["unused-type", exportMessage],
  ["unused-enum-member", memberMessage],
  ["unused-class-member", memberMessage],
  ["unused-dependency", dependencyMessage],
  ["unused-dev-dependency", dependencyMessage],
  ["unused-optional-dependency", dependencyMessage],
  [
    "unlisted-dependency",
    ({ symbol }): string => `${code(symbol ?? "?")} is imported but not listed in package.json.`,
  ],
  [
    "unresolved-import",
    ({ symbol }): string => `Import ${code(symbol ?? "?")} does not resolve to a file or package.`,
  ],
  ["circular-dependency", cycleMessage],
  ["re-export-cycle", cycleMessage],
  ["package-cycle", cycleMessage],
  [
    "long-file",
    ({ item }): string =>
      `The file has ${number(item["line_count"]) ?? "?"} lines. The limit is ${number(item["max_file_lines"]) ?? "?"}.`,
  ],
]);

const messageFor = (info: RuleInfo, item: Json, symbol: string | null): string => {
  const parent = cleanOrNull(string(item["parent_name"]), 160);
  const formatter = MESSAGE_FORMATTERS.get(info.rule) ?? defaultMessage;
  return formatter({ info, item, symbol, parent });
};

const verifyFor = (
  rule: string,
  path: string,
  symbol: string | null,
): string | null => {
  if ((rule === "unused-export" || rule === "unused-type") && symbol !== null) {
    return `fallow dead-code --trace ${quote(`${path}:${symbol}`)}`;
  }
  if (rule.endsWith("dependency") && symbol !== null && rule !== "circular-dependency") {
    return `fallow dead-code --trace-dependency ${quote(symbol)}`;
  }
  return `fallow inspect --file ${quote(path)}`;
};

const relatedFiles = (root: string, item: Json): CloneInstance[] =>
  array(item["files"])
    .map((file) => string(file))
    .filter((file): file is string => file !== null)
    .map((file) => ({ path: repoPath(root, file), startLine: 0, endLine: 0 }));

const checkFinding = (root: string, info: RuleInfo, item: Json): Finding[] => {
  const rawPath = pathOf(item);
  if (rawPath === null) return [];
  const path = repoPath(root, rawPath);
  const symbol = symbolOf(item);
  const line = number(item["line"]) ?? number(firstImporter(item)["line"]);
  const id = string(item["finding_id"]) ?? `${info.rule}:${path}:${line ?? 0}:${symbol ?? ""}`;
  return [
    {
      id,
      rule: info.rule,
      title: info.title,
      category: info.category,
      level: toLevel(item["effective_severity"] ?? "error"),
      message: messageFor(info, item, symbol),
      path,
      line,
      symbol,
      introduced: boolean(item["introduced"]),
      verify: verifyFor(info.rule, path, symbol),
      actions: toActions(item["actions"]),
      related: relatedFiles(root, item),
    },
  ];
};

/**
 * Fallow 4 lists every finding of a section in one `findings` array of rows. Fallow 3 has one array
 * per rule. A row keeps the Fallow 3 fields of the finding under `details`.
 */
const reportRows = (section: Json): Json[] | null => {
  const rows = section["findings"];
  return Array.isArray(rows) ? rows.filter(isRecord).filter((row) => isRecord(row["details"])) : null;
};

const rowItem = (row: Json): Json => {
  const details = record(row["details"]);
  const location = record(row["location"]);
  return {
    ...details,
    path: details["path"] ?? location["path"],
    line: details["line"] ?? location["line"],
    finding_id: row["finding_id"],
    actions: row["actions"],
    effective_severity: row["severity"] ?? details["effective_severity"],
    introduced: row["introduced"] ?? details["introduced"],
  };
};

const checkFindings = (root: string, section: Json): Finding[] => {
  const rows = reportRows(section);
  if (rows !== null) {
    return rows.flatMap((row) => checkFinding(root, ruleForId(string(row["rule"]) ?? "finding"), rowItem(row)));
  }
  return Object.entries(section).flatMap(([key, value]) => {
    if (!Array.isArray(value) || key === "workspace_diagnostics") return [];
    const info = ruleForKey(key);
    return value.filter(isRecord).flatMap((item) => checkFinding(root, info, item));
  });
};

/** Fallow 4 also reports other rules in a section, for example `long-file` in `health`. */
const otherFindings = (root: string, section: Json, isOwn: (rule: string) => boolean): Finding[] =>
  (reportRows(section) ?? []).flatMap((row) => {
    const rule = string(row["rule"]) ?? "finding";
    if (isOwn(rule)) return [];
    const item = rowItem(row);
    return checkFinding(root, ruleForId(rule), item["name"] === "<file>" ? { ...item, name: null } : item);
  });

const healthFindings = (root: string, section: Json): Finding[] => [
  ...complexityFindings(root, section),
  ...otherFindings(root, section, isComplexityRule),
];

const duplicationFindings = (root: string, section: Json): Finding[] => [
  ...cloneFindings(root, section),
  ...otherFindings(root, section, (rule) => rule === DUPLICATION_RULE.rule),
];

/** The rules in the order of the scores in a complexity message. */
const COMPLEXITY_LIMITS = ["high-cyclomatic-complexity", "high-cognitive-complexity", "high-crap-score"];

/** Names the exceeded limit first, because one function can have a finding for each limit. */
const complexityMessage = (name: string, rule: string, item: Json): string => {
  const cyclomatic = `cyclomatic complexity ${number(item["cyclomatic"]) ?? "?"}`;
  const cognitive = `cognitive complexity ${number(item["cognitive"]) ?? "?"}`;
  const crap = number(item["crap"]);
  const showCrap = crap !== null || rule === "high-crap-score";
  const scores = [cyclomatic, cognitive, ...(showCrap ? [`CRAP score ${crap ?? "?"}`] : [])];
  const main = scores[COMPLEXITY_LIMITS.indexOf(rule)];
  if (main === undefined) return `${code(name)} is hard to change safely (${scores.join(", ")}).`;
  const rest = scores.filter((score) => score !== main);
  return `${code(name)} is over the limit with ${main} (${rest.join(", ")}).`;
};

const complexityFindings = (root: string, section: Json): Finding[] =>
  array(section["findings"])
    .filter(isRecord)
    .filter((row) => !isRecord(row["details"]) || isComplexityRule(string(row["rule"]) ?? ""))
    .map((row) => (isRecord(row["details"]) ? { ...rowItem(row), rule: row["rule"] } : row))
    .flatMap((item: Json): Finding[] => {
      const rawPath = string(item["path"]);
      if (rawPath === null) return [];
      const path = repoPath(root, rawPath);
      const name = clean(string(item["name"]) ?? "<anonymous>", 160);
      const line = number(item["line"]);
      const info = complexityRule(string(item["rule"]) ?? string(item["exceeded"]) ?? "");
      // Fallow 4 reports one finding per exceeded limit, so a function can have more than one.
      const id =
        item["rule"] === undefined
          ? `complexity:${path}:${line ?? 0}:${number(item["col"]) ?? 0}:${name}`
          : (string(item["finding_id"]) ?? `${info.rule}:${path}:${line ?? 0}:${name}`);
      return [
        {
          id,
          rule: info.rule,
          title: info.title,
          category: info.category,
          level: toLevel(item["effective_severity"] ?? item["severity"]),
          message: complexityMessage(name, info.rule, item),
          path,
          line,
          symbol: name,
          introduced: boolean(item["introduced"]),
          verify: verifyFor(info.rule, path, name),
          actions: toActions(item["actions"]),
          related: [],
        },
      ];
    });

const cloneFindings = (root: string, section: Json): Finding[] => {
  const rows = section["findings"];
  const v4 = Array.isArray(rows);
  const groups = v4
    ? rows.filter(isRecord)
        .filter((row) => row["rule"] === DUPLICATION_RULE.rule)
        .map((row): Json => ({
          ...record(row["details"]),
          actions: row["actions"],
          fingerprint: row["finding_id"],
          effective_severity: row["severity"],
        }))
    : array(section["clone_groups"]);
  return groups
    .filter(isRecord)
    .flatMap((group): Finding[] => {
      const instances = array(group["instances"])
        .filter(isRecord)
        .flatMap((instance): CloneInstance[] => {
          const file = string(instance["file"]);
          if (file === null) return [];
          return [
            {
              path: repoPath(root, file),
              startLine: number(instance["start_line"]) ?? 0,
              endLine: number(instance["end_line"]) ?? 0,
            },
          ];
        });
      const first = instances[0];
      if (first === undefined) return [];
      const id = string(group["fingerprint"]) ?? `clone:${first.path}:${first.startLine}`;
      const lines = number(group["line_count"]) ?? first.endLine - first.startLine + 1;
      return [
        {
          id,
          rule: DUPLICATION_RULE.rule,
          title: DUPLICATION_RULE.title,
          category: DUPLICATION_RULE.category,
          level: toLevel(group["effective_severity"] ?? "warn"),
          message: `${lines} lines are duplicated in ${instances.length} places.`,
          path: first.path,
          line: first.startLine,
          symbol: cleanOrNull(string(group["suggested_name"]), 160),
          introduced: boolean(group["introduced"]),
          verify: `fallow ${v4 ? "duplication" : "dupes"} --trace ${quote(id)}`,
          actions: toActions(group["actions"]),
          related: instances,
        },
      ];
    });
};

/** Sorts errors first, then by category, file and line, so every surface shows the same order. */
const sortFindings = (findings: Finding[]): Finding[] =>
  [...findings].sort(
    (left, right) =>
      LEVEL_RANK[left.level] - LEVEL_RANK[right.level] ||
      CATEGORY_ORDER.indexOf(left.category) - CATEGORY_ORDER.indexOf(right.category) ||
      left.path.localeCompare(right.path) ||
      (left.line ?? 0) - (right.line ?? 0),
  );

const toScore = (health: Json): Score | null => {
  const raw = record(health["health_score"]);
  const value = number(raw["score"]);
  const grade = string(raw["grade"]);
  if (value === null || grade === null) return null;
  const penalties = Object.entries(record(raw["penalties"]))
    .map(([dimension, points]) => ({
      dimension: dimension.replace(/_/g, " "),
      points: number(points) ?? 0,
    }))
    .filter((penalty) => penalty.points > 0)
    .sort((left, right) => right.points - left.points);
  return { value, grade, penalties };
};

const toVitals = (health: Json, duplication: Json): Vitals => {
  const vitals = record(health["vital_signs"]);
  const counts = record(vitals["counts"]);
  const summary = record(health["summary"]);
  return {
    files: number(counts["total_files"]) ?? number(summary["files_analyzed"]),
    functions: number(summary["functions_analyzed"]),
    lines: number(counts["total_lines"]) ?? number(vitals["total_loc"]),
    maintainability:
      number(vitals["maintainability_avg"]) ?? number(summary["average_maintainability"]),
    duplicationPct: number(record(duplication["stats"])["duplication_percentage"]),
    deadFilePct: number(vitals["dead_file_pct"]),
    deadExportPct: number(vitals["dead_export_pct"]),
    avgCyclomatic: number(vitals["avg_cyclomatic"]),
  };
};

const toHotspots = (root: string, health: Json): Hotspot[] =>
  array(health["hotspots"])
    .filter(isRecord)
    .flatMap((item): Hotspot[] => {
      const path = string(item["path"]);
      if (path === null) return [];
      return [
        {
          path: repoPath(root, path),
          score: number(item["score"]) ?? 0,
          commits: number(item["commits"]) ?? 0,
          trend: string(item["trend"]) ?? "stable",
          fanIn: number(item["fan_in"]),
        },
      ];
    })
    .slice(0, 12);

const toTargets = (root: string, health: Json): Target[] =>
  array(health["targets"])
    .filter(isRecord)
    .flatMap((item): Target[] => {
      const path = string(item["path"]);
      if (path === null) return [];
      return [
        {
          path: repoPath(root, path),
          recommendation: string(item["recommendation"]) ?? "",
          category: (string(item["category"]) ?? "").replace(/_/g, " "),
          effort: string(item["effort"]) ?? "",
          priority: number(item["priority"]) ?? 0,
        },
      ];
    })
    .slice(0, 8);

const SETUP_REASON = "Fallow is not set up in this project. This command shows what the setup would add.";

const toNextSteps = (raw: Json): Report["nextSteps"] =>
  array(raw["next_steps"])
    .filter(isRecord)
    .flatMap((step) => {
      const command = string(step["command"]);
      if (command === null) return [];
      // The reason of fallow for this step tells an agent what to offer. The dashboard has a human reader.
      const reason = step["id"] === "setup" ? SETUP_REASON : (string(step["reason"]) ?? "");
      return [{ command, reason }];
    })
    .slice(0, 4);

const countFindings = (findings: Finding[]): Report["counts"] => {
  const byLevel: Record<Level, number> = { error: 0, warn: 0, info: 0 };
  const byCategory = emptyCategoryCounts();
  for (const finding of findings) {
    byLevel[finding.level] += 1;
    byCategory[finding.category] += 1;
  }
  return { total: findings.length, byLevel, byCategory };
};

export interface ReportContext {
  project: ProjectRef;
  scope: Report["scope"];
  base: string | null;
  analyzedAt: string;
}

/** Every finding of a combined `fallow --format json` run, sorted. Used by the report, mentions and resources. */
export const allFindings = (root: string, raw: Json): Finding[] =>
  sortFindings([
    ...checkFindings(root, record(raw["dead_code"] ?? raw["check"])),
    ...checkFindings(root, record(raw["architecture"])),
    ...duplicationFindings(root, record(raw["duplication"] ?? raw["dupes"])),
    ...healthFindings(root, record(raw["health"])),
  ]);

/** Builds the dashboard report from a combined `fallow --format json` run with a `health_score`. */
export const toReport = (raw: Json, context: ReportContext): Report => {
  const root = context.project.root;
  const health = record(raw["health"]);
  const duplication = record(raw["duplication"] ?? raw["dupes"]);
  const findings = allFindings(root, raw);
  return {
    project: context.project,
    scope: context.scope,
    base: context.base,
    analyzedAt: context.analyzedAt,
    durationMs: number(raw["elapsed_ms"]) ?? 0,
    fallowVersion: string(raw["version"]) ?? "unknown",
    score: toScore(health),
    vitals: toVitals(health, duplication),
    counts: countFindings(findings),
    findings: findings.slice(0, REPORT_FINDINGS_LIMIT),
    omitted: Math.max(0, findings.length - REPORT_FINDINGS_LIMIT),
    hotspots: toHotspots(root, health),
    targets: toTargets(root, health),
    nextSteps: toNextSteps(raw),
    notices: [],
  };
};

const toVerdict = (value: unknown): AuditResult["verdict"] =>
  value === "fail" ? "fail" : value === "warn" ? "warn" : "pass";

/** Builds the audit card from a `fallow audit --format json` run. */
export const toAudit = (raw: Json, project: ProjectRef, analyzedAt: string): AuditResult => {
  const root = project.root;
  const findings = sortFindings([
    ...checkFindings(root, record(raw["dead_code"])),
    ...checkFindings(root, record(raw["architecture"])),
    ...duplicationFindings(root, record(raw["duplication"])),
    ...healthFindings(root, record(raw["complexity"] ?? raw["health"])),
  ]);
  const introducedFirst = [...findings].sort(
    (left, right) => Number(right.introduced === true) - Number(left.introduced === true),
  );
  const introduced = findings.filter((finding) => finding.introduced === true).length;
  const attributed = record(raw["attribution"])["gate"] !== "all";
  return {
    project,
    verdict: toVerdict(raw["verdict"]),
    base: string(raw["base_ref"]) ?? "HEAD",
    baseDescription: string(raw["base_description"]),
    changedFiles: number(raw["changed_files_count"]) ?? 0,
    analyzedAt,
    durationMs: number(raw["elapsed_ms"]) ?? 0,
    fallowVersion: string(raw["version"]) ?? "unknown",
    attributed,
    introduced,
    inherited: findings.length - introduced,
    findings: introducedFirst.slice(0, REPORT_FINDINGS_LIMIT),
    omitted: Math.max(0, findings.length - REPORT_FINDINGS_LIMIT),
  };
};

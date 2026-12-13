// Built from claude-mod/ in fallow-rs/fallow-skills. Do not edit; run `npm run build`.

// ../agent-view/src/compact.ts
var HEADER = /^fallow (\S.*)$/;
var FINDING = /^finding (\S+) (\S+) (.*)$/;
var PROD = /^prod (\S+) (.*)$/;
var CLOUD = /^cloud ([a-z_]+): (.*)$/;
var TRUNCATED = /^truncated (\d+) more$/;
var ERROR_GROUPS = /(\d+) error groups? \(/;
var group = (match, index) => match[index] ?? "";
var READERS = [
  (raw) => {
    const match = FINDING.exec(raw);
    return match === null ? null : { kind: "finding", raw, rule: group(match, 1), location: group(match, 2), text: group(match, 3) };
  },
  (raw) => {
    const match = PROD.exec(raw);
    return match === null ? null : { kind: "prod", raw, target: group(match, 1), text: group(match, 2) };
  },
  (raw) => {
    const match = CLOUD.exec(raw);
    return match === null ? null : { kind: "cloud", raw, status: group(match, 1), text: group(match, 2) };
  },
  (raw) => {
    const match = TRUNCATED.exec(raw);
    return match === null ? null : { kind: "truncated", raw, more: Number(group(match, 1)) };
  }
];
var readLine = (raw) => {
  for (const read of READERS) {
    const line = read(raw);
    if (line !== null) return line;
  }
  return null;
};
var CALLED_EARLIER = "not called in this deployment";
var UNPAIRED_NOTE = "no production data";
var countProd = (lines) => {
  const prod = { called: 0, neverCalled: 0, untracked: 0, unpaired: 0, errorGroups: 0 };
  for (const line of lines) {
    if (line.kind !== "prod") continue;
    if (line.text.startsWith("called") || line.text.startsWith(CALLED_EARLIER)) prod.called += 1;
    else if (line.text.startsWith("never_called")) prod.neverCalled += 1;
    else if (line.text.startsWith("untracked")) prod.untracked += 1;
    else if (line.text.startsWith(UNPAIRED_NOTE)) prod.unpaired += 1;
    prod.errorGroups += Number(ERROR_GROUPS.exec(line.text)?.[1] ?? 0);
  }
  return prod;
};
var parseCompact = (text) => {
  const rows = text.split(/\r?\n/).map((row) => row.trimEnd());
  const header = HEADER.exec(rows[0] ?? "");
  const lines = header === null ? [] : rows.slice(1).map(readLine).filter((line) => line !== null);
  const cloud = lines.find((line) => line.kind === "cloud");
  const truncated = lines.find((line) => line.kind === "truncated");
  return {
    path: header?.[1] ?? null,
    lines,
    findings: lines.filter((line) => line.kind === "finding").length,
    prod: countProd(lines),
    cloud: cloud === void 0 ? null : { status: cloud.status, text: cloud.text },
    truncated: truncated === void 0 ? null : truncated.more
  };
};
var plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;
var prodSummary = (prod) => {
  const parts = [
    prod.called > 0 ? `${prod.called} called` : null,
    prod.neverCalled > 0 ? `${prod.neverCalled} never_called` : null,
    prod.untracked > 0 ? `${prod.untracked} untracked` : null,
    prod.unpaired > 0 ? `${prod.unpaired} new` : null,
    prod.errorGroups > 0 ? plural(prod.errorGroups, "error group") : null
  ].filter((part) => part !== null);
  return parts.length === 0 ? null : `prod ${parts.join(", ")}`;
};
var compactStatusLine = (view) => {
  if (view.path === null) return null;
  const file = view.path.split("/").pop() ?? view.path;
  const parts = [`fallow ${file}: ${plural(view.findings, "finding")}`];
  const production = view.cloud === null ? prodSummary(view.prod) : `cloud ${view.cloud.status}`;
  if (production !== null) parts.push(production);
  return parts.join(" | ");
};

// src/view.ts
var BUDGET_MS = 2e3;
var SOURCE_FILE = /\.(?:[cm]?[jt]sx?|vue|svelte|astro)$/i;
var wantsFileView = (ran, path) => ran.deny === void 0 && ran.isError !== true && SOURCE_FILE.test(path) && !path.startsWith("-");
var inspectArgv = (path) => [
  "fallow",
  "inspect",
  "--file",
  path,
  "--cloud",
  "--format",
  "compact",
  "--quiet"
];
var fileViewText = (result) => {
  if (result === null || result.exitCode !== 0 || result.isStdoutTruncated) return null;
  const text = result.stdout.trimEnd();
  return text.trim().length === 0 ? null : text;
};
var statusLineOf = (text) => compactStatusLine(parseCompact(text));
var withFileView = (ran, text) => ({
  ...ran,
  context: [...ran.context ?? [], text]
});
export {
  BUDGET_MS,
  fileViewText,
  inspectArgv,
  statusLineOf,
  wantsFileView,
  withFileView
};

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { impactText, toImpact } from "../src/impact.ts";
import { toAudit, toReport } from "../src/normalize.ts";
import { auditText } from "../src/summary.ts";

const fixture = (name: string): Record<string, unknown> =>
  JSON.parse(readFileSync(new URL(`../fixtures/${name}`, import.meta.url), "utf8"));

const project = { root: "/project", name: "demo-shop", branch: "feature" };
const analyzedAt = "2026-12-26T09:00:00.000Z";
const report = (raw: Record<string, unknown>) =>
  toReport(raw, { project, scope: "full", base: null, analyzedAt });

describe("Fallow 4 reports", () => {
  it("keeps every finding of a combined run, each with its own id", () => {
    const combined = fixture("combined-v4.json");
    const { findings, counts } = report(combined);
    assert.deepEqual(
      [...new Set(findings.map((finding) => finding.rule))].sort(),
      [
        "code-duplication",
        "high-cognitive-complexity",
        "high-crap-score",
        "high-cyclomatic-complexity",
        "unlisted-dependency",
        "unused-dependency",
        "unused-export",
        "unused-file",
        "unused-type",
      ],
    );
    const ids = (["dead_code", "architecture", "duplication", "health"] as const).flatMap((section) =>
      ((combined[section] as { findings?: Array<{ finding_id: string }> } | undefined)?.findings ?? []).map((row) => row.finding_id),
    );
    assert.deepEqual(findings.map((finding) => finding.id).sort(), ids.sort());
    assert.equal(counts.total, ids.length);
    const unusedExport = findings.find((finding) => finding.symbol === "formatPercent");
    assert.equal(unusedExport?.line, 3);
    assert.equal(unusedExport?.level, "error");
    assert.equal(unusedExport?.verify, "fallow dead-code --trace src/lib/format.ts:formatPercent");
  });

  it("gives each exceeded limit of one function its own message", () => {
    const messages = report(fixture("combined-v4.json"))
      .findings.filter((finding) => finding.symbol === "classifyCustomer")
      .map((finding) => finding.message);
    assert.equal(messages.length, 3);
    assert.equal(new Set(messages).size, 3);
  });

  it("reads the architecture section", () => {
    const rows = [
      {
        rule: "circular-dependency",
        finding_id: "cycle",
        severity: "warn",
        location: { path: "a.ts", line: 1 },
        actions: [],
        details: { files: ["a.ts", "b.ts"] },
      },
    ];
    const [finding] = report({ architecture: { findings: rows } }).findings;
    assert.equal(finding?.category, "architecture");
    assert.equal(finding?.level, "warn");
    assert.equal(finding?.related.length, 2);
  });

  it("keeps other rules and the severity of the duplication and health sections", () => {
    const row = (rule: string, severity: string, details: object) => ({
      rule,
      finding_id: rule,
      severity,
      location: { path: "a.ts", line: 1 },
      actions: [],
      details,
    });
    const { findings } = report({
      duplication: {
        findings: [
          row("code-duplication", "error", { instances: [{ file: "a.ts", start_line: 1, end_line: 9 }] }),
          row("stale-suppression", "error", { path: "a.ts" }),
        ],
      },
      health: {
        findings: [row("long-file", "warn", { name: "<file>", line_count: 27, max_file_lines: 10, cyclomatic: 0 })],
      },
    });
    assert.deepEqual(
      findings.map(({ rule, level, category }) => [rule, level, category]).sort(),
      [
        ["code-duplication", "error", "duplication"],
        ["long-file", "warn", "complexity"],
        ["stale-suppression", "error", "hygiene"],
      ],
    );
    const longFile = findings.find((finding) => finding.rule === "long-file");
    assert.equal(longFile?.message, "The file has 27 lines. The limit is 10.");
    assert.equal(longFile?.symbol, null);
  });

  it("gives two anonymous functions on one line their own Fallow 3 ids", () => {
    const item = { path: "a.ts", line: 1, name: "<arrow>", exceeded: "crap", severity: "high" };
    const { findings } = report({ health: { findings: [{ ...item, col: 4 }, { ...item, col: 30 }] } });
    assert.equal(new Set(findings.map((finding) => finding.id)).size, 2);
  });

  it("does not call findings new or old when the audit has no comparison", () => {
    const raw = fixture("audit-v4.json");
    const audit = toAudit({ ...raw, attribution: { gate: "all" } }, project, analyzedAt);
    assert.equal(audit.attributed, false);
    assert.match(auditText(audit, 10), /could not compare with the base/);
    assert.doesNotMatch(auditText(audit, 10), /introduced|\[old\]|\[new\]/);
  });

  it("shows the introduced finding of a failed audit", () => {
    const audit = toAudit(fixture("audit-v4.json"), project, analyzedAt);
    assert.equal(audit.verdict, "fail");
    assert.equal(audit.introduced, 1);
    assert.equal(audit.findings[0]?.path, "src/brandnew.ts");
  });
});

describe("toImpact", () => {
  const raw = {
    enabled: true,
    first_recorded: "2026-06-13T06:37:33Z",
    project_trend: { total_delta: -5 },
    resolved_total: 4900,
  };

  it("reads the totals of Fallow 4 and of Fallow 3", () => {
    for (const total of ["total_findings", "total_issues"]) {
      const impact = toImpact({ ...raw, project_surfacing: { [total]: 7 } }, project);
      assert.equal(impact.latest?.total, 7);
      assert.match(impactText(impact), /7 findings.*5 fewer than previous scan.*4900 findings cleared/);
    }
  });

  it("does not claim zero cleared findings before fallow can count them", () => {
    const impact = toImpact({ enabled: true, resolved_total: 0, attribution_active: false }, project);
    assert.equal(impact.cleared, null);
    assert.match(impactText(impact), /counts cleared findings from the next scan/);
    assert.equal(toImpact({ enabled: true, resolved_total: 0, attribution_active: true }, project).cleared, 0);
  });

  it("does not report zero findings when no full scan is recorded, and says that tracking is off", () => {
    const impact = toImpact({ enabled: false }, project);
    assert.equal(impact.latest, null);
    assert.equal(impact.change, null);
    assert.equal(impact.cleared, null);
    assert.match(impactText(impact), /Tracking is off.*No full-project scan is recorded yet/);
  });
});

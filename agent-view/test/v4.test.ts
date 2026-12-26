import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { impactText, toImpact } from "../src/impact.ts";
import { toAudit, toReport } from "../src/normalize.ts";

const fixture = (name: string): Record<string, unknown> =>
  JSON.parse(readFileSync(new URL(`../fixtures/${name}`, import.meta.url), "utf8"));

const project = { root: "/project", name: "demo-shop", branch: "feature" };
const analyzedAt = "2026-12-26T09:00:00.000Z";
const report = (raw: Record<string, unknown>) =>
  toReport(raw, { project, scope: "full", base: null, analyzedAt });

describe("Fallow 4 reports", () => {
  it("keeps every finding of a combined run, each with its own id", () => {
    const { findings, counts } = report(fixture("combined-v4.json"));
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
    assert.equal(new Set(findings.map((finding) => finding.id)).size, counts.total);
    const unusedExport = findings.find((finding) => finding.symbol === "formatPercent");
    assert.equal(unusedExport?.line, 3);
    assert.equal(unusedExport?.level, "error");
    assert.equal(unusedExport?.verify, "fallow dead-code --trace src/lib/format.ts:formatPercent");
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

  it("does not report zero findings when no full scan is recorded, and says that tracking is off", () => {
    const impact = toImpact({ enabled: false }, project);
    assert.equal(impact.latest, null);
    assert.equal(impact.change, null);
    assert.match(impactText(impact), /Tracking is off.*No full-project scan is recorded yet/);
  });
});

import type { JSX } from "preact";
import { useState } from "preact/hooks";
import type { AuditResult, Finding } from "../../../../agent-view/src/contracts.ts";
import { plural } from "../../../../agent-view/src/plural.ts";
import type { ViewPayload } from "../../shared/contracts.ts";
import { Button, EmptyState, Icon, relativeTime } from "../components/ui.tsx";
import type { Host } from "../host.ts";
import { setIds, toggleId } from "../selection.ts";
import { useAttachmentSync } from "./dashboard.tsx";
import { FindingDetail, FindingList } from "./findings.tsx";

const VERDICT_COPY: Record<AuditResult["verdict"], { title: string; body: string }> = {
  pass: { title: "Ready to commit", body: "This branch adds no findings that fail the gate." },
  warn: { title: "Review before you commit", body: "This branch adds findings that only warn." },
  fail: { title: "Fix before you commit", body: "This branch adds findings that fail the gate." },
};

const NOT_COMPARED =
  "These are all findings in the changed files. Fallow could not compare with the base in this sandbox, so some can be older than this change.";

const AuditStats = ({ audit }: { audit: AuditResult }): JSX.Element => {
  const stats: Array<[string, number]> = audit.attributed
    ? [["Introduced", audit.introduced], ["Inherited", audit.inherited]]
    : [["Findings", audit.findings.length + audit.omitted]];
  return (
    <div class="f-audit-stats">
      {[...stats, ["Changed files", audit.changedFiles] as const].map(([label, value]) => (
        <div class="f-stat" key={label}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </div>
  );
};

const auditScope = ({ project, changedFiles }: AuditResult): string => {
  const name = project.branch === null ? project.name : `${project.name} on ${project.branch}`;
  return changedFiles === 0
    ? `${name} · no files changed since`
    : `${name} · ${plural(changedFiles, "changed file")} against`;
};

const AuditVerdict = ({
  audit,
  busy,
  onRerun,
}: {
  audit: AuditResult;
  busy: boolean;
  onRerun: () => void;
}): JSX.Element => {
  const copy = VERDICT_COPY[audit.verdict];
  return (
    <section class={`f-verdict f-verdict-${audit.verdict}`}>
      <span class="f-verdict-icon">
        <Icon name={audit.verdict === "pass" ? "check" : "alert"} size={20} />
      </span>
      <div class="f-verdict-text">
        <p class="f-verdict-label">Audit {audit.verdict}</p>
        <h1>{copy.title}</h1>
        <p class="f-subtle">
          {auditScope(audit)} <code>{audit.baseDescription ?? audit.base}</code> · {relativeTime(audit.analyzedAt)}
        </p>
        {audit.changedFiles === 0 ? null : <p class="f-subtle">{audit.attributed ? copy.body : NOT_COMPARED}</p>}
      </div>
      <Button
        size="sm"
        variant="ghost"
        icon="refresh"
        title="Audit again"
        busy={busy}
        onClick={onRerun}
      />
    </section>
  );
};

const AuditFilters = ({
  host,
  audit,
  onlyNew,
  onOnlyNew,
}: {
  host: Host;
  audit: AuditResult;
  onlyNew: boolean;
  onOnlyNew: (value: boolean) => void;
}): JSX.Element | null => {
  const introduced = audit.findings.filter((finding) => finding.introduced === true);
  if (!audit.attributed) return null;
  return (
    <div class="f-filters">
      <div class="f-segmented" role="group" aria-label="Findings">
        <button
          type="button"
          class="cursor-interaction"
          aria-pressed={onlyNew}
          onClick={() => onOnlyNew(true)}
        >
          New {audit.introduced}
        </button>
        <button
          type="button"
          class="cursor-interaction"
          aria-pressed={!onlyNew}
          onClick={() => onOnlyNew(false)}
        >
          All {audit.findings.length}
        </button>
      </div>
      {host.canMessage && introduced.length > 0 ? (
        <Button
          size="sm"
          variant="primary"
          icon="sparkle"
          onClick={() =>
            void host.send(
              `Fix ${plural(introduced.length, "finding")} that this branch introduced, then run the Fallow audit again.`,
              introduced,
              audit.project,
            )
          }
        >
          Fix new findings
        </Button>
      ) : null}
    </div>
  );
};

export const AuditView = ({
  host,
  audit,
  onView,
}: {
  host: Host;
  audit: AuditResult;
  onView: (view: ViewPayload | null) => void;
}): JSX.Element => {
  const [selected, setSelected] = useAttachmentSync(host, audit.project, audit.findings);
  const [detail, setDetail] = useState<Finding | null>(null);
  const [onlyNew, setOnlyNew] = useState(audit.introduced > 0);
  const [busy, setBusy] = useState(false);
  const findings = onlyNew
    ? audit.findings.filter((finding) => finding.introduced === true)
    : audit.findings;

  const rerun = async (): Promise<void> => {
    setBusy(true);
    try {
      onView(await host.callView("fallow_app_audit", { root: audit.project.root, base: audit.base }));
    } finally {
      setBusy(false);
    }
  };

  const toggle = (finding: Finding): void =>
    setSelected((current) => toggleId(current, finding.id));

  if (detail !== null) {
    return (
      <div class="f-audit">
        <FindingDetail
          host={host}
          project={audit.project}
          finding={detail}
          attached={selected.has(detail.id)}
          onBack={() => setDetail(null)}
          onAttach={() => toggle(detail)}
        />
      </div>
    );
  }

  return (
    <div class="f-audit">
      <AuditVerdict audit={audit} busy={busy} onRerun={() => void rerun()} />

      <AuditStats audit={audit} />

      {audit.findings.length === 0 ? (
        <EmptyState icon="check" title="No findings in the changed files" />
      ) : (
        <>
          <AuditFilters host={host} audit={audit} onlyNew={onlyNew} onOnlyNew={setOnlyNew} />
          <FindingList
            host={host}
            project={audit.project}
            findings={findings}
            selected={selected}
            onToggle={toggle}
            onToggleMany={(items, select) =>
              setSelected((current) =>
                setIds(
                  current,
                  items.map((item) => item.id),
                  select,
                ),
              )
            }
            onOpen={setDetail}
            groupBy="file"
            showIntroduced={audit.attributed}
          />
        </>
      )}
    </div>
  );
};

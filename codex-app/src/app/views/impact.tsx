import type { JSX } from "preact";
import { useState } from "preact/hooks";
import { changeLabel, IMPACT_ENABLE_COMMAND, type Impact } from "../../../../agent-view/src/impact.ts";
import type { ViewPayload } from "../../shared/contracts.ts";
import { Button, CommandLine, FallowMark, formatNumber } from "../components/ui.tsx";
import type { Host } from "../host.ts";

const compact = (value: number): string =>
  new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 }).format(value).toLowerCase();

interface Figure {
  label: string;
  value: number | null;
  tone?: "good" | "warn";
}

const changeFigure = (change: number | null): Figure[] => {
  if (change === null) return [];
  const figure = { label: changeLabel(change), value: Math.abs(change) };
  if (change === 0) return [figure];
  return [{ ...figure, tone: change < 0 ? "good" : "warn" }];
};

const figuresOf = (impact: Impact): Figure[] => [
  { label: "Issues in latest scan", value: impact.latest?.total ?? null },
  ...changeFigure(impact.change),
  { label: "Findings cleared", value: impact.cleared },
];

const FigureRow = ({ label, value, tone }: Figure): JSX.Element => (
  <div class="f-impact-row">
    <dt>{label}</dt>
    <dd class={tone === undefined ? "" : `f-impact-${tone}`} title={formatNumber(value)}>
      {value === null ? "–" : compact(value)}
    </dd>
  </div>
);

const ImpactOff = (): JSX.Element => (
  <div class="f-impact-off">
    <p>Impact tracking is off for this project. To start a history, run this command in the project:</p>
    <CommandLine command={IMPACT_ENABLE_COMMAND} />
  </div>
);

const footnote = ({ since }: Impact): string =>
  since === null
    ? "History stays on your machine."
    : `Tracked since ${new Date(since).toLocaleDateString()}. History stays on your machine.`;

/** Tracking can be off while an older history exists, so the figures do not depend on `enabled`. */
const hasHistory = (impact: Impact): boolean => impact.since !== null;

const ImpactFigures = ({ impact }: { impact: Impact }): JSX.Element | null =>
  impact.enabled || hasHistory(impact) ? (
    <dl class="f-impact-figures">
      {figuresOf(impact).map((figure) => (
        <FigureRow key={figure.label} {...figure} />
      ))}
    </dl>
  ) : null;

const ImpactStatus = ({ impact }: { impact: Impact }): JSX.Element | null => {
  if (!impact.enabled) return <ImpactOff />;
  return impact.latest === null ? (
    <p class="f-subtle">The numbers appear after the next full Fallow scan.</p>
  ) : null;
};

export const ImpactView = ({
  host,
  impact,
  onView,
}: {
  host: Host;
  impact: Impact;
  onView: (view: ViewPayload | null) => void;
}): JSX.Element => {
  const [busy, setBusy] = useState<"refresh" | "open" | null>(null);
  const load = async (kind: "refresh" | "open", tool: string): Promise<void> => {
    setBusy(kind);
    try {
      onView(await host.callView(tool, { root: impact.project.root }));
    } finally {
      setBusy(null);
    }
  };
  return (
    <section class="f-impact" aria-label="Fallow Impact">
      <header class="f-topbar">
        <div class="f-topbar-title">
          <FallowMark size={24} />
          <div class="f-title-text">
            <h1>Fallow Impact</h1>
            <p class="f-subtle">{impact.project.name}</p>
          </div>
        </div>
        <div class="f-topbar-actions">
          <Button
            size="sm"
            variant="ghost"
            icon="refresh"
            title="Read Impact again"
            busy={busy === "refresh"}
            onClick={() => void load("refresh", "fallow_app_impact")}
          />
        </div>
      </header>
      <ImpactStatus impact={impact} />
      <ImpactFigures impact={impact} />
      <footer class="f-impact-footer">
        <p class="f-subtle">{footnote(impact)}</p>
        <Button size="sm" busy={busy === "open"} onClick={() => void load("open", "fallow_app_run")}>
          Open dashboard
        </Button>
      </footer>
    </section>
  );
};

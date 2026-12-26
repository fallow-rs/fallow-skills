import { execFile } from "node:child_process";
import type { AuditResult, FallowProblem, Finding, ProjectRef, Report } from "../../../agent-view/src/contracts.ts";
import { ignoredBase, runFallow, type RunResult, type SandboxState } from "./fallow-cli.ts";
import { BASE_REF_PATTERN } from "./state.ts";
import { allFindings, toAudit, toReport } from "../../../agent-view/src/normalize.ts";
import { record, type Json } from "../../../agent-view/src/json.ts";
import type { AppSettings } from "./state.ts";

interface AnalyzeRequest {
  project: ProjectRef;
  settings: AppSettings;
  sandbox: SandboxState | null;
  scope?: Report["scope"];
  base?: string;
  production?: boolean;
  force?: boolean;
  /** Extra fallow arguments, for example `--config <draft>` for a config preview. Never cached. */
  extraArgs?: readonly string[];
}

export type Analysis =
  | { ok: true; report: Report; findings: Finding[] }
  | { ok: false; problem: FallowProblem };

type AuditOutcome = { ok: true; audit: AuditResult } | { ok: false; problem: FallowProblem };

interface CacheEntry {
  key: string;
  report: Report;
  findings: Finding[];
  /** When the run that produced this entry started, so an older run never replaces a newer one. */
  startedAt: number;
  storedAt: number;
}

interface AnalyzerMethods {
  analyze: (request: AnalyzeRequest) => Promise<Analysis>;
  audit: (request: Omit<AnalyzeRequest, "scope" | "force">) => Promise<AuditOutcome>;
  latest: (root?: string) => CacheEntry | null;
  hasSeen: (root: string) => boolean;
  /** Marks a root that a tool call resolved, so the app can name it in its next call. */
  see: (root: string) => void;
}

const unexpected = (error: unknown): FallowProblem => ({
  code: "internal_error",
  title: "The Fallow app failed",
  detail: error instanceof Error ? error.message : String(error),
  fix: null,
});

const VERDICTS = new Set(["pass", "warn", "fail"]);

const FRESH_FOR_MS = 10 * 60 * 1000;
const MAX_ENTRIES = 12;

const defaultBranch = (root: string): Promise<string> =>
  new Promise((resolve) => {
    execFile(
      "git",
      ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"],
      { cwd: root, timeout: 5000, windowsHide: true },
      (error, stdout) => {
        // The ref comes from the repository; it must still look like a ref, not a flag.
        const ref = stdout.trim();
        resolve(
          error === null && new RegExp(BASE_REF_PATTERN).test(ref) && ref.length > 0 ? ref : "main",
        );
      },
    );
  });

const keyOf = (root: string, scope: string, base: string | null, production: boolean): string =>
  JSON.stringify([root, scope, base, production]);

interface AnalysisRun {
  request: AnalyzeRequest;
  scope: Report["scope"];
  base: string | null;
  args: string[];
  key: string;
  cacheable: boolean;
  startedAt: number;
}

const analysisBase = (
  request: AnalyzeRequest,
  scope: Report["scope"],
): string | null | Promise<string> => {
  if (scope !== "changed") return null;
  return (
    request.base ??
    (request.settings.baseRef.length > 0
      ? request.settings.baseRef
      : defaultBranch(request.project.root))
  );
};

const analysisOptions = (
  request: AnalyzeRequest,
): {
  scope: Report["scope"];
  production: boolean;
  base: string | null | Promise<string>;
} => {
  const scope = request.scope ?? request.settings.scope;
  return {
    scope,
    production: request.production ?? request.settings.production,
    base: analysisBase(request, scope),
  };
};

/** The flags that select the scope of a run. The combined run and the score run share them. */
const scopeArgs = (
  request: AnalyzeRequest,
  production: boolean,
  base: string | null,
): string[] => {
  const args = ["--format", "json", "--quiet"];
  if (production) args.push("--production");
  if (base !== null) args.push("--changed-since", base);
  if (request.extraArgs !== undefined) args.push(...request.extraArgs);
  return args;
};

/**
 * Fallow 4 prints the health score only from `fallow health`. Fallow 3 accepts the same command, so
 * the app needs no version check. `--hotspots` keeps the hotspot penalty in the score.
 */
const SCORE_COMMAND = ["health", "--score", "--hotspots"];

/** Adds the score to a combined report. Without a score, the report shows a notice instead. */
const withScore = (combined: Json, score: RunResult): Json =>
  score.ok
    ? {
        ...combined,
        health: { ...record(combined["health"]), health_score: score.json["health_score"] },
      }
    : combined;

const baseNotices = (base: string | null, fellBack: boolean): string[] =>
  fellBack
    ? [
        `Fallow could not find the base ${base}, so this report covers the whole project. Set the base branch in the plugin settings.`,
      ]
    : [];

const scoreNotices = (problem: FallowProblem | null): string[] =>
  problem === null ? [] : [`Fallow could not calculate the health score. ${problem.detail}`];

const completedReport = (
  run: AnalysisRun,
  result: Extract<RunResult, { ok: true }>,
  fellBack: boolean,
  scoreProblem: FallowProblem | null,
  analyzedAt: string,
): Report => ({
  ...toReport(result.json, {
    project: run.request.project,
    scope: fellBack ? "full" : run.scope,
    base: fellBack ? null : run.base,
    analyzedAt,
  }),
  notices: [...baseNotices(run.base, fellBack), ...scoreNotices(scoreProblem)],
});

const needsWorktree = (result: RunResult): boolean =>
  !result.ok && /could not create a temporary worktree/.test(result.problem.detail);

/** A report without a score stays available to the other tools, but the next analysis runs again. */
const storageTime = (scoreProblem: FallowProblem | null): number =>
  scoreProblem === null ? Date.now() : 0;

const problemOf = (result: RunResult): FallowProblem | null => (result.ok ? null : result.problem);

const sandboxOf = (request: Pick<AnalyzeRequest, "settings" | "sandbox">): AnalyzeRequest["sandbox"] =>
  request.settings.sandbox ? request.sandbox : null;

type AuditRequest = Omit<AnalyzeRequest, "scope" | "force">;

const auditArgs = ({ base, production, settings }: AuditRequest): string[] => {
  const args = ["audit", "--format", "json", "--quiet"];
  const ref = base ?? settings.baseRef;
  if (ref.length > 0) args.push("--base", ref);
  if (production ?? settings.production) args.push("--production");
  return args;
};

const runAudit = async (request: AuditRequest): Promise<RunResult> => {
  const run = (extra: string[]): Promise<RunResult> =>
    runFallow({
      root: request.project.root,
      args: [...auditArgs(request), ...extra],
      source: request.settings.source,
      sandbox: sandboxOf(request),
    });
  const compared = await run([]);
  // In a read-only Codex thread, fallow cannot create the worktree that it compares with.
  return needsWorktree(compared) ? run(["--gate", "all"]) : compared;
};

/** Runs fallow, keeps the latest reports in memory, and joins concurrent runs for the same key. */
export const createAnalyzer = (): AnalyzerMethods => {
  const cache = new Map<string, CacheEntry>();
  const running = new Map<string, Promise<Analysis>>();
  /** Every root that a tool call resolved in this process. */
  const seen = new Set<string>();

  const remember = (entry: CacheEntry): void => {
    const current = cache.get(entry.key);
    if (current !== undefined && current.startedAt > entry.startedAt) return;
    cache.delete(entry.key);
    cache.set(entry.key, entry);
    while (cache.size > MAX_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  };

  const cachedAnalysis = (key: string): Analysis | null => {
    const hit = cache.get(key);
    if (hit === undefined) return null;
    if (Date.now() - hit.storedAt < FRESH_FOR_MS) {
      return { ok: true, report: hit.report, findings: hit.findings };
    }
    return null;
  };

  const mayReuse = (request: AnalyzeRequest, cacheable: boolean): boolean =>
    cacheable && request.force !== true;

  const reusableAnalysis = (
    request: AnalyzeRequest,
    key: string,
    cacheable: boolean,
  ): Analysis | Promise<Analysis> | null => {
    if (!mayReuse(request, cacheable)) return null;
    return cachedAnalysis(key) ?? running.get(key) ?? null;
  };

  const finishAnalysis = (
    run: AnalysisRun,
    result: Extract<RunResult, { ok: true }>,
    scoreProblem: FallowProblem | null,
    analyzedAt: string,
  ): Analysis => {
    // fallow analyzes the whole project when it cannot resolve the base.
    // Say so, and do not label the full report as changed files.
    const fellBack = run.base !== null && ignoredBase(result.warnings);
    const report = completedReport(run, result, fellBack, scoreProblem, analyzedAt);
    const findings = allFindings(run.request.project.root, result.json);
    if (run.cacheable && !fellBack) {
      remember({
        key: run.key,
        report,
        findings,
        startedAt: run.startedAt,
        storedAt: storageTime(scoreProblem),
      });
    }
    return { ok: true, report, findings };
  };

  const runAnalysis = async (run: AnalysisRun): Promise<Analysis> => {
    try {
      const analyzedAt = new Date(run.startedAt).toISOString();
      const { project, settings } = run.request;
      const shared = {
        root: project.root,
        source: settings.source,
        sandbox: sandboxOf(run.request),
      };
      const [result, score] = await Promise.all([
        runFallow({ ...shared, args: run.args }),
        runFallow({ ...shared, args: [...SCORE_COMMAND, ...run.args] }),
      ]);
      if (!result.ok) return result;
      const merged = { ...result, json: withScore(result.json, score) };
      return finishAnalysis(run, merged, problemOf(score), analyzedAt);
    } catch (error) {
      return { ok: false, problem: unexpected(error) };
    }
  };

  const trackAnalysis = async (key: string, work: Promise<Analysis>): Promise<Analysis> => {
    running.set(key, work);
    try {
      return await work;
    } finally {
      // A forced run can replace this entry while it runs; remove only our own.
      if (running.get(key) === work) running.delete(key);
    }
  };

  const startAnalysis = (
    request: AnalyzeRequest,
    scope: Report["scope"],
    production: boolean,
    base: string | null,
  ): Analysis | Promise<Analysis> => {
    const key = keyOf(request.project.root, scope, base, production);
    const cacheable = request.extraArgs === undefined;
    const reused = reusableAnalysis(request, key, cacheable);
    if (reused !== null) return reused;
    const args = scopeArgs(request, production, base);
    const work = runAnalysis({ request, scope, base, args, key, cacheable, startedAt: Date.now() });
    if (!cacheable) return work;
    return trackAnalysis(key, work);
  };

  const analyze = async (request: AnalyzeRequest): Promise<Analysis> => {
    seen.add(request.project.root);
    const options = analysisOptions(request);
    const base = options.base instanceof Promise ? await options.base : options.base;
    return startAnalysis(request, options.scope, options.production, base);
  };

  const audit = async (request: AuditRequest): Promise<AuditOutcome> => {
    const { project } = request;
    seen.add(project.root);
    const analyzedAt = new Date().toISOString();
    const result = await runAudit(request);
    if (!result.ok) return result;
    if (!VERDICTS.has(String(result.json["verdict"]))) {
      return {
        ok: false,
        problem: {
          code: "audit_unreadable",
          title: "The audit result has no verdict",
          detail:
            "Fallow returned an audit without pass, warn or fail. Update fallow and try again.",
          fix: "fallow audit",
        },
      };
    }
    try {
      return { ok: true, audit: toAudit(result.json, project, analyzedAt) };
    } catch (error) {
      return { ok: false, problem: unexpected(error) };
    }
  };

  /** The newest full report of a root, at any age. Used by mention search and resource reads. */
  const latest = (root?: string): CacheEntry | null => {
    const entries = [...cache.values()].reverse();
    return (
      entries.find((entry) => root === undefined || entry.report.project.root === root) ?? null
    );
  };

  return {
    analyze,
    audit,
    latest,
    hasSeen: (root: string): boolean => seen.has(root),
    see: (root: string): void => void seen.add(root),
  };
};

export type Analyzer = ReturnType<typeof createAnalyzer>;

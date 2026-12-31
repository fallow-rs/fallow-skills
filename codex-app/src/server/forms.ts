import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { isInputRequiredResult, type CallToolResult, type InputRequiredResult } from "@modelcontextprotocol/server";
import {
  createElicitInputLegacy,
  requestFormInput,
  type OpenAIFormRequestParams,
  type OpenAIFormResult,
} from "@openai/mcp-extensions/server";
import { z } from "zod";
import { CATEGORY_ORDER, CATEGORY_TITLES } from "../../../agent-view/src/categories.ts";
import type { CategoryId, Finding, ProjectRef } from "../../../agent-view/src/contracts.ts";
import { appFacing, clientCapabilities, clientRoot, problemResult, READ_ONLY, usesRounds, type Extra, type ServerContext } from "./context.ts";
import type { Analysis } from "./analysis.ts";
import { categoryThumbnail } from "./icons.ts";
import { describeProject, firstLocalFolder, resolveProject, sandboxFor, sandboxFromMeta } from "./project.ts";
import { roundStates, type RoundState } from "./round-state.ts";
import { findingUri } from "./uris.ts";
import type { OpenTarget } from "../shared/contracts.ts";
import { openAudit, openDashboard, openImpact, pickerResult, rootPolicy, uiMeta } from "./tools.ts";

const FORM_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_FINDING_OPTIONS = 40;
const DEFAULT_SELECTED = 8;

type Requested = OpenAIFormRequestParams["requestedSchema"];

const supportsForms = (context: ServerContext, extra: Extra): boolean => {
  const capabilities = clientCapabilities(context, extra);
  const extended = capabilities?.extensions?.["openai/elicitation"]?.["form"] !== undefined;
  // With rounds, the extended form travels in a standard form request, so the client needs both.
  return extended && (!usesRounds(context) || capabilities?.elicitation?.form !== undefined);
};

/**
 * An answer faster than this means the host declined the form without showing it. Codex does that
 * in Full access mode (approval policy `never`), unless the host enables form input there.
 */
const FORM_NOT_SHOWN_MS = 1000;

type FormOutcome = { result: OpenAIFormResult; notShown: boolean };

/** `ask` ends the call: the client shows the form and calls the tool again with the answer. */
type FormStep = { kind: "answered"; outcome: FormOutcome } | { kind: "ask"; result: InputRequiredResult };

/** One request of a tool that shows forms. `state` is set when the request answers an earlier round. */
interface FormCall {
  context: ServerContext;
  extra: Extra;
  tool: string;
  receivedAt: number;
  state: RoundState | null;
}

const formCall = (context: ServerContext, extra: Extra, tool: string): FormCall => {
  const state = extra.mcpReq.requestState<RoundState>();
  return {
    context,
    extra,
    tool,
    receivedAt: Date.now(),
    state: state?.tool === tool ? state : null,
  };
};

interface Form {
  /** Names the answer in the next request. Each form of one tool needs its own key. */
  key: string;
  message: string;
  requestedSchema: Requested;
  cleanup: RoundState["cleanup"];
}

const elicit = async (call: FormCall, form: Form): Promise<FormStep> =>
  usesRounds(call.context)
    ? elicitInRounds(call, form)
    : { kind: "answered", outcome: await elicitDuringCall(call, form) };

const elicitInRounds = async (
  { extra, tool, receivedAt, state }: FormCall,
  { key, message, requestedSchema, cleanup }: Form,
): Promise<FormStep> => {
  const requestState = await roundStates.mint({ tool, key, askedAt: Date.now(), cleanup });
  const answered = state?.key === key;
  const request = answered ? extra : { ...extra, mcpReq: { ...extra.mcpReq, inputResponses: undefined } };
  const result = requestFormInput(request, { key, message, requestedSchema, requestState });
  if (isInputRequiredResult(result)) return { kind: "ask", result };
  const elapsed = receivedAt - (state?.askedAt ?? 0);
  return {
    kind: "answered",
    outcome: { result, notShown: result.action !== "accept" && elapsed < FORM_NOT_SHOWN_MS },
  };
};

const elicitDuringCall = async (
  { context, extra }: FormCall,
  { message, requestedSchema }: Form,
): Promise<FormOutcome> => {
  const started = Date.now();
  const result = await createElicitInputLegacy(context.server)(
    extra,
    { mode: "form", message, requestedSchema },
    { timeout: FORM_TIMEOUT_MS, resetTimeoutOnProgress: true },
  );
  return {
    result,
    notShown: result.action !== "accept" && Date.now() - started < FORM_NOT_SHOWN_MS,
  };
};

const FORM_NOT_SHOWN_TEXT =
  "Codex did not show the form: it declined it at once. Codex declines forms when the thread runs in Full access mode.";

const plain = (text: string): string => text.replace(/`/g, "");

const location = (finding: Finding): string =>
  finding.line === null ? finding.path : `${finding.path}:${finding.line}`;

/** Step 1: one tile per category, with counts. */
const categoryForm = (counts: Map<CategoryId, Finding[]>): Requested => ({
  type: "object",
  required: ["focus"],
  properties: {
    focus: {
      type: "string",
      title: "Focus",
      oneOf: CATEGORY_ORDER.filter((category) => (counts.get(category)?.length ?? 0) > 0).map(
        (category) => {
          const findings = counts.get(category) ?? [];
          const fixable = findings.filter((finding) =>
            finding.actions.some((action) => action.autoFixable),
          ).length;
          return {
            const: category,
            title: `${CATEGORY_TITLES[category]} (${findings.length})`,
            description:
              fixable > 0
                ? `${fixable} of ${findings.length} can be fixed with fallow fix.`
                : `${findings.length} ${findings.length === 1 ? "finding" : "findings"} to review.`,
            "x-openai-thumbnail": categoryThumbnail(category),
          };
        },
      ),
    },
  },
});

/** Step 2: the findings of the chosen category, with a preview card for each one. */
const findingsForm = (project: ProjectRef, findings: Finding[]): Requested => {
  const options = findings.slice(0, MAX_FINDING_OPTIONS).map((finding) => ({
    uri: findingUri(project.root, finding.id),
    name: location(finding),
    title: plain(finding.message),
    _meta: {
      "openai/thumbnail": categoryThumbnail(finding.category),
      "openai/preview": {
        target: {
          type: "mcp_app_tool",
          name: "fallow_show_finding",
          arguments: { id: finding.id, root: project.root },
        },
      },
    },
  }));
  const preferred = options
    .filter((_option, index) => findings[index]?.level === "error")
    .slice(0, DEFAULT_SELECTED)
    .map((option) => option.uri);
  return {
    type: "object",
    required: ["findings", "approach"],
    properties: {
      findings: {
        type: "array",
        title: "Findings",
        items: { type: "string", format: "uri" },
        minItems: 1,
        maxItems: MAX_FINDING_OPTIONS,
        "x-openai-input": { type: "resource", selection: "explicit", options },
        default:
          preferred.length > 0
            ? preferred
            : options.slice(0, DEFAULT_SELECTED).map((option) => option.uri),
      },
      approach: {
        type: "string",
        title: "Approach",
        default: "fix",
        oneOf: [
          {
            const: "fix",
            title: "Fix them now",
            description: "Codex verifies each finding with fallow, then changes the code.",
          },
          {
            const: "plan",
            title: "Write a plan first",
            description: "Codex groups the work into small steps and waits for your go-ahead.",
          },
          {
            const: "triage",
            title: "Triage false positives",
            description:
              "Codex checks which findings are real and proposes config or suppressions for the rest.",
          },
        ],
      },
      constraints: {
        type: "array",
        title: "Constraints",
        items: {
          type: "string",
          minLength: 1,
          maxLength: 200,
          "x-openai-suggestions": [
            { const: "Keep exported public API", title: "Keep exported public API" },
            { const: "Skip test files", title: "Skip test files" },
            { const: "Do not edit generated code", title: "Do not edit generated code" },
            { const: "Run the tests after each change", title: "Run the tests after each change" },
            { const: "One commit per category", title: "One commit per category" },
          ],
        },
      },
    },
  } as Requested;
};

const declined = (
  outcome: FormOutcome,
  project: ProjectRef,
  byCategory: Map<CategoryId, Finding[]>,
): CallToolResult =>
  outcome.notShown
    ? {
        content: [
          {
            type: "text",
            text: `${FORM_NOT_SHOWN_TEXT} Ask the user in chat which category to clean up first, using the counts below. Then work from the findings of fallow_analyze.`,
          },
        ],
        structuredContent: {
          status: "form_not_shown",
          project,
          categories: Object.fromEntries(
            [...byCategory].map(([id, findings]) => [id, findings.length]),
          ),
        },
      }
    : {
        content: [
          {
            type: "text",
            text: `The user closed the form (${outcome.result.action}). Do not start a cleanup.`,
          },
        ],
        structuredContent: { status: outcome.result.action },
      };

const APPROACH_INSTRUCTIONS: Record<string, string> = {
  fix: "Fix the selected findings. Run each `verify` command first and skip a finding that the evidence does not confirm. Keep each change small.",
  plan: "Write a short, numbered plan for the selected findings, grouped by file. Wait for the user to approve it before you edit code.",
  triage:
    "Check each selected finding with its `verify` command. Report which are real and which are false positives. For a false positive, propose a config change (entry, ignoreDependencies, ignoreExports) instead of an inline suppression.",
};

interface Cleanup {
  project: ProjectRef;
  byCategory: Map<CategoryId, Finding[]>;
  analysisId: string;
}

type CleanupPreparation = ({ ok: true } & Cleanup) | { ok: false; result: CallToolResult };

type CategorySelection =
  | { ok: true; focus: CategoryId }
  | { ok: false; result: CallToolResult | InputRequiredResult };

const groupFindings = (findings: Finding[]): Map<CategoryId, Finding[]> => {
  const byCategory = new Map<CategoryId, Finding[]>();
  for (const finding of findings) {
    byCategory.set(finding.category, [...(byCategory.get(finding.category) ?? []), finding]);
  }
  return byCategory;
};

const cleanupAvailability = (
  { context, extra }: FormCall,
  project: ProjectRef,
  byCategory: Map<CategoryId, Finding[]>,
): CallToolResult | null => {
  if (byCategory.size === 0) {
    return {
      content: [
        { type: "text", text: `${project.name} has no Fallow findings. Nothing to clean up.` },
      ],
      structuredContent: { project, findings: [] },
    };
  }
  if (supportsForms(context, extra)) return null;
  return {
    content: [
      {
        type: "text",
        text: "This client cannot show forms. Ask the user which findings to clean up.",
      },
    ],
    structuredContent: {
      project,
      formsSupported: false,
      categories: Object.fromEntries(
        [...byCategory].map(([id, findings]) => [id, findings.length]),
      ),
    },
  };
};

const cleanupProject = async (
  { context, extra, state }: FormCall,
  visibility: Array<"model" | "app">,
  path: string | undefined,
): Promise<ProjectRef | null> => {
  // An answer belongs to the project of its form, also when the thread moved to another one.
  if (state?.cleanup != null) return describeProject(state.cleanup.root);
  const resolved = await resolveProject(
    context.store,
    extra.mcpReq._meta,
    path,
    // A folder argument counts only from the model, and only with a Codex sandbox.
    rootPolicy(context, visibility.includes("model") && sandboxFromMeta(extra.mcpReq._meta) !== null),
    () => clientRoot(context, extra),
  );
  return resolved?.project ?? null;
};

type FinishedAnalysis = Extract<Analysis, { ok: true }>;

const MAX_OPEN_CLEANUPS = 20;

/** The analysis behind each open form. A refresh must not change the options that the user answers. */
const openCleanups = new Map<string, FinishedAnalysis>();

const keepOpen = (analysis: FinishedAnalysis): string => {
  const id = randomUUID();
  openCleanups.set(id, analysis);
  const oldest = openCleanups.keys().next().value;
  if (openCleanups.size > MAX_OPEN_CLEANUPS && oldest !== undefined) openCleanups.delete(oldest);
  return id;
};

const prepareCleanup = async (
  call: FormCall,
  visibility: Array<"model" | "app">,
  path: string | undefined,
): Promise<CleanupPreparation> => {
  const { context, extra, state } = call;
  const project = await cleanupProject(call, visibility, path);
  if (project === null) {
    return {
      ok: false,
      result: await pickerResult(context, "Fallow does not know which project to clean up yet."),
    };
  }
  const openId = state?.cleanup?.analysisId;
  const analysis =
    (openId === undefined ? undefined : openCleanups.get(openId)) ??
    (await context.analyzer.analyze({
      project,
      settings: await context.store.settings(),
      sandbox: sandboxFor(extra.mcpReq._meta),
    }));
  if (!analysis.ok) return { ok: false, result: problemResult(analysis.problem, project) };
  const byCategory = groupFindings(analysis.findings);
  const unavailable = cleanupAvailability(call, project, byCategory);
  if (unavailable !== null) return { ok: false, result: unavailable };
  const open = openId !== undefined && openCleanups.has(openId);
  return { ok: true, project, byCategory, analysisId: open ? openId : keepOpen(analysis) };
};

const chooseCategory = async (
  call: FormCall,
  { project, byCategory, analysisId }: Cleanup,
  category: CategoryId | undefined,
): Promise<CategorySelection> => {
  const known = category ?? call.state?.cleanup?.focus ?? null;
  if (known !== null) return { ok: true, focus: known };
  const step = await elicit(call, {
    key: "category",
    message: `What should Codex clean up first in ${project.name}?`,
    requestedSchema: categoryForm(byCategory),
    cleanup: { root: project.root, analysisId, focus: null },
  });
  if (step.kind === "ask") return { ok: false, result: step.result };
  const { result } = step.outcome;
  if (result.action !== "accept") {
    return { ok: false, result: declined(step.outcome, project, byCategory) };
  }
  return { ok: true, focus: String(result.content["focus"]) as CategoryId };
};

const selectedFindings = (
  project: ProjectRef,
  candidates: Finding[],
  value: unknown,
): Finding[] => {
  const chosen = new Set((Array.isArray(value) ? value : [value]).map(String));
  return candidates.filter((finding) => chosen.has(findingUri(project.root, finding.id)));
};

const selectionResult = (
  project: ProjectRef,
  focus: CategoryId,
  candidates: Finding[],
  answer: Extract<OpenAIFormResult, { action: "accept" }>,
): CallToolResult => {
  const selected = selectedFindings(project, candidates, answer.content["findings"]);
  const approach = String(answer.content["approach"] ?? "fix");
  const constraints = Array.isArray(answer.content["constraints"])
    ? answer.content["constraints"].map(String)
    : [];
  const instructions = APPROACH_INSTRUCTIONS[approach] ?? APPROACH_INSTRUCTIONS["fix"];
  return {
    content: [{ type: "text", text: `${instructions}` }],
    structuredContent: {
      project,
      category: focus,
      approach,
      instructions,
      constraints,
      findings: selected.map((finding) => ({
        id: finding.id,
        rule: finding.rule,
        location: location(finding),
        message: finding.message,
        verify: finding.verify,
        actions: finding.actions.map((action) => action.description),
      })),
    },
  };
};

const chooseFindings = async (
  call: FormCall,
  { project, byCategory, analysisId }: Cleanup,
  focus: CategoryId,
): Promise<CallToolResult | InputRequiredResult> => {
  const candidates = byCategory.get(focus) ?? [];
  if (candidates.length === 0) {
    return {
      content: [
        {
          type: "text",
          text: `${project.name} has no ${CATEGORY_TITLES[focus].toLowerCase()} findings.`,
        },
      ],
      structuredContent: { project, category: focus, findings: [] },
    };
  }
  const step = await elicit(call, {
    key: "findings",
    message: `Choose the ${CATEGORY_TITLES[focus].toLowerCase()} findings to clean up. Open a finding to see its code.`,
    requestedSchema: findingsForm(project, candidates),
    cleanup: { root: project.root, analysisId, focus },
  });
  if (step.kind === "ask") return step.result;
  const { result } = step.outcome;
  if (result.action !== "accept") return declined(step.outcome, project, byCategory);
  return selectionResult(project, focus, candidates, result);
};

const OPENERS: Record<
  OpenTarget,
  (context: ServerContext, extra: Extra, root: string) => Promise<CallToolResult>
> = {
  dashboard: (context, extra, root) => openDashboard(context, extra, { root, waitMs: 1500, trusted: true }),
  audit: (context, extra, root) => openAudit(context, extra, { root, trusted: true }),
  impact: (context, extra, root) => openImpact(context, extra, { root, trusted: true }),
};

export const registerForms = (context: ServerContext): void => {
  const { server } = context;
  const app = appFacing(server);

  /**
   * The planner exists twice: `fallow_plan_cleanup` for the model, which trusts the sandbox state of
   * the call, and `fallow_app_plan_cleanup` for the app's Plan cleanup button, which does not.
   */
  const registerPlanner = (
    register: Pick<typeof server, "registerTool">,
    name: string,
    visibility: Array<"model" | "app">,
  ): void => {
    register.registerTool(
      name,
      {
        title: "Plan a cleanup",
        description:
          "Let the user pick which Fallow findings to clean up in a form: a category, then the findings, the approach and constraints. Returns the selection with a verify command per finding. Use it when the user asks to clean up, remove dead code or reduce findings.",
        inputSchema: z.object({
          path: z
            .string()
            .max(4096)
            .optional()
            .describe("Folder to analyze. Omit it to use the project of this thread."),
          category: z
            .enum([
              "dead-code",
              "dependencies",
              "duplication",
              "complexity",
              "architecture",
              "frameworks",
              "hygiene",
            ])
            .optional()
            .describe("Skip the category step and go to the findings of this category."),
        }),
        annotations: READ_ONLY,
        _meta: { ui: { visibility } },
      },
      async ({ path, category }, extra: Extra): Promise<CallToolResult | InputRequiredResult> => {
        const call = formCall(context, extra, name);
        const prepared = await prepareCleanup(call, visibility, path);
        if (!prepared.ok) return prepared.result;
        const focused = await chooseCategory(call, prepared, category);
        if (!focused.ok) return focused.result;
        return chooseFindings(call, prepared, focused.focus);
      },
    );
  };
  registerPlanner(server, "fallow_plan_cleanup", ["model"]);
  registerPlanner(app, "fallow_app_plan_cleanup", ["app"]);

  app.registerTool(
    "fallow_app_choose_project",
    {
      title: "Choose a project",
      description: "Ask the user for a project folder, then open what they asked for.",
      inputSchema: z.object({ open: z.enum(["dashboard", "audit", "impact"]).default("dashboard") }),
      annotations: READ_ONLY,
      _meta: uiMeta(context, { visibility: ["app"] }),
    },
    async ({ open }, extra) => {
      if (!supportsForms(context, extra))
        return pickerResult(context, "Pick a recent project, or open a folder in a Codex thread.", open);
      const recents = await context.store.recents();
      const options = recents.map((recent) => ({
        uri: pathToFileURL(recent.root).href,
        name: recent.name,
        title: recent.grade === null ? recent.name : `${recent.name} (grade ${recent.grade})`,
        description: recent.root,
      }));
      const step = await elicit(formCall(context, extra, "fallow_app_choose_project"), {
        key: "project",
        message: "Choose a JavaScript or TypeScript project for Fallow.",
        cleanup: null,
        requestedSchema: {
          type: "object",
          required: ["project"],
          properties: {
            project: {
              type: "string",
              title: "Project folder",
              format: "uri",
              "x-openai-input": { type: "resource", options, userOptions: { kind: "directory" } },
              ...(options[0] === undefined ? {} : { default: options[0].uri }),
            },
          },
        } as Requested,
      });
      if (step.kind === "ask") return step.result;
      const { outcome } = step;
      const form = outcome.result;
      if (form.action !== "accept") {
        return pickerResult(
          context,
          outcome.notShown
            ? `${FORM_NOT_SHOWN_TEXT} Pick a recent project, or open the project folder in a Codex thread.`
            : "No project was chosen.",
          open,
        );
      }
      // A folder that is gone must not fall back to another project.
      const root = await firstLocalFolder([String(form.content["project"])]);
      if (root === null)
        return pickerResult(
          context,
          "Codex returned a folder that Fallow cannot read. Open the folder in a Codex thread instead.",
          open,
        );
      // The folder comes from the user's answer in a host form, not from the app iframe.
      return OPENERS[open](context, extra, root);
    },
  );
};

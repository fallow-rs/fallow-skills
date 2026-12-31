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
import type { OpenTarget, RecentProject } from "../shared/contracts.ts";
import { openAudit, openDashboard, openImpact, pickerResult, rootPolicy, uiMeta } from "./tools.ts";

const FORM_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_FINDING_OPTIONS = 40;
const DEFAULT_SELECTED = 8;

type Requested = OpenAIFormRequestParams["requestedSchema"];

const FormCapability = z.object({ form: z.object({}) });
const ExtendedForms = z.object({ extensions: z.object({ "openai/elicitation": FormCapability }) });
/** With rounds, the extended form travels in a standard form request, so the client needs both. */
const ExtendedFormsInRounds = ExtendedForms.extend({ elicitation: FormCapability });

const supportsForms = (context: ServerContext, extra: Extra): boolean => {
  const required = usesRounds(context) ? ExtendedFormsInRounds : ExtendedForms;
  return required.safeParse(clientCapabilities(context, extra)).success;
};

/**
 * An answer faster than this means the host declined the form without showing it. Codex does that
 * in Full access mode (approval policy `never`), unless the host enables form input there.
 */
const FORM_NOT_SHOWN_MS = 1000;

type FormStep =
  | { kind: "accepted"; content: Extract<OpenAIFormResult, { action: "accept" }>["content"] }
  | { kind: "declined"; action: "cancel" | "decline"; notShown: boolean }
  /** Ends the call: the client shows the form and calls the tool again with the answer. */
  | { kind: "ask"; result: InputRequiredResult };

type Unanswered = Exclude<FormStep, { kind: "accepted" }>;

const formStep = (result: OpenAIFormResult, elapsedMs: number): FormStep =>
  result.action === "accept"
    ? { kind: "accepted", content: result.content }
    : { kind: "declined", action: result.action, notShown: elapsedMs < FORM_NOT_SHOWN_MS };

/** One request of a tool that shows forms. `state` comes from the round that this request answers. */
interface FormCall {
  context: ServerContext;
  extra: Extra;
  tool: string;
  receivedAt: number;
  state: RoundState;
}

/** The state of a request that answers nothing. No input request has an empty key. */
const FIRST_ROUND: RoundState = { tool: "", key: "", askedAt: 0, cleanup: null };

const formCall = (context: ServerContext, extra: Extra, tool: string): FormCall => {
  const state = extra.mcpReq.requestState<RoundState>();
  return {
    context,
    extra,
    tool,
    receivedAt: Date.now(),
    state: state?.tool === tool ? state : FIRST_ROUND,
  };
};

interface Form {
  /** Names the answer in the next request. Each form of one tool needs its own key. */
  key: string;
  message: string;
  requestedSchema: Requested;
  cleanup: RoundState["cleanup"];
}

const elicit = (call: FormCall, form: Form): Promise<FormStep> =>
  usesRounds(call.context) ? elicitInRounds(call, form) : elicitDuringCall(call, form);

const withoutAnswers = (extra: Extra): Extra => ({
  ...extra,
  mcpReq: { ...extra.mcpReq, inputResponses: undefined },
});

const elicitInRounds = async (
  { extra, tool, receivedAt, state }: FormCall,
  { key, message, requestedSchema, cleanup }: Form,
): Promise<FormStep> => {
  const requestState = await roundStates.mint({ tool, key, askedAt: Date.now(), cleanup });
  const request = state.key === key ? extra : withoutAnswers(extra);
  const result = requestFormInput(request, { key, message, requestedSchema, requestState });
  return isInputRequiredResult(result)
    ? { kind: "ask", result }
    : formStep(result, receivedAt - state.askedAt);
};

const elicitDuringCall = async (
  { context, extra }: FormCall,
  { message, requestedSchema }: Form,
): Promise<FormStep> => {
  const started = Date.now();
  const result = await createElicitInputLegacy(context.server)(
    extra,
    { mode: "form", message, requestedSchema },
    { timeout: FORM_TIMEOUT_MS, resetTimeoutOnProgress: true },
  );
  return formStep(result, Date.now() - started);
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

const unanswered = (
  step: Unanswered,
  project: ProjectRef,
  byCategory: Map<CategoryId, Finding[]>,
): CallToolResult | InputRequiredResult => {
  if (step.kind === "ask") return step.result;
  return step.notShown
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
            text: `The user closed the form (${step.action}). Do not start a cleanup.`,
          },
        ],
        structuredContent: { status: step.action },
      };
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

const requestedCleanupProject = async (
  { context, extra }: FormCall,
  visibility: Array<"model" | "app">,
  path: string | undefined,
): Promise<ProjectRef | null> => {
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

/** An answer belongs to the project of its form, also when the thread moved to another one. */
const cleanupProject = (
  call: FormCall,
  visibility: Array<"model" | "app">,
  path: string | undefined,
): Promise<ProjectRef | null> =>
  call.state.cleanup === null
    ? requestedCleanupProject(call, visibility, path)
    : describeProject(call.state.cleanup.root);

const MAX_OPEN_CLEANUPS = 20;

/** The analysis behind each open form. A refresh must not change the options that the user answers. */
const openCleanups = new Map<string, Analysis>();

const keepOpen = (analysis: Analysis): string => {
  const id = randomUUID();
  openCleanups.set(id, analysis);
  for (const oldest of [...openCleanups.keys()].slice(0, -MAX_OPEN_CLEANUPS)) openCleanups.delete(oldest);
  return id;
};

const cleanupAnalysis = async (
  { context, extra, state }: FormCall,
  project: ProjectRef,
): Promise<{ analysis: Analysis; analysisId: string }> => {
  const openId = state.cleanup?.analysisId ?? "";
  const open = openCleanups.get(openId);
  if (open !== undefined) return { analysis: open, analysisId: openId };
  const analysis = await context.analyzer.analyze({
    project,
    settings: await context.store.settings(),
    sandbox: sandboxFor(extra.mcpReq._meta),
  });
  return { analysis, analysisId: keepOpen(analysis) };
};

const prepareCleanup = async (
  call: FormCall,
  visibility: Array<"model" | "app">,
  path: string | undefined,
): Promise<CleanupPreparation> => {
  const project = await cleanupProject(call, visibility, path);
  if (project === null) {
    return {
      ok: false,
      result: await pickerResult(call.context, "Fallow does not know which project to clean up yet."),
    };
  }
  const { analysis, analysisId } = await cleanupAnalysis(call, project);
  if (!analysis.ok) return { ok: false, result: problemResult(analysis.problem, project) };
  const byCategory = groupFindings(analysis.findings);
  const unavailable = cleanupAvailability(call, project, byCategory);
  if (unavailable !== null) return { ok: false, result: unavailable };
  return { ok: true, project, byCategory, analysisId };
};

const chooseCategory = async (
  call: FormCall,
  { project, byCategory, analysisId }: Cleanup,
  known: CategoryId | null | undefined,
): Promise<CategorySelection> => {
  if (known != null) return { ok: true, focus: known };
  const step = await elicit(call, {
    key: "category",
    message: `What should Codex clean up first in ${project.name}?`,
    requestedSchema: categoryForm(byCategory),
    cleanup: { root: project.root, analysisId, focus: null },
  });
  if (step.kind !== "accepted") return { ok: false, result: unanswered(step, project, byCategory) };
  return { ok: true, focus: String(step.content["focus"]) as CategoryId };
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
  { content }: Extract<FormStep, { kind: "accepted" }>,
): CallToolResult => {
  const selected = selectedFindings(project, candidates, content["findings"]);
  const approach = String(content["approach"] ?? "fix");
  const constraints = Array.isArray(content["constraints"])
    ? content["constraints"].map(String)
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
  if (step.kind !== "accepted") return unanswered(step, project, byCategory);
  return selectionResult(project, focus, candidates, step);
};

const OPENERS: Record<
  OpenTarget,
  (context: ServerContext, extra: Extra, root: string) => Promise<CallToolResult>
> = {
  dashboard: (context, extra, root) => openDashboard(context, extra, { root, waitMs: 1500, trusted: true }),
  audit: (context, extra, root) => openAudit(context, extra, { root, trusted: true }),
  impact: (context, extra, root) => openImpact(context, extra, { root, trusted: true }),
};

const projectForm = (recents: RecentProject[]): Requested => {
  const options = recents.map((recent) => ({
    uri: pathToFileURL(recent.root).href,
    name: recent.name,
    title: recent.grade === null ? recent.name : `${recent.name} (grade ${recent.grade})`,
    description: recent.root,
  }));
  return {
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
  } as Requested;
};

const noPickReason = (notShown: boolean): string =>
  notShown
    ? `${FORM_NOT_SHOWN_TEXT} Pick a recent project, or open the project folder in a Codex thread.`
    : "No project was chosen.";

/** Opens the folder that the user picked, or the picker with the reason why there is none. */
const openPicked = async (
  context: ServerContext,
  extra: Extra,
  open: OpenTarget,
  step: FormStep,
): Promise<CallToolResult | InputRequiredResult> => {
  if (step.kind === "ask") return step.result;
  if (step.kind === "declined") return pickerResult(context, noPickReason(step.notShown), open);
  // A folder that is gone must not fall back to another project.
  const root = await firstLocalFolder([String(step.content["project"])]);
  if (root === null)
    return pickerResult(
      context,
      "Codex returned a folder that Fallow cannot read. Open the folder in a Codex thread instead.",
      open,
    );
  // The folder comes from the user's answer in a host form, not from the app iframe.
  return OPENERS[open](context, extra, root);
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
        const focused = await chooseCategory(call, prepared, category ?? call.state.cleanup?.focus);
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
      const step = await elicit(formCall(context, extra, "fallow_app_choose_project"), {
        key: "project",
        message: "Choose a JavaScript or TypeScript project for Fallow.",
        cleanup: null,
        requestedSchema: projectForm(await context.store.recents()),
      });
      return openPicked(context, extra, open, step);
    },
  );
};

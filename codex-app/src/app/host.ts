import {
  App,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
  type McpUiHostContext,
} from "@modelcontextprotocol/ext-apps";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { OpenAIExtensions } from "@openai/mcp-extensions/app";
import type { Finding, ProjectRef } from "../../../agent-view/src/contracts.ts";
import type { ViewPayload } from "../shared/contracts.ts";
import { VIEW_META_KEY } from "../shared/view-meta.ts";
import { assistantName, findingText, location, plainMessage, projectText } from "./chat.ts";
import { DeepLinks, type DeepLink } from "./deep-links.ts";
import { sendTaken, type SelectionControl } from "./selection-control.ts";

/** Composer block `_meta` key that ties an attachment back to its finding. The model does not see `_meta`. */
const FINDING_META_KEY = "fallow/findingId";
const MAX_CONTEXT_FINDINGS = 25;
const NEW_THREAD = { _meta: { "openai/message": { target: "new" } } };

export type TextBlock = {
  type: "text";
  text: string;
  annotations?: { audience?: Array<"user" | "assistant"> };
  _meta?: Record<string, unknown>;
};

/** One removable composer chip per finding, labeled with its symbol or file. */
const findingBlock = (finding: Finding): TextBlock => ({
  type: "text",
  text: findingText(finding),
  _meta: {
    "openai/title": `${finding.title}: ${finding.symbol ?? location(finding)}`,
    [FINDING_META_KEY]: finding.id,
  },
});

/** Hidden context for the model: where the project lives and how to treat the findings. */
const backgroundBlock = (project: ProjectRef): TextBlock => ({
  type: "text",
  text: projectText(project),
  annotations: { audience: ["assistant"] },
});

export const viewOf = (result: CallToolResult | undefined): ViewPayload | null => {
  const view = result?._meta?.[VIEW_META_KEY];
  return typeof view === "object" && view !== null && "view" in view ? (view as ViewPayload) : null;
};

type Listener = () => void;

/**
 * The server owns the real limits: 3 minutes for a fallow run and 10 minutes for each of the two
 * cleanup forms. The SDK default of 1 minute would end a call while the user still fills in a form.
 */
const TOOL_CALL_TIMEOUT_MS = 25 * 60 * 1000;

/** The bridge between the views and the host. Every extension is optional; callers check the flags. */
export class Host {
  readonly app: App;
  readonly openai: OpenAIExtensions;
  private readonly deepLinks: DeepLinks;
  private listeners = new Set<Listener>();
  private selection: SelectionControl | null = null;
  private viewListeners = new Set<(view: ViewPayload) => void>();
  private inputListeners = new Set<(args: Record<string, unknown>) => void>();

  constructor() {
    this.app = new App(
      { name: "fallow", version: "1.0.0" },
      { availableDisplayModes: ["inline", "fullscreen"] },
    );
    this.openai = new OpenAIExtensions(this.app);
    this.deepLinks = new DeepLinks(this.openai, () => this.emit());
    this.app.ontoolresult = (result) => {
      const view = viewOf(result as CallToolResult);
      if (view !== null) for (const listener of this.viewListeners) listener(view);
    };
    this.app.ontoolinput = ({ arguments: args }) => {
      for (const listener of this.inputListeners) listener(args ?? {});
    };
    this.app.onhostcontextchanged = () => {
      this.deepLinks.readContext();
      this.applyTheme();
      this.emit();
    };
  }

  /** Registers listeners before `connect`, so the first tool result is not missed. */
  async connect(): Promise<void> {
    await this.app.connect();
    this.deepLinks.readContext();
    this.applyTheme();
    this.emit();
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onView(listener: (view: ViewPayload) => void): () => void {
    this.viewListeners.add(listener);
    return () => this.viewListeners.delete(listener);
  }

  onToolInput(listener: (args: Record<string, unknown>) => void): () => void {
    this.inputListeners.add(listener);
    return () => this.inputListeners.delete(listener);
  }

  private applyTheme(): void {
    const context = this.context();
    if (context?.theme !== undefined) applyDocumentTheme(context.theme);
    if (context?.styles?.variables !== undefined) applyHostStyleVariables(context.styles.variables);
    if (context?.styles?.css?.fonts !== undefined) applyHostFonts(context.styles.css.fonts);
    document.documentElement.dataset["display"] = context?.displayMode ?? "inline";
    document.documentElement.dataset["platform"] = context?.platform ?? "desktop";
  }

  context(): McpUiHostContext | undefined {
    return this.app.getHostContext();
  }

  get displayMode(): "inline" | "fullscreen" | "pip" {
    return this.context()?.displayMode ?? "inline";
  }

  get canExpand(): boolean {
    const modes = this.context()?.availableDisplayModes;
    return this.displayMode === "inline" && (modes === undefined || modes.includes("fullscreen"));
  }

  async expand(): Promise<void> {
    await this.app.requestDisplayMode({ mode: "fullscreen" });
  }

  /** The last opened link inside the app, for example `/findings?category=dead-code`. */
  get deepLink(): DeepLink | null {
    return this.deepLinks.current;
  }

  async call(name: string, args: Record<string, unknown> = {}): Promise<CallToolResult> {
    return (await this.app.callServerTool(
      { name, arguments: args },
      { timeout: TOOL_CALL_TIMEOUT_MS },
    )) as CallToolResult;
  }

  /**
   * Calls a tool that returns a view. A failed call becomes a problem view, so a host or server
   * error never leaves the app on a dead button.
   */
  async callView(name: string, args: Record<string, unknown> = {}): Promise<ViewPayload> {
    try {
      const result = await this.call(name, args);
      const view = viewOf(result);
      if (view !== null) return view;
      const text = result.content.find((item) => item.type === "text");
      throw new Error(text?.type === "text" ? text.text : `${name} returned no view.`);
    } catch (error) {
      return {
        view: "problem",
        problem: {
          code: "call_failed",
          title: "The app could not reach Fallow",
          detail: error instanceof Error ? error.message : String(error),
          fix: null,
        },
        project: null,
      };
    }
  }

  async callData<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
    const result = await this.call(name, args);
    if (result.isError === true) {
      const text = result.content.find((item) => item.type === "text");
      throw new Error(text?.type === "text" ? text.text : `${name} failed`);
    }
    return result.structuredContent as T;
  }

  get canAttach(): boolean {
    return this.openai.modelContext !== undefined;
  }

  /** True when the host takes a message: the OpenAI extension, or the standard `ui/message`. */
  get canMessage(): boolean {
    return this.openai.message !== undefined || this.app.getHostCapabilities()?.message !== undefined;
  }

  /** The assistant of the host, or null when the host is not known. */
  get assistant(): "Codex" | "Claude" | null {
    return assistantName(this.app.getHostVersion()?.name, this.openai.message !== undefined);
  }

  /** The label of the button that asks the assistant of the host to fix a problem. */
  get askLabel(): string {
    return this.assistant === null ? "Ask in chat" : `Ask ${this.assistant} to fix it`;
  }

  /** The label of the button that sends findings to the assistant of the host. */
  get fixLabel(): string {
    return this.assistant === null ? "Send to chat" : `Fix with ${this.assistant}`;
  }

  get canOpenFiles(): boolean {
    return this.openai.files !== undefined;
  }

  get canStartNewThread(): boolean {
    // Only the OpenAI message extension can target a new thread.
    return this.openai.message !== undefined && this.context()?.platform === "desktop";
  }

  /**
   * Replaces the composer attachments of this app with the given findings. Returns the host's
   * update id, so the caller can recognize the echo of its own update.
   */
  async attach(project: ProjectRef, findings: Finding[]): Promise<string | null> {
    const modelContext = this.openai.modelContext;
    if (modelContext === undefined) return null;
    const shown = findings.slice(0, MAX_CONTEXT_FINDINGS);
    const result = await modelContext.update({
      content: shown.length === 0 ? [] : [...shown.map(findingBlock), backgroundBlock(project)],
      structuredContent: { project: project.root, findingIds: shown.map((finding) => finding.id) },
    });
    return result?.updateId ?? null;
  }

  /** Finding ids that are still attached, with the update that produced them. */
  attachedState(): { updateId: string | null; ids: Set<string> } | null {
    const current = this.openai.modelContext?.getCurrent();
    if (current === undefined) return null;
    if (current === null) return { updateId: null, ids: new Set() };
    return {
      updateId: current.updateId,
      ids: new Set(
        (current.content ?? []).flatMap((block) => {
          const id = block._meta?.[FINDING_META_KEY];
          return typeof id === "string" ? [id] : [];
        }),
      ),
    };
  }

  /** Finding ids that are still attached. The user can remove a chip in the composer. */
  attachedIds(): Set<string> | null {
    return this.attachedState()?.ids ?? null;
  }

  /** Connects the selection of the visible view, so a message can take findings out of it. */
  bindSelection(control: SelectionControl): () => void {
    this.selection = control;
    return () => {
      if (this.selection === control) this.selection = null;
    };
  }

  async send(
    text: string,
    findings: Finding[],
    project: ProjectRef | null,
    target: "active" | "new" = "active",
  ): Promise<boolean> {
    const shown = findings.slice(0, MAX_CONTEXT_FINDINGS);
    const blocks = [
      ...shown.map(findingBlock),
      ...(project === null ? [] : [backgroundBlock(project)]),
    ];
    if (target === "new") return this.deliver(text, blocks, NEW_THREAD);
    if (this.openai.message === undefined) {
      const ids = findings.map((finding) => finding.id);
      return sendTaken(this.selection, ids, () => this.sendPlain(plainMessage(text, findings, project)));
    }
    return this.sendBlocks(text, blocks, shown.map((finding) => finding.id));
  }

  /** Sends titled blocks to the active thread, and takes their ids out of the selection. */
  async sendBlocks(text: string, blocks: TextBlock[], ids: readonly string[]): Promise<boolean> {
    return sendTaken(this.selection, ids, () => this.deliver(text, blocks));
  }

  private async deliver(
    text: string,
    blocks: TextBlock[],
    meta: { _meta?: Record<string, unknown> } = {},
  ): Promise<boolean> {
    const message = this.openai.message;
    if (message === undefined) return false;
    const result = await message.send({
      role: "user",
      content: [{ type: "text", text }, ...blocks],
      ...meta,
    });
    return result.isError !== true;
  }

  /** The standard `ui/message`, for hosts without the OpenAI extension. False when the host refuses it. */
  private async sendPlain(text: string): Promise<boolean> {
    if (this.app.getHostCapabilities()?.message === undefined) return false;
    const result = await this.app.sendMessage({ role: "user", content: [{ type: "text", text }] });
    return result.isError !== true;
  }

  async openFile(path: string): Promise<boolean> {
    const files = this.openai.files;
    if (files === undefined) return false;
    await files.open(path);
    return true;
  }

  /** Opens only web links. A SARIF file can carry any URL, and other schemes reach the host. */
  async openLink(url: string): Promise<void> {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return;
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return;
    await this.app.openLink({ url: parsed.href });
  }
}

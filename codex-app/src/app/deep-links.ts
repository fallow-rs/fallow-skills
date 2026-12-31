import type { OpenAIExtensions } from "@openai/mcp-extensions/app";

/** One opened link. Each navigation is a new object, so the same URL can open twice. */
interface DeepLink {
  readonly url: string;
}

/**
 * Follows the deep links of the host. The opening link is in the host context. Later links arrive as
 * `openai/notifications/navigate` on desktop and web, and as host context updates on iOS and Android.
 * Desktop and web send both, in either order, so the first notification turns the updates off.
 */
export class DeepLinks {
  private link: DeepLink | null = null;
  /** The URL of the last host context, or `undefined` before the first read. */
  private contextUrl: string | null | undefined = undefined;
  /** The URL of the last context update, which the first notification can repeat. */
  private updatedUrl: string | null = null;
  private notified = false;
  private readonly openai: OpenAIExtensions;

  constructor(openai: OpenAIExtensions, onChange: () => void) {
    this.openai = openai;
    openai.onNavigate = ({ url }): void => {
      const repeated = !this.notified && url === this.updatedUrl;
      this.notified = true;
      if (repeated) return;
      this.link = { url };
      onChange();
    };
  }

  /** The link that no view opened yet. */
  get pending(): DeepLink | null {
    return this.link;
  }

  /** Returns the pending link once, so a view that mounts again does not repeat it. */
  take(): DeepLink | null {
    const { link } = this;
    this.link = null;
    return link;
  }

  /** Reads the host context. Call it after `connect` and on each host context change. */
  readContext(): void {
    if (this.notified) return;
    const url = this.openai.deepLink.getCurrent()?.url ?? null;
    if (url === this.contextUrl) return;
    if (this.contextUrl !== undefined) this.updatedUrl = url;
    this.contextUrl = url;
    this.link = url === null ? null : { url };
  }
}

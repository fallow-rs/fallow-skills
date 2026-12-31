import type { OpenAIExtensions } from "@openai/mcp-extensions/app";

/** One opened link. Each navigation is a new object, so the same URL can open twice. */
export interface DeepLink {
  readonly url: string;
}

/**
 * Follows the deep links of the host. The opening link is in the host context. Later links arrive as
 * `openai/notifications/navigate` on desktop and web, and as host context updates on iOS and Android.
 * Desktop and web also send the context update, so the first notification turns that source off.
 */
export class DeepLinks {
  private link: DeepLink | null = null;
  private contextUrl: string | null = null;
  private notified = false;
  private readonly openai: OpenAIExtensions;

  constructor(openai: OpenAIExtensions, onChange: () => void) {
    this.openai = openai;
    openai.onNavigate = ({ url }): void => {
      this.notified = true;
      this.link = { url };
      onChange();
    };
  }

  get current(): DeepLink | null {
    return this.link;
  }

  /** Reads the host context. Call it after `connect` and on each host context change. */
  readContext(): void {
    if (this.notified) return;
    const url = this.openai.deepLink.getCurrent()?.url ?? null;
    if (url === this.contextUrl) return;
    this.contextUrl = url;
    this.link = url === null ? null : { url };
  }
}


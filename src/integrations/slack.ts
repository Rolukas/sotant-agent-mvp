import { App, ExpressReceiver, LogLevel } from "@slack/bolt";
import type { KnownBlock } from "@slack/types";
import { logError } from "../log.ts";

export interface SlackMessage {
  /** Shown in notifications, and by screen readers instead of the blocks. */
  text: string;
  blocks: KnownBlock[];
}

/** What the services need from Slack. Tests replace it with a simulated one. */
export interface Messenger {
  /** Returns the message ID. */
  post(message: SlackMessage): Promise<string>;
  update(ts: string, message: SlackMessage): Promise<void>;
}

export interface SlackOptions {
  botToken: string;
  signingSecret: string;
  channelId: string;
  /** Only for tests. */
  apiUrl?: string;
}

export function createSlack({ botToken, signingSecret, channelId, apiUrl }: SlackOptions) {
  // The receiver rejects any request without a valid, recent Slack signature.
  const receiver = new ExpressReceiver({
    signingSecret,
    endpoints: "/slack/events",
    logLevel: LogLevel.ERROR,
  });
  const app = new App({
    token: botToken,
    receiver,
    logLevel: LogLevel.ERROR,
    // Checking the token at startup would crash the service whenever Slack is down.
    tokenVerificationEnabled: false,
    ...(apiUrl ? { clientOptions: { slackApiUrl: apiUrl } } : {}),
  });
  app.error(async (error) => logError("Slack request failed", error));

  const options = { channel: channelId, unfurl_links: false, unfurl_media: false };
  const messenger: Messenger = {
    async post(message) {
      const { ts } = await app.client.chat.postMessage({ ...options, ...message });
      if (!ts) throw new Error("Slack did not return the message ID");
      return ts;
    },
    async update(ts, message) {
      await app.client.chat.update({ channel: channelId, ts, ...message });
    },
  };
  return { app, router: receiver.router, messenger };
}

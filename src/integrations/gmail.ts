import { google, type gmail_v1 } from "googleapis";
import MailComposer from "nodemailer/lib/mail-composer/index.js";
import type { GoogleAuth } from "./google.ts";

export interface OutgoingEmail {
  to: string;
  subject: string;
  text: string;
}

export interface IncomingEmail {
  id: string;
  threadId: string;
  from: string; // address only, lower case
  subject: string;
  receivedAt: Date;
  /** Out-of-office notes, delivery failures and other mail nobody wrote. */
  automatic: "bounce" | "auto-reply" | null;
  /** What the sender wrote, without the quoted previous email. */
  text: string;
  pdfs: { name: string; read: () => Promise<Buffer> }[];
}

export interface ListedEmail {
  id: string;
  threadId: string;
}

/** What the services need from Gmail. Tests replace it with a simulated one. */
export interface MailStore {
  send(email: OutgoingEmail): Promise<{ threadId: string }>;
  /** Looks in Sent. Used when a crash leaves doubt about whether an email went out. */
  findSent(to: string, subject: string): Promise<{ threadId: string } | null>;
  /** Recent inbox messages, oldest first. */
  listInbox(): Promise<string[]>;
  /** Recent spam, oldest first. Only the IDs, so its content is not read without a reason. */
  listSpam(): Promise<ListedEmail[]>;
  read(id: string): Promise<IncomingEmail>;
}

/** This email will never go out as it is, for example because of a wrong address. */
export class EmailRejectedError extends Error {
  override name = "EmailRejectedError";
}
/** Nothing was sent and the email is fine: Gmail refused for now. Safe to try again. */
export class EmailNotSentError extends Error {
  override name = "EmailNotSentError";
}

/** Blocks every address outside the list. "*" allows any address. */
export function restrictRecipients(mail: MailStore, allowlist: string[]): MailStore {
  const allowed = new Set(allowlist.map((address) => address.toLowerCase()));
  return {
    ...mail,
    async send(email) {
      if (!allowed.has("*") && !allowed.has(email.to.toLowerCase())) {
        throw new EmailRejectedError(`${email.to} is not on the email allowlist`);
      }
      return mail.send(email);
    },
  };
}

export const addressOf = (header: string): string =>
  (header.match(/<([^<>]+)>\s*$/)?.[1] ?? header).trim().toLowerCase();

/** Drops the previous email that mail apps add below a reply. */
export function withoutQuotedText(text: string): string {
  const body = text.replace(/\r\n/g, "\n");
  // Gmail can wrap "On <date>, <name> <address> wrote:" over two lines.
  const start = body.search(/^(On|El)\s[^\n]{5,}(\n[^\n]+)?\s?(wrote|escribió):\s*$/m);
  return (start < 0 ? body : body.slice(0, start))
    .split("\n")
    .filter((line) => !line.startsWith(">"))
    .join("\n")
    .trim();
}

const decode = (data: string | null | undefined) => Buffer.from(data ?? "", "base64url");

function* allParts(part: gmail_v1.Schema$MessagePart): Generator<gmail_v1.Schema$MessagePart> {
  yield part;
  for (const child of part.parts ?? []) yield* allParts(child);
}

export function createMailStore(auth: GoogleAuth): MailStore {
  const { messages } = google.gmail({ version: "v1", auth }).users;
  const userId = "me";

  const readHeaders = (message: gmail_v1.Schema$Message) => {
    const headers = new Map(
      (message.payload?.headers ?? []).map((h) => [h.name?.toLowerCase(), h.value ?? ""]),
    );
    return (name: string) => headers.get(name) ?? "";
  };

  /** Messages from the last 7 days, oldest first. */
  async function list(folder: "in:inbox" | "in:spam"): Promise<ListedEmail[]> {
    const found: ListedEmail[] = [];
    let pageToken: string | undefined;
    do {
      const { data } = await messages.list({
        userId,
        q: `${folder} newer_than:7d`,
        includeSpamTrash: folder === "in:spam",
        maxResults: 500,
        ...(pageToken ? { pageToken } : {}),
      });
      for (const { id, threadId } of data.messages ?? []) if (id && threadId) found.push({ id, threadId });
      pageToken = data.nextPageToken ?? undefined;
    } while (pageToken);
    return found.reverse();
  }

  return {
    async send({ to, subject, text }) {
      const raw = (await new MailComposer({ to, subject, text }).compile().build()).toString("base64url");
      try {
        // googleapis does not retry POST requests, so this cannot send twice.
        const { data } = await messages.send({ userId, requestBody: { raw } });
        return { threadId: data.threadId! };
      } catch (error) {
        const { status, message } = error as { status?: number; message: string };
        if (status === 401 || status === 403 || status === 429 || /invalid_grant/.test(message)) {
          throw new EmailNotSentError(message);
        }
        if (status === 400) throw new EmailRejectedError(`Gmail rejected the email: ${message}`);
        throw error; // a network failure or 5xx leaves doubt about whether it was sent
      }
    },

    async findSent(to, subject) {
      const { data } = await messages.list({ userId, q: `in:sent subject:"${subject.replaceAll('"', "")}"` });
      for (const { id } of data.messages ?? []) {
        const { data: found } = await messages.get({
          userId,
          id: id!,
          format: "metadata",
          metadataHeaders: ["To", "Subject"],
        });
        const header = readHeaders(found);
        if (addressOf(header("to")) === to.toLowerCase() && header("subject") === subject) {
          return { threadId: found.threadId! };
        }
      }
      return null;
    },

    listInbox: async () => (await list("in:inbox")).map((m) => m.id),
    listSpam: () => list("in:spam"),

    async read(id) {
      const { data } = await messages.get({ userId, id, format: "full" });
      const header = readHeaders(data);
      const parts = data.payload ? [...allParts(data.payload)] : [];
      const from = addressOf(header("from"));

      const bodyOf = (type: string) => {
        const part = parts.find((p) => p.mimeType === type && !p.filename && p.body?.data);
        return part ? decode(part.body?.data).toString("utf8") : "";
      };
      const html = bodyOf("text/html")
        .replace(/<(style|script)[\s\S]*?<\/\1>/gi, "")
        .replace(/<br\s*\/?>|<\/(p|div|tr|li)>/gi, "\n")
        .replace(/<[^>]+>/g, " ");

      return {
        id,
        threadId: data.threadId!,
        from,
        subject: header("subject"),
        receivedAt: new Date(Number(data.internalDate)),
        automatic: /^(mailer-daemon|postmaster)@/.test(from)
          ? "bounce"
          : /^auto-/i.test(header("auto-submitted"))
            ? "auto-reply"
            : null,
        text: withoutQuotedText(bodyOf("text/plain") || html),
        pdfs: parts
          .filter((p) => p.filename && (p.mimeType === "application/pdf" || /\.pdf$/i.test(p.filename)))
          .map((p) => ({
            name: p.filename!,
            read: async () => {
              if (p.body?.data) return decode(p.body.data);
              const { data: file } = await messages.attachments.get({
                userId,
                messageId: id,
                id: p.body!.attachmentId!,
              });
              return decode(file.data);
            },
          })),
      };
    },
  };
}

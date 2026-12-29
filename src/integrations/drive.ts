import { Readable } from "node:stream";
import { google } from "googleapis";
import type { GoogleAuth } from "./google.ts";

const FOLDER = "application/vnd.google-apps.folder";
const GOOGLE_DOC = "application/vnd.google-apps.document";
const PDF = "application/pdf";
const MAX_PDF_BYTES = 20 * 1024 * 1024;

export interface DriveFile {
  id: string;
  name: string;
}

/** What the services need from Drive. Tests replace it with a simulated one. */
export interface DriveStore {
  listFiles(folderId: string): Promise<DriveFile[]>;
  readAsPdf(fileId: string): Promise<Buffer>;
  readSheetAsCsv(fileId: string): Promise<string>;
  /** Returns the file ID. Saving the same email again returns the file already saved. */
  saveQuote(quote: QuoteFile): Promise<string>;
  /** Creates the case's proposal as a Google Doc, or replaces its content. Returns the file ID. */
  saveProposal(proposal: ProposalFile): Promise<string>;
}

export interface QuoteFile {
  casesFolderId: string;
  caseId: string;
  messageId: string;
  name: string;
  /** A PDF, or the text of an email with no attachment, which becomes a Google Doc. */
  content: Buffer | string;
}

export interface ProposalFile {
  casesFolderId: string;
  caseId: string;
  html: string;
}

/** A problem with the file itself. The message is safe to show to people. */
export class UnreadableFileError extends Error {
  override name = "UnreadableFileError";
}

/** The message is safe to show to people. */
export function assertPdf(name: string, pdf: Buffer): void {
  if (pdf.length > MAX_PDF_BYTES) throw new UnreadableFileError(`"${name}" is larger than 20 MB`);
  if (!pdf.subarray(0, 1024).includes("%PDF-")) {
    throw new UnreadableFileError(`"${name}" is not a valid PDF`);
  }
}

const quoted = (value: string) => `'${value.replace(/[\\']/g, "\\$&")}'`;

export function createDriveStore(auth: GoogleAuth): DriveStore {
  // googleapis already retries failed reads (429, 5xx and network errors).
  const drive = google.drive({ version: "v3", auth });

  const findFirst = async (q: string) =>
    (await drive.files.list({ q: `${q} and trashed = false`, fields: "files(id)" })).data.files?.[0]?.id;

  async function ensureFolder(name: string, parentId: string): Promise<string> {
    const found = await findFirst(
      `name = ${quoted(name)} and ${quoted(parentId)} in parents and mimeType = '${FOLDER}'`,
    );
    if (found) return found;
    const { data } = await drive.files.create({
      requestBody: { name, mimeType: FOLDER, parents: [parentId] },
      fields: "id",
    });
    return data.id!;
  }

  return {
    async listFiles(folderId) {
      const files: DriveFile[] = [];
      let pageToken: string | undefined;
      do {
        const { data } = await drive.files.list({
          q: `'${folderId}' in parents and trashed = false and mimeType != '${FOLDER}'`,
          orderBy: "createdTime",
          fields: "nextPageToken, files(id, name)",
          ...(pageToken ? { pageToken } : {}),
        });
        for (const { id, name } of data.files ?? []) if (id) files.push({ id, name: name ?? id });
        pageToken = data.nextPageToken ?? undefined;
      } while (pageToken);
      return files;
    },

    async readAsPdf(fileId) {
      const { data: file } = await drive.files.get({ fileId, fields: "name, mimeType, size" });
      if (file.mimeType !== PDF && file.mimeType !== GOOGLE_DOC) {
        throw new UnreadableFileError(`"${file.name}" is not a PDF or a Google Doc`);
      }
      if (Number(file.size ?? 0) > MAX_PDF_BYTES && file.mimeType === PDF) {
        throw new UnreadableFileError(`"${file.name}" is larger than 20 MB`);
      }
      const options = { responseType: "arraybuffer" } as const;
      const { data } =
        file.mimeType === GOOGLE_DOC
          ? await drive.files.export({ fileId, mimeType: PDF }, options)
          : await drive.files.get({ fileId, alt: "media" }, options);
      const pdf = Buffer.from(data as unknown as ArrayBuffer);
      assertPdf(file.name ?? fileId, pdf);
      return pdf;
    },

    async readSheetAsCsv(fileId) {
      const { data } = await drive.files.export(
        { fileId, mimeType: "text/csv" },
        { responseType: "text" },
      );
      return String(data);
    },

    async saveQuote({ casesFolderId, caseId, messageId, name, content }) {
      const tag = `appProperties has { key='gmail_message_id' and value=${quoted(messageId)} }`;
      const saved = await findFirst(tag);
      if (saved) return saved;
      const folder = await ensureFolder("quotes", await ensureFolder(caseId, casesFolderId));
      const isText = typeof content === "string";
      const { data } = await drive.files.create({
        requestBody: {
          name,
          mimeType: isText ? GOOGLE_DOC : PDF,
          parents: [folder],
          appProperties: { gmail_message_id: messageId },
        },
        media: { mimeType: isText ? "text/plain" : PDF, body: Readable.from([content]) },
        fields: "id",
      });
      return data.id!;
    },

    async saveProposal({ casesFolderId, caseId, html }) {
      const media = { mimeType: "text/html", body: Readable.from([html]) };
      const saved = await findFirst(
        `appProperties has { key='gmt_proposal_for' and value=${quoted(caseId)} }`,
      );
      if (saved) {
        await drive.files.update({ fileId: saved, media });
        return saved;
      }
      const { data } = await drive.files.create({
        requestBody: {
          name: `Proposal ${caseId}`,
          mimeType: GOOGLE_DOC,
          parents: [await ensureFolder(caseId, casesFolderId)],
          appProperties: { gmt_proposal_for: caseId },
        },
        media,
        fields: "id",
      });
      return data.id!;
    },
  };
}

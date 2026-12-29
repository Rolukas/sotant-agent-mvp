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
}

/** A problem with the file itself. The message is safe to show to people. */
export class UnreadableFileError extends Error {
  override name = "UnreadableFileError";
}

export function createDriveStore(auth: GoogleAuth): DriveStore {
  // googleapis already retries failed reads (429, 5xx and network errors).
  const drive = google.drive({ version: "v3", auth });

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
      if (!pdf.subarray(0, 1024).includes("%PDF-")) {
        throw new UnreadableFileError(`"${file.name}" is not a valid PDF`);
      }
      return pdf;
    },

    async readSheetAsCsv(fileId) {
      const { data } = await drive.files.export(
        { fileId, mimeType: "text/csv" },
        { responseType: "text" },
      );
      return String(data);
    },
  };
}

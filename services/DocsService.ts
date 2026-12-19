import Reactory from '@reactorynet/reactory-core';
import { service } from '@reactory/server-core/application/decorators/service';
import { google } from 'googleapis';
import {
  IGoogleDoc,
  IDocBatchUpdateResponse,
  IGoogleDocAppendResult,
  IGoogleDocContent,
  IGoogleDocCreateOptions,
  IGoogleDocReplaceOptions,
} from '../types/docs.types';
import {
  DEFAULT_DOC_TEXT_LIMIT,
  DOCUMENT_MIME_TYPE,
  documentText,
  documentUrl,
  lastParagraphText,
} from '../utils/doc-text';

const docsError = (code: string, message: string) => Object.assign(new Error(message), { code });

const hasText = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

/**
 * Public API is **userId-first** (matching GoogleAuthService and the module's
 * resolvers / macros / CLI). `userId` falls back to the execution context user
 * when omitted.
 *
 * Reading needs the `docs` or `docs_readonly` scope and writing needs `docs`.
 * Creating a document in a Drive folder, and the HTML / plain-text exports,
 * also need Drive access.
 */
@service({
  id: 'google.DocsService@1.0.0',
  name: 'DocsService',
  nameSpace: 'google',
  version: '1.0.0',
  description: 'Google Docs API operations service',
  serviceType: 'data',
  lifeCycle: 'singleton',
  dependencies: [
    { id: 'google.GoogleAuthService@1.0.0', alias: 'googleAuthService' },
    { id: 'google.DriveService@1.0.0', alias: 'googleDriveService' },
  ],
})
class DocsService implements Reactory.Service.IReactoryService {
  name: string = 'DocsService';
  nameSpace: string = 'google';
  version: string = '1.0.0';
  context: Reactory.Server.IReactoryContext;

  constructor(
    _props: Reactory.Service.IReactoryServiceProps,
    context: Reactory.Server.IReactoryContext
  ) {
    this.context = context;
  }

  private get authService(): any {
    return this.context.getService('google.GoogleAuthService@1.0.0');
  }

  private get driveService(): any {
    return this.context.getService('google.DriveService@1.0.0');
  }

  private getUserId(userId?: string): string {
    return String(userId || this.context.user?._id);
  }

  private async getClient(userId?: string) {
    const uid = this.getUserId(userId);
    const authClient = await this.authService.getAuthorizedClient(uid);
    return google.docs({ version: 'v1', auth: authClient });
  }

  async getDocument(userId: string, documentId: string): Promise<IGoogleDoc> {
    const docs = await this.getClient(userId);
    const res = await docs.documents.get({ documentId });
    return res.data as IGoogleDoc;
  }

  /**
   * The document's body as text (one line per paragraph, see `documentText`),
   * cut to `maxLength` characters. Reads through the Docs API, so it needs only
   * the docs scope, unlike the Drive exports below.
   */
  async getDocumentContent(
    userId: string,
    documentId: string,
    options: { maxLength?: number } = {},
  ): Promise<IGoogleDocContent> {
    const doc = await this.getDocument(userId, documentId);
    const text = documentText(doc);
    const maxLength = Number.isInteger(options.maxLength) && (options.maxLength as number) > 0
      ? (options.maxLength as number)
      : DEFAULT_DOC_TEXT_LIMIT;
    return {
      documentId: doc.documentId ?? documentId,
      title: doc.title ?? null,
      revisionId: doc.revisionId ?? null,
      url: documentUrl(doc.documentId ?? documentId),
      text: text.length > maxLength ? text.slice(0, maxLength) : text,
      length: text.length,
      truncated: text.length > maxLength,
    };
  }

  /**
   * Create a document. With `folderId` it is created through Drive, because the
   * Docs API cannot place a file in a folder; that needs Drive access. With
   * `content` the text is added once the document exists; if that fails the
   * error names the new document's id.
   *
   * A string third argument is taken as the folder id.
   */
  async createDocument(
    userId: string,
    title: string,
    options: IGoogleDocCreateOptions | string = {},
  ): Promise<IGoogleDoc> {
    const { folderId, content } = typeof options === 'string' ? { folderId: options, content: undefined } : options ?? {};

    let doc: IGoogleDoc;
    if (folderId) {
      const file = await this.driveService.createFile(userId, {
        name: title,
        mimeType: DOCUMENT_MIME_TYPE,
        parents: [folderId],
      });
      doc = { documentId: file.id, title: file.name ?? title };
    } else {
      const docs = await this.getClient(userId);
      const res = await docs.documents.create({ requestBody: { title } });
      doc = res.data as IGoogleDoc;
    }

    if (!hasText(content)) return doc;
    try {
      await this.batchUpdate(userId, doc.documentId, [
        { insertText: { endOfSegmentLocation: {}, text: content } },
      ]);
    } catch (error: any) {
      throw Object.assign(
        new Error(`The document was created (documentId ${doc.documentId}) but its text could not be added: ${error?.message ?? error}`),
        { code: error?.code, documentId: doc.documentId },
      );
    }
    return doc;
  }

  async batchUpdate(
    userId: string,
    documentId: string,
    requests: any[]
  ): Promise<IDocBatchUpdateResponse> {
    const docs = await this.getClient(userId);
    const res = await docs.documents.batchUpdate({
      documentId,
      requestBody: { requests },
    });
    return res.data as IDocBatchUpdateResponse;
  }

  /** Insert text at a body index; without one (undefined or null) at the start, index 1. */
  async insertText(userId: string, documentId: string, text: string, index?: number | null): Promise<void> {
    await this.batchUpdate(userId, documentId, [
      { insertText: { location: { index: typeof index === 'number' ? index : 1 }, text } },
    ]);
  }

  /**
   * Add text at the end of the body. When the last paragraph already has text,
   * the new text starts a new paragraph instead of running on from it.
   */
  async appendText(userId: string, documentId: string, text: string): Promise<IGoogleDocAppendResult> {
    if (!hasText(text)) {
      throw docsError('GOOGLE_DOCS_EMPTY_TEXT', 'text must not be empty.');
    }
    const docs = await this.getClient(userId);
    const res = await docs.documents.get({ documentId, fields: 'documentId,body(content)' });
    const newParagraph = lastParagraphText(res.data) !== '';
    await this.batchUpdate(userId, documentId, [
      { insertText: { endOfSegmentLocation: {}, text: newParagraph ? `\n${text}` : text } },
    ]);
    return { documentId, newParagraph };
  }

  async deleteContent(userId: string, documentId: string, startIndex: number, endIndex: number): Promise<void> {
    await this.batchUpdate(userId, documentId, [
      { deleteContentRange: { range: { startIndex, endIndex } } },
    ]);
  }

  async insertTable(
    userId: string,
    documentId: string,
    rows: number,
    cols: number,
    index: number = 1
  ): Promise<void> {
    await this.batchUpdate(userId, documentId, [
      { insertTable: { rows, columns: cols, location: { index } } },
    ]);
  }

  async insertImage(userId: string, documentId: string, imageUri: string, index: number = 1): Promise<void> {
    await this.batchUpdate(userId, documentId, [
      {
        insertInlineImage: {
          location: { index },
          uri: imageUri,
          objectSize: {
            height: { magnitude: 200, unit: 'PT' },
            width: { magnitude: 300, unit: 'PT' },
          },
        },
      },
    ]);
  }

  /** Replace every occurrence of `find` in the document. Returns how many were changed. */
  async replaceText(
    userId: string,
    documentId: string,
    find: string,
    replace: string,
    options: IGoogleDocReplaceOptions = {},
  ): Promise<number> {
    if (!hasText(find)) {
      throw docsError('GOOGLE_DOCS_EMPTY_FIND', 'findText must not be empty.');
    }
    const response = await this.batchUpdate(userId, documentId, [
      {
        replaceAllText: {
          containsText: { text: find, matchCase: options?.matchCase === true },
          replaceText: replace ?? '',
        },
      },
    ]);
    return response?.replies?.[0]?.replaceAllText?.occurrencesChanged ?? 0;
  }

  async updateParagraphStyle(
    userId: string,
    documentId: string,
    startIndex: number,
    endIndex: number,
    style: any
  ): Promise<void> {
    await this.batchUpdate(userId, documentId, [
      {
        updateParagraphStyle: {
          range: { startIndex, endIndex },
          paragraphStyle: style,
          fields: '*',
        },
      },
    ]);
  }

  async getDocumentAsHTML(userId: string, documentId: string): Promise<string> {
    const buffer = await this.driveService.exportFile(userId, documentId, 'text/html');
    return buffer.toString('utf8');
  }

  async getDocumentAsPlainText(userId: string, documentId: string): Promise<string> {
    const buffer = await this.driveService.exportFile(userId, documentId, 'text/plain');
    return buffer.toString('utf8');
  }
}

export const DocsServiceDefinition: Reactory.Service.IReactoryServiceDefinition<DocsService> = {
  service: (props: any, context: any) => new DocsService(props, context),
  id: 'google.DocsService@1.0.0',
  name: 'DocsService',
  nameSpace: 'google',
  version: '1.0.0',
  description: 'Google Docs API operations service',
  serviceType: 'data',
  dependencies: [
    { id: 'google.GoogleAuthService@1.0.0', alias: 'googleAuthService' },
    { id: 'google.DriveService@1.0.0', alias: 'googleDriveService' },
  ],
};

export { DocsService };

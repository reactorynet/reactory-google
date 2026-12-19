/**
 * Google Docs-specific TypeScript types
 */

export interface IGoogleDoc {
  documentId: string;
  title: string;
  revisionId?: string;
  body?: any;
  headers?: any;
  footers?: any;
  footnotes?: any;
  documentStyle?: any;
  namedStyles?: any;
  lists?: any;
  namedRanges?: any;
  inlineObjects?: any;
  positionedObjects?: any;
}

export interface IDocBatchUpdateRequest {
  requests: any[];
}

export interface IDocBatchUpdateResponse {
  documentId: string;
  replies?: any[];
  writeControl?: any;
}

export interface IGoogleDocCreateOptions {
  /** Drive folder to create the document in. Needs Drive access. */
  folderId?: string;
  /** Plain text to put in the new document. */
  content?: string;
}

export interface IGoogleDocReplaceOptions {
  /** Match upper and lower case exactly. Defaults to false. */
  matchCase?: boolean;
}

/** A document reduced to its text, one line per paragraph. */
export interface IGoogleDocContent {
  documentId: string;
  title: string | null;
  revisionId: string | null;
  url: string;
  /** Paragraphs as lines; headings start with `#`, list items with `- `, table rows join cells with ` | `. */
  text: string;
  /** Length of the whole text, before any cut. */
  length: number;
  /** True when `text` was cut to the requested maximum length. */
  truncated: boolean;
}

export interface IGoogleDocAppendResult {
  documentId: string;
  /** True when the text was started on a new paragraph after the existing last one. */
  newParagraph: boolean;
}

/**
 * Google Slides-specific TypeScript types
 */

/** The predefined layouts a new slide can use (the Slides API's `PredefinedLayout`). */
export const GOOGLE_SLIDE_LAYOUTS = [
  'BLANK',
  'CAPTION_ONLY',
  'TITLE',
  'TITLE_AND_BODY',
  'TITLE_AND_TWO_COLUMNS',
  'TITLE_ONLY',
  'SECTION_HEADER',
  'SECTION_TITLE_AND_DESCRIPTION',
  'ONE_COLUMN_TEXT',
  'MAIN_POINT',
  'BIG_NUMBER',
] as const;

export type GoogleSlideLayout = (typeof GOOGLE_SLIDE_LAYOUTS)[number];

/** A presentation as the Slides API returns it. */
export interface IGooglePresentation {
  presentationId: string;
  title?: string | null;
  locale?: string | null;
  revisionId?: string | null;
  pageSize?: any;
  slides?: any[];
  masters?: any[];
  layouts?: any[];
  notesMaster?: any;
}

/** The text on one slide, read from its shapes and tables. */
export interface IGoogleSlideContent {
  slideId: string;
  /** Position in the presentation, counted from 0. */
  index: number;
  /** Text of the slide's title placeholder, or null when it has none or it is empty. */
  title: string | null;
  /** Text of every other shape, and each table row, in page order. Empty ones are left out. */
  text: string[];
  /** Speaker notes, or null when there are none. */
  notes: string | null;
  /** Whether the slide is skipped when presenting. */
  skipped: boolean;
}

/** A presentation reduced to the text on its slides. */
export interface IGooglePresentationOutline {
  presentationId: string;
  title: string | null;
  locale: string | null;
  revisionId: string | null;
  /** Link that opens the presentation in Google Slides. */
  url: string;
  pageSize: any;
  slides: IGoogleSlideContent[];
}

export interface IGooglePresentationCreateOptions {
  /**
   * Drive folder to create the presentation in. Needs Drive access as well as
   * Slides, because the Slides API cannot place a file in a folder.
   */
  folderId?: string;
}

export interface IGoogleSlideAddOptions {
  /** Defaults to TITLE_AND_BODY. */
  layout?: GoogleSlideLayout;
  /** Where to insert the slide, counted from 0. Omit to add it at the end. */
  insertionIndex?: number;
  /** Goes into the layout's title placeholder. */
  title?: string;
  /** Goes into the layout's body placeholder, or its subtitle when it has no body. */
  body?: string;
  /** Speaker notes. */
  notes?: string;
}

export interface IGoogleSlideAddResult {
  presentationId: string;
  slideId: string;
  layout: GoogleSlideLayout;
  /**
   * Parts that were given text but have no place on the new slide (`title`,
   * `body`, or `notes` if the slide has no speaker notes). Their text was not
   * added.
   */
  unplaced: string[];
}

export interface IGoogleSlidesReplaceOptions {
  /** Defaults to false. */
  matchCase?: boolean;
  /** Limit the replacement to these slides. Omit for the whole presentation. */
  slideIds?: string[];
}

export interface IPresentationBatchUpdateResponse {
  presentationId: string;
  replies?: any[];
  writeControl?: any;
}

import Reactory from '@reactorynet/reactory-core';
import { service } from '@reactory/server-core/application/decorators/service';
import { google } from 'googleapis';
import {
  GOOGLE_SLIDE_LAYOUTS,
  GoogleSlideLayout,
  IGooglePresentation,
  IGooglePresentationCreateOptions,
  IGooglePresentationOutline,
  IGoogleSlideAddOptions,
  IGoogleSlideAddResult,
  IGoogleSlideContent,
  IGoogleSlidesReplaceOptions,
  IPresentationBatchUpdateResponse,
} from '../types/slides.types';

export const PRESENTATION_MIME_TYPE = 'application/vnd.google-apps.presentation';

const TITLE_PLACEHOLDERS = ['TITLE', 'CENTERED_TITLE'];
// A layout without a body placeholder (TITLE, for one) usually has a subtitle.
const BODY_PLACEHOLDERS = ['BODY', 'SUBTITLE'];

/** Link that opens a presentation in Google Slides. */
export const presentationUrl = (presentationId: string): string =>
  `https://docs.google.com/presentation/d/${encodeURIComponent(presentationId)}/edit`;

const slidesError = (code: string, message: string) => Object.assign(new Error(message), { code });

/** The text of a shape or table cell, without the final paragraph break. */
export function textOf(text: any): string {
  const elements: any[] = text?.textElements ?? [];
  return elements
    .map((element) => element?.textRun?.content ?? element?.autoText?.content ?? '')
    .join('')
    .replace(/\n+$/, '');
}

/** The text a page element shows: one entry for a shape, one per row for a table. */
export function elementTexts(element: any): string[] {
  if (element?.shape) {
    const text = textOf(element.shape.text);
    return text ? [text] : [];
  }
  if (element?.table) {
    return (element.table.tableRows ?? [])
      .map((row: any) =>
        (row?.tableCells ?? [])
          .map((cell: any) => textOf(cell?.text))
          .join(' | '),
      )
      .filter((row: string) => row.replace(/[\s|]/g, '') !== '');
  }
  if (element?.elementGroup) {
    return (element.elementGroup.children ?? []).flatMap(elementTexts);
  }
  return [];
}

const placeholderType = (element: any): string | undefined => element?.shape?.placeholder?.type;

/** The first shape on a page whose placeholder type is one of `types`, tried in order. */
export function findPlaceholder(page: any, types: string[]): any | undefined {
  const elements: any[] = page?.pageElements ?? [];
  for (const type of types) {
    const match = elements.find((element) => placeholderType(element) === type);
    if (match) return match;
  }
  return undefined;
}

/** The text on one slide: its title, the rest of its text and its speaker notes. */
export function slideContent(page: any, index: number): IGoogleSlideContent {
  const titleShape = findPlaceholder(page, TITLE_PLACEHOLDERS);
  const text = (page?.pageElements ?? [])
    .filter((element: any) => element !== titleShape)
    .flatMap(elementTexts);

  const notesPage = page?.slideProperties?.notesPage;
  const notesId = notesPage?.notesProperties?.speakerNotesObjectId;
  const notesShape = notesId
    ? (notesPage?.pageElements ?? []).find((element: any) => element?.objectId === notesId)
    : undefined;
  const notes = notesShape ? textOf(notesShape.shape?.text) : '';
  const title = titleShape ? textOf(titleShape.shape?.text) : '';

  return {
    slideId: String(page?.objectId ?? ''),
    index,
    title: title || null,
    text,
    notes: notes || null,
    skipped: page?.slideProperties?.isSkipped === true,
  };
}

/** A presentation reduced to the text on its slides. */
export function outlinePresentation(presentation: IGooglePresentation): IGooglePresentationOutline {
  return {
    presentationId: presentation.presentationId,
    title: presentation.title ?? null,
    locale: presentation.locale ?? null,
    revisionId: presentation.revisionId ?? null,
    url: presentationUrl(presentation.presentationId),
    pageSize: presentation.pageSize ?? null,
    slides: (presentation.slides ?? []).map(slideContent),
  };
}

const hasText = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

/**
 * Google Slides API operations.
 *
 * Public API is **userId-first**, like the module's other services. Reading
 * needs the `slides` or `slides_readonly` scope; writing needs `slides`.
 * Creating a presentation in a Drive folder also needs Drive access.
 */
@service({
  id: 'google.SlidesService@1.0.0',
  name: 'SlidesService',
  nameSpace: 'google',
  version: '1.0.0',
  description: 'Google Slides API operations service',
  serviceType: 'data',
  lifeCycle: 'singleton',
  dependencies: [
    { id: 'google.GoogleAuthService@1.0.0', alias: 'googleAuthService' },
    { id: 'google.DriveService@1.0.0', alias: 'googleDriveService' },
  ],
})
class SlidesService implements Reactory.Service.IReactoryService {
  name: string = 'SlidesService';
  nameSpace: string = 'google';
  version: string = '1.0.0';
  context: Reactory.Server.IReactoryContext;

  constructor(
    _props: Reactory.Service.IReactoryServiceProps,
    context: Reactory.Server.IReactoryContext,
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
    const authClient = await this.authService.getAuthorizedClient(this.getUserId(userId));
    return google.slides({ version: 'v1', auth: authClient });
  }

  /** The presentation as the Slides API returns it: every page and element. */
  async getPresentation(userId: string, presentationId: string): Promise<IGooglePresentation> {
    const slides = await this.getClient(userId);
    const res = await slides.presentations.get({ presentationId });
    return res.data as IGooglePresentation;
  }

  /** The presentation's slides, each reduced to its title, text and speaker notes. */
  async getPresentationOutline(userId: string, presentationId: string): Promise<IGooglePresentationOutline> {
    return outlinePresentation(await this.getPresentation(userId, presentationId));
  }

  /**
   * Create a presentation. With `folderId` it is created through Drive, because
   * the Slides API cannot place a file in a folder; that needs Drive access.
   */
  async createPresentation(
    userId: string,
    title: string,
    options: IGooglePresentationCreateOptions = {},
  ): Promise<IGooglePresentationOutline> {
    if (options.folderId) {
      const file = await this.driveService.createFile(userId, {
        name: title,
        mimeType: PRESENTATION_MIME_TYPE,
        parents: [options.folderId],
      });
      return this.getPresentationOutline(userId, file.id);
    }

    const slides = await this.getClient(userId);
    const res = await slides.presentations.create({ requestBody: { title } });
    return outlinePresentation(res.data as IGooglePresentation);
  }

  async batchUpdate(
    userId: string,
    presentationId: string,
    requests: any[],
  ): Promise<IPresentationBatchUpdateResponse> {
    const slides = await this.getClient(userId);
    const res = await slides.presentations.batchUpdate({
      presentationId,
      requestBody: { requests },
    });
    return res.data as IPresentationBatchUpdateResponse;
  }

  /**
   * Add a slide with one of the predefined layouts, then put the title, body
   * and speaker notes into the placeholders the new slide actually has. The
   * placeholders depend on the presentation's theme, so they are read from the
   * created slide rather than assumed. Text for a part the layout has no place
   * for is reported in `unplaced`.
   */
  async addSlide(
    userId: string,
    presentationId: string,
    options: IGoogleSlideAddOptions = {},
  ): Promise<IGoogleSlideAddResult> {
    const layout: GoogleSlideLayout = options.layout ?? 'TITLE_AND_BODY';
    if (!(GOOGLE_SLIDE_LAYOUTS as readonly string[]).includes(layout)) {
      throw slidesError(
        'GOOGLE_SLIDES_UNKNOWN_LAYOUT',
        `Unknown slide layout: ${layout}. Use one of: ${GOOGLE_SLIDE_LAYOUTS.join(', ')}`,
      );
    }
    const { insertionIndex } = options;
    if (insertionIndex !== undefined && insertionIndex !== null && (!Number.isInteger(insertionIndex) || insertionIndex < 0)) {
      throw slidesError('GOOGLE_SLIDES_INVALID_INDEX', 'insertionIndex must be a whole number from 0.');
    }

    const created = await this.batchUpdate(userId, presentationId, [
      {
        createSlide: {
          ...(insertionIndex !== undefined && insertionIndex !== null ? { insertionIndex } : {}),
          slideLayoutReference: { predefinedLayout: layout },
        },
      },
    ]);
    const slideId: string = created?.replies?.[0]?.createSlide?.objectId;
    if (!slideId) {
      throw slidesError('GOOGLE_SLIDES_NO_SLIDE_ID', 'Google did not return the new slide id.');
    }

    const result: IGoogleSlideAddResult = { presentationId, slideId, layout, unplaced: [] };
    if (!hasText(options.title) && !hasText(options.body) && !hasText(options.notes)) return result;

    try {
      const slides = await this.getClient(userId);
      const page = (await slides.presentations.pages.get({ presentationId, pageObjectId: slideId })).data;
      const requests: any[] = [];
      const insert = (objectId: string, text: string) =>
        requests.push({ insertText: { objectId, insertionIndex: 0, text } });

      const parts: Array<[keyof IGoogleSlideAddOptions & string, string[]]> = [
        ['title', TITLE_PLACEHOLDERS],
        ['body', BODY_PLACEHOLDERS],
      ];
      for (const [part, types] of parts) {
        const text = options[part];
        if (!hasText(text)) continue;
        const shape = findPlaceholder(page, types);
        if (shape?.objectId) insert(shape.objectId, text);
        else result.unplaced.push(part);
      }

      // Inserting into the speaker-notes id creates the notes shape if needed.
      const notesId = page?.slideProperties?.notesPage?.notesProperties?.speakerNotesObjectId;
      if (hasText(options.notes)) {
        if (notesId) insert(notesId, options.notes);
        else result.unplaced.push('notes');
      }

      if (requests.length > 0) await this.batchUpdate(userId, presentationId, requests);
    } catch (error: any) {
      throw Object.assign(
        new Error(`The slide was added (slideId ${slideId}) but its text could not be inserted: ${error?.message ?? error}`),
        { code: error?.code, slideId },
      );
    }
    return result;
  }

  /**
   * Replace every occurrence of `findText`, across the presentation or on the
   * given slides. Returns how many occurrences were changed.
   */
  async replaceText(
    userId: string,
    presentationId: string,
    findText: string,
    replaceText: string,
    options: IGoogleSlidesReplaceOptions = {},
  ): Promise<number> {
    if (!hasText(findText)) {
      throw slidesError('GOOGLE_SLIDES_EMPTY_FIND', 'findText must not be empty.');
    }
    const slideIds = (options.slideIds ?? []).filter(hasText);
    const response = await this.batchUpdate(userId, presentationId, [
      {
        replaceAllText: {
          containsText: { text: findText, matchCase: options.matchCase === true },
          replaceText: replaceText ?? '',
          ...(slideIds.length > 0 ? { pageObjectIds: slideIds } : {}),
        },
      },
    ]);
    return response?.replies?.[0]?.replaceAllText?.occurrencesChanged ?? 0;
  }

  /**
   * Delete one slide. Refuses an id that is not a slide of this presentation,
   * so a shape or table id cannot be deleted by mistake.
   */
  async deleteSlide(userId: string, presentationId: string, slideId: string): Promise<void> {
    const slides = await this.getClient(userId);
    const res = await slides.presentations.get({ presentationId, fields: 'slides(objectId)' });
    const isSlide = (res.data?.slides ?? []).some((slide: any) => slide?.objectId === slideId);
    if (!isSlide) {
      throw slidesError('GOOGLE_SLIDES_NOT_A_SLIDE', `${slideId} is not a slide in this presentation.`);
    }
    await this.batchUpdate(userId, presentationId, [{ deleteObject: { objectId: slideId } }]);
  }
}

export const SlidesServiceDefinition: Reactory.Service.IReactoryServiceDefinition<SlidesService> = {
  service: (props: any, context: any) => new SlidesService(props, context),
  id: 'google.SlidesService@1.0.0',
  name: 'SlidesService',
  nameSpace: 'google',
  version: '1.0.0',
  description: 'Google Slides API operations service',
  serviceType: 'data',
  dependencies: [
    { id: 'google.GoogleAuthService@1.0.0', alias: 'googleAuthService' },
    { id: 'google.DriveService@1.0.0', alias: 'googleDriveService' },
  ],
};

export { SlidesService };

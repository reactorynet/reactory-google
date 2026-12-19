/**
 * Google Slides support: the scopes, the outline reader, SlidesService (with
 * the googleapis client mocked, so no network call is made), the resolver, the
 * schema and the AI tools.
 */
import fs from 'fs';
import path from 'path';
import { buildSchema, parse, validate } from 'graphql';
import {
  SlidesService,
  PRESENTATION_MIME_TYPE,
  outlinePresentation,
} from '../services/SlidesService';
import SlidesResolver from '../graphql/resolvers/SlidesResolver';
import { GOOGLE_MACROS } from '../ai/macros';
import { GOOGLE_SLIDE_LAYOUTS } from '../types/slides.types';
import { GOOGLE_SCOPES, getServiceAccess, resolveRequestedScopes } from '../utils/scope-helpers';

const mockSlidesClient = {
  presentations: {
    get: jest.fn(),
    create: jest.fn(),
    batchUpdate: jest.fn(),
    pages: { get: jest.fn() },
  },
};
const mockSlidesFactory = jest.fn((_options: any) => mockSlidesClient);

jest.mock('googleapis', () => ({
  google: { slides: (options: any) => mockSlidesFactory(options) },
}));

const USER_ID = 'user-1';
const PRESENTATIONS = 'https://www.googleapis.com/auth/presentations';
const PRESENTATIONS_READONLY = 'https://www.googleapis.com/auth/presentations.readonly';

const runs = (...contents: string[]) => ({ textElements: contents.map((content) => ({ textRun: { content } })) });

const presentationFixture: any = {
  presentationId: 'pres-1',
  title: 'Quarterly review',
  locale: 'en',
  revisionId: 'rev-9',
  pageSize: { width: { magnitude: 9144000, unit: 'EMU' } },
  slides: [
    {
      objectId: 'slide-a',
      pageElements: [
        { objectId: 'title-a', shape: { placeholder: { type: 'CENTERED_TITLE' }, text: runs('Quarterly review\n') } },
        { objectId: 'sub-a', shape: { placeholder: { type: 'SUBTITLE' }, text: runs('Team ', 'update\n') } },
        { objectId: 'empty-a', shape: { shapeType: 'TEXT_BOX' } },
      ],
      slideProperties: {
        notesPage: {
          notesProperties: { speakerNotesObjectId: 'notes-a' },
          pageElements: [
            { objectId: 'thumb-a', shape: { text: runs('not the notes\n') } },
            { objectId: 'notes-a', shape: { text: runs('Welcome everyone\n') } },
          ],
        },
      },
    },
    {
      objectId: 'slide-b',
      pageElements: [
        { objectId: 'title-b', shape: { placeholder: { type: 'TITLE' }, text: runs('Numbers\n') } },
        {
          objectId: 'table-b',
          table: {
            tableRows: [
              { tableCells: [{ text: runs('Region\n') }, { text: runs('Sales\n') }] },
              { tableCells: [{ text: runs('\n') }, {}] },
              { tableCells: [{ text: runs('North\n') }, { text: runs('12\n') }] },
            ],
          },
        },
        {
          objectId: 'group-b',
          elementGroup: {
            children: [
              {
                objectId: 'number-b',
                shape: { text: { textElements: [{ paragraphMarker: {} }, { autoText: { type: 'SLIDE_NUMBER', content: '2' } }] } },
              },
              { objectId: 'image-b', image: {} },
            ],
          },
        },
      ],
      slideProperties: {
        isSkipped: true,
        notesPage: { notesProperties: { speakerNotesObjectId: 'notes-b' }, pageElements: [] },
      },
    },
  ],
};

const resetClient = () => {
  mockSlidesFactory.mockClear();
  mockSlidesClient.presentations.get.mockReset();
  mockSlidesClient.presentations.create.mockReset();
  mockSlidesClient.presentations.batchUpdate.mockReset();
  mockSlidesClient.presentations.pages.get.mockReset();
};

describe('Slides scopes', () => {
  it('resolves the slides service keys to the presentations scopes', () => {
    expect(GOOGLE_SCOPES.slides).toEqual([PRESENTATIONS]);
    expect(resolveRequestedScopes(['slides'])).toContain(PRESENTATIONS);
    expect(resolveRequestedScopes([' Slides_Readonly '], { includeProfile: false })).toEqual([PRESENTATIONS_READONLY]);
  });

  it('reports slides coverage in the connection status', () => {
    const access = getServiceAccess([PRESENTATIONS]);
    expect(access.find((a) => a.service === 'slides')).toEqual({ service: 'slides', granted: true, missingScopes: [] });
    expect(getServiceAccess([]).find((a) => a.service === 'slides')!.missingScopes).toEqual([PRESENTATIONS]);
  });
});

describe('outlinePresentation', () => {
  it('reduces each slide to its title, text, speaker notes and skipped flag', () => {
    const outline = outlinePresentation(presentationFixture as any);
    expect(outline).toMatchObject({
      presentationId: 'pres-1',
      title: 'Quarterly review',
      locale: 'en',
      revisionId: 'rev-9',
      url: 'https://docs.google.com/presentation/d/pres-1/edit',
    });
    expect(outline.slides).toEqual([
      { slideId: 'slide-a', index: 0, title: 'Quarterly review', text: ['Team update'], notes: 'Welcome everyone', skipped: false },
      { slideId: 'slide-b', index: 1, title: 'Numbers', text: ['Region | Sales', 'North | 12', '2'], notes: null, skipped: true },
    ]);
  });

  it('copes with a presentation that has no slides yet', () => {
    expect(outlinePresentation({ presentationId: 'p' }).slides).toEqual([]);
  });
});

describe('SlidesService', () => {
  const build = () => {
    const auth = { getAuthorizedClient: jest.fn(async (uid: string) => ({ authFor: uid })) };
    const drive = { createFile: jest.fn() };
    const context: any = {
      user: { _id: 'context-user' },
      getService: jest.fn((id: string) => {
        if (id === 'google.GoogleAuthService@1.0.0') return auth;
        if (id === 'google.DriveService@1.0.0') return drive;
        return null;
      }),
    };
    return { svc: new SlidesService({} as any, context), auth, drive };
  };

  beforeEach(resetClient);

  const requestsOf = (callIndex: number) =>
    mockSlidesClient.presentations.batchUpdate.mock.calls[callIndex][0].requestBody.requests;

  it('reads the presentation as the named user and outlines it', async () => {
    const { svc, auth } = build();
    mockSlidesClient.presentations.get.mockResolvedValue({ data: presentationFixture });

    const outline = await svc.getPresentationOutline(USER_ID, 'pres-1');

    expect(auth.getAuthorizedClient).toHaveBeenCalledWith(USER_ID);
    expect(mockSlidesFactory).toHaveBeenCalledWith({ version: 'v1', auth: { authFor: USER_ID } });
    expect(mockSlidesClient.presentations.get).toHaveBeenCalledWith({ presentationId: 'pres-1' });
    expect(outline.slides.map((s) => s.slideId)).toEqual(['slide-a', 'slide-b']);
  });

  it('creates a presentation through the Slides API when no folder is given', async () => {
    const { svc, drive } = build();
    mockSlidesClient.presentations.create.mockResolvedValue({ data: { presentationId: 'new-1', title: 'Deck' } });

    const created = await svc.createPresentation(USER_ID, 'Deck');

    expect(mockSlidesClient.presentations.create).toHaveBeenCalledWith({ requestBody: { title: 'Deck' } });
    expect(drive.createFile).not.toHaveBeenCalled();
    expect(created).toMatchObject({ presentationId: 'new-1', url: 'https://docs.google.com/presentation/d/new-1/edit', slides: [] });
  });

  it('creates a presentation in a folder through Drive, then reads it', async () => {
    const { svc, drive } = build();
    drive.createFile.mockResolvedValue({ id: 'new-2' });
    mockSlidesClient.presentations.get.mockResolvedValue({ data: { presentationId: 'new-2', title: 'Deck', slides: [] } });

    const created = await svc.createPresentation(USER_ID, 'Deck', { folderId: 'folder-1' });

    expect(drive.createFile).toHaveBeenCalledWith(USER_ID, {
      name: 'Deck',
      mimeType: PRESENTATION_MIME_TYPE,
      parents: ['folder-1'],
    });
    expect(mockSlidesClient.presentations.create).not.toHaveBeenCalled();
    expect(mockSlidesClient.presentations.get).toHaveBeenCalledWith({ presentationId: 'new-2' });
    expect(created.presentationId).toBe('new-2');
  });

  it('adds a slide and fills the placeholders the new slide has', async () => {
    const { svc } = build();
    mockSlidesClient.presentations.batchUpdate
      .mockResolvedValueOnce({ data: { replies: [{ createSlide: { objectId: 's-new' } }] } })
      .mockResolvedValueOnce({ data: { replies: [{}, {}, {}] } });
    mockSlidesClient.presentations.pages.get.mockResolvedValue({
      data: {
        objectId: 's-new',
        pageElements: [
          { objectId: 'ph-title', shape: { placeholder: { type: 'CENTERED_TITLE' } } },
          { objectId: 'ph-sub', shape: { placeholder: { type: 'SUBTITLE' } } },
        ],
        slideProperties: { notesPage: { notesProperties: { speakerNotesObjectId: 'ph-notes' } } },
      },
    });

    const result = await svc.addSlide(USER_ID, 'pres-1', {
      layout: 'TITLE',
      insertionIndex: 2,
      title: 'Hello',
      body: 'World',
      notes: 'Say hi',
    });

    expect(requestsOf(0)).toEqual([
      { createSlide: { insertionIndex: 2, slideLayoutReference: { predefinedLayout: 'TITLE' } } },
    ]);
    expect(mockSlidesClient.presentations.pages.get).toHaveBeenCalledWith({ presentationId: 'pres-1', pageObjectId: 's-new' });
    expect(requestsOf(1)).toEqual([
      { insertText: { objectId: 'ph-title', insertionIndex: 0, text: 'Hello' } },
      { insertText: { objectId: 'ph-sub', insertionIndex: 0, text: 'World' } },
      { insertText: { objectId: 'ph-notes', insertionIndex: 0, text: 'Say hi' } },
    ]);
    expect(result).toEqual({ presentationId: 'pres-1', slideId: 's-new', layout: 'TITLE', unplaced: [] });
  });

  it('prefers a body placeholder to a subtitle, and reports parts the slide has no place for', async () => {
    const { svc } = build();
    mockSlidesClient.presentations.batchUpdate
      .mockResolvedValueOnce({ data: { replies: [{ createSlide: { objectId: 's-new' } }] } })
      .mockResolvedValueOnce({ data: { replies: [{}] } });
    mockSlidesClient.presentations.pages.get.mockResolvedValue({
      data: {
        pageElements: [
          { objectId: 'ph-sub', shape: { placeholder: { type: 'SUBTITLE' } } },
          { objectId: 'ph-body', shape: { placeholder: { type: 'BODY' } } },
        ],
      },
    });

    const result = await svc.addSlide(USER_ID, 'pres-1', { title: 'No title here', body: 'Points' });

    expect(requestsOf(0)).toEqual([{ createSlide: { slideLayoutReference: { predefinedLayout: 'TITLE_AND_BODY' } } }]);
    expect(requestsOf(1)).toEqual([{ insertText: { objectId: 'ph-body', insertionIndex: 0, text: 'Points' } }]);
    expect(result.unplaced).toEqual(['title']);
  });

  it('adds a slide without text in one call', async () => {
    const { svc } = build();
    mockSlidesClient.presentations.batchUpdate.mockResolvedValue({
      data: { replies: [{ createSlide: { objectId: 's-blank' } }] },
    });

    const result = await svc.addSlide(USER_ID, 'pres-1', { layout: 'BLANK' });

    expect(mockSlidesClient.presentations.batchUpdate).toHaveBeenCalledTimes(1);
    expect(mockSlidesClient.presentations.pages.get).not.toHaveBeenCalled();
    expect(result).toEqual({ presentationId: 'pres-1', slideId: 's-blank', layout: 'BLANK', unplaced: [] });
  });

  it('refuses an unknown layout or a bad position before calling Google', async () => {
    const { svc } = build();
    await expect(svc.addSlide(USER_ID, 'pres-1', { layout: 'FANCY' as any })).rejects.toMatchObject({
      code: 'GOOGLE_SLIDES_UNKNOWN_LAYOUT',
    });
    for (const insertionIndex of [-1, 1.5]) {
      await expect(svc.addSlide(USER_ID, 'pres-1', { insertionIndex })).rejects.toMatchObject({
        code: 'GOOGLE_SLIDES_INVALID_INDEX',
      });
    }
    expect(mockSlidesClient.presentations.batchUpdate).not.toHaveBeenCalled();
  });

  it('names the added slide when its text cannot be inserted', async () => {
    const { svc } = build();
    mockSlidesClient.presentations.batchUpdate.mockResolvedValueOnce({
      data: { replies: [{ createSlide: { objectId: 's-new' } }] },
    });
    mockSlidesClient.presentations.pages.get.mockRejectedValue(
      Object.assign(new Error('Request had insufficient authentication scopes.'), { code: 403 }),
    );

    await expect(svc.addSlide(USER_ID, 'pres-1', { title: 'Hello' })).rejects.toMatchObject({
      code: 403,
      slideId: 's-new',
      message: expect.stringContaining('slideId s-new'),
    });
  });

  it('replaces text and returns how many occurrences changed', async () => {
    const { svc } = build();
    mockSlidesClient.presentations.batchUpdate
      .mockResolvedValueOnce({ data: { replies: [{ replaceAllText: { occurrencesChanged: 3 } }] } })
      .mockResolvedValueOnce({ data: { replies: [{ replaceAllText: {} }] } });

    await expect(
      svc.replaceText(USER_ID, 'pres-1', 'Q3', 'Q4', { matchCase: true, slideIds: ['slide-b'] }),
    ).resolves.toBe(3);
    expect(requestsOf(0)).toEqual([
      {
        replaceAllText: {
          containsText: { text: 'Q3', matchCase: true },
          replaceText: 'Q4',
          pageObjectIds: ['slide-b'],
        },
      },
    ]);

    await expect(svc.replaceText(USER_ID, 'pres-1', 'Q3', 'Q4')).resolves.toBe(0);
    expect(requestsOf(1)).toEqual([
      { replaceAllText: { containsText: { text: 'Q3', matchCase: false }, replaceText: 'Q4' } },
    ]);
  });

  it('refuses to replace an empty string', async () => {
    const { svc } = build();
    await expect(svc.replaceText(USER_ID, 'pres-1', '', 'x')).rejects.toMatchObject({ code: 'GOOGLE_SLIDES_EMPTY_FIND' });
    expect(mockSlidesClient.presentations.batchUpdate).not.toHaveBeenCalled();
  });

  it('deletes a slide of the presentation', async () => {
    const { svc } = build();
    mockSlidesClient.presentations.get.mockResolvedValue({ data: { slides: [{ objectId: 'slide-a' }, { objectId: 'slide-b' }] } });
    mockSlidesClient.presentations.batchUpdate.mockResolvedValue({ data: {} });

    await svc.deleteSlide(USER_ID, 'pres-1', 'slide-b');

    expect(mockSlidesClient.presentations.get).toHaveBeenCalledWith({ presentationId: 'pres-1', fields: 'slides(objectId)' });
    expect(requestsOf(0)).toEqual([{ deleteObject: { objectId: 'slide-b' } }]);
  });

  it('refuses to delete anything that is not a slide', async () => {
    const { svc } = build();
    mockSlidesClient.presentations.get.mockResolvedValue({ data: { slides: [{ objectId: 'slide-a' }] } });

    await expect(svc.deleteSlide(USER_ID, 'pres-1', 'table-b')).rejects.toMatchObject({ code: 'GOOGLE_SLIDES_NOT_A_SLIDE' });
    expect(mockSlidesClient.presentations.batchUpdate).not.toHaveBeenCalled();
  });
});

describe('SlidesResolver', () => {
  const resolverMap: any = (SlidesResolver as any).prototype.resolver ?? (SlidesResolver as any).resolver;
  const slidesService: any = {
    getPresentationOutline: jest.fn().mockResolvedValue({ presentationId: 'p' }),
    createPresentation: jest.fn().mockResolvedValue({ presentationId: 'p' }),
    addSlide: jest.fn().mockResolvedValue({ slideId: 's' }),
    replaceText: jest.fn().mockResolvedValue(2),
    deleteSlide: jest.fn().mockResolvedValue(undefined),
  };
  const context: any = {
    user: { _id: USER_ID },
    hasRole: () => true,
    getService: (id: string) => (id === 'google.SlidesService@1.0.0' ? slidesService : null),
  };
  // The methods carry the @roles check, which asks the context for the role,
  // and use the resolver's own getService helper.
  const instance = Object.create((SlidesResolver as any).prototype);
  const call = (name: string, params: Record<string, unknown>) =>
    (SlidesResolver as any).prototype[name].call(instance, {}, params, context);

  it('registers the query and mutations', () => {
    expect(resolverMap.Query.googlePresentation).toBeDefined();
    for (const name of ['googlePresentationCreate', 'googleSlideAdd', 'googlePresentationReplaceText', 'googleSlideDelete']) {
      expect(resolverMap.Mutation[name]).toBeDefined();
    }
  });

  it('calls the service as the signed-in user, turning GraphQL nulls into omitted options', async () => {
    await call('getPresentation', { presentationId: 'p' });
    expect(slidesService.getPresentationOutline).toHaveBeenCalledWith(USER_ID, 'p');

    await call('createPresentation', { title: 'Deck', folderId: null });
    expect(slidesService.createPresentation).toHaveBeenCalledWith(USER_ID, 'Deck', { folderId: undefined });

    await call('addSlide', { presentationId: 'p', layout: 'TITLE', title: 'T', body: null });
    expect(slidesService.addSlide).toHaveBeenCalledWith(USER_ID, 'p', {
      layout: 'TITLE',
      insertionIndex: undefined,
      title: 'T',
      body: undefined,
      notes: undefined,
    });

    await expect(call('replaceText', { presentationId: 'p', findText: 'a', replaceText: 'b' })).resolves.toBe(2);
    expect(slidesService.replaceText).toHaveBeenCalledWith(USER_ID, 'p', 'a', 'b', { matchCase: false, slideIds: undefined });

    await expect(call('deleteSlide', { presentationId: 'p', slideId: 's' })).resolves.toBe(true);
    expect(slidesService.deleteSlide).toHaveBeenCalledWith(USER_ID, 'p', 's');
  });
});

describe('Slides schema', () => {
  const typesDir = path.join(__dirname, '../graphql/types');
  const sdl = fs.readFileSync(path.join(typesDir, 'Slides.graphql'), 'utf8');
  const schema = buildSchema(`scalar JSON\ntype Query { _empty: Boolean }\ntype Mutation { _empty: Boolean }\n${sdl}`);

  it('is loaded with the other Google types', () => {
    expect(fs.readFileSync(path.join(typesDir, 'index.ts'), 'utf8')).toMatch(/'Slides'/);
  });

  it('accepts the documents a client would send', () => {
    const documents = [
      'query { googlePresentation(presentationId: "p") { presentationId title url slides { slideId index title text notes skipped } } }',
      'mutation { googlePresentationCreate(title: "Deck", folderId: "f") { presentationId url } }',
      'mutation { googleSlideAdd(presentationId: "p", layout: TITLE_AND_BODY, insertionIndex: 1, title: "T", body: "B", notes: "N") { slideId layout unplaced } }',
      'mutation { googlePresentationReplaceText(presentationId: "p", findText: "a", replaceText: "b", matchCase: true, slideIds: ["s"]) }',
      'mutation { googleSlideDelete(presentationId: "p", slideId: "s") }',
    ];
    for (const document of documents) {
      expect(validate(schema, parse(document))).toEqual([]);
    }
  });

  it('offers exactly the layouts the service accepts', () => {
    const layoutEnum: any = schema.getType('GoogleSlideLayout');
    expect(layoutEnum.getValues().map((v: any) => v.name)).toEqual([...GOOGLE_SLIDE_LAYOUTS]);
  });
});

describe('Slides AI tools', () => {
  const macro = (name: string): any => GOOGLE_MACROS.find((m) => m.name === name);
  const slidesService: any = {
    getPresentationOutline: jest.fn(),
    createPresentation: jest.fn(),
    addSlide: jest.fn(),
    replaceText: jest.fn(),
    deleteSlide: jest.fn(),
  };
  const stateWith = (service: any): any => ({
    context: { user: { _id: USER_ID }, getService: (id: string) => (id === 'google.SlidesService@1.0.0' ? service : null) },
  });

  beforeEach(() => Object.values(slidesService).forEach((fn: any) => fn.mockReset()));

  it('lets only ReadPresentation run without approval', () => {
    const safety = Object.fromEntries(
      ['ReadPresentation', 'CreatePresentation', 'AddSlide', 'ReplacePresentationText', 'DeleteSlide'].map((name) => [
        name,
        macro(name).tools[0].safeForAutoExecution,
      ]),
    );
    expect(safety).toEqual({
      ReadPresentation: true,
      CreatePresentation: false,
      AddSlide: false,
      ReplacePresentationText: false,
      DeleteSlide: false,
    });
    expect(macro('AddSlide').tools[0].function.parameters.properties.layout.enum).toEqual([...GOOGLE_SLIDE_LAYOUTS]);
  });

  it('reads a presentation as the chat user', async () => {
    slidesService.getPresentationOutline.mockResolvedValue({ presentationId: 'p', slides: [] });
    const result = await macro('ReadPresentation').component({ presentationId: 'p' }, stateWith(slidesService));
    expect(slidesService.getPresentationOutline).toHaveBeenCalledWith(USER_ID, 'p');
    expect(result).toMatchObject({ success: true, data: { presentationId: 'p' } });
  });

  it('tells the agent which parts of a new slide had no place', async () => {
    slidesService.addSlide.mockResolvedValue({ slideId: 's', layout: 'TITLE_ONLY', unplaced: ['body'] });
    const result = await macro('AddSlide').component(
      { presentationId: 'p', layout: 'TITLE_ONLY', title: 'T', body: 'B' },
      stateWith(slidesService),
    );
    expect(slidesService.addSlide).toHaveBeenCalledWith(USER_ID, 'p', {
      layout: 'TITLE_ONLY',
      insertionIndex: undefined,
      title: 'T',
      body: 'B',
      notes: undefined,
    });
    expect(result.message).toMatch(/TITLE_ONLY layout has no place for: body/);
  });

  it('reports a replacement that matched nothing', async () => {
    slidesService.replaceText.mockResolvedValue(0);
    const result = await macro('ReplacePresentationText').component(
      { presentationId: 'p', findText: 'a', replaceText: 'b' },
      stateWith(slidesService),
    );
    expect(result).toMatchObject({ success: true, data: { occurrencesChanged: 0 } });
    expect(result.message).toMatch(/nothing was changed/);
  });

  it('sends the agent to GetAuthUrl when the slides permission is missing', async () => {
    slidesService.deleteSlide.mockRejectedValue(
      Object.assign(new Error('Request had insufficient authentication scopes.'), { code: 403 }),
    );
    const result = await macro('DeleteSlide').component({ presentationId: 'p', slideId: 's' }, stateWith(slidesService));
    expect(result).toMatchObject({ success: false, code: 403 });
    expect(result.instructions).toMatch(/GetAuthUrl/);
  });

  it('fails cleanly when the Slides service is not registered', async () => {
    const result = await macro('CreatePresentation').component({ title: 'Deck' }, stateWith(null));
    expect(result).toMatchObject({ success: false, error: 'Slides Service not available' });
  });
});

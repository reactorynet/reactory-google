/**
 * Drive search page size: the SearchDrive tool and the driveSearch query pass
 * the page size as DriveService's `maxResults` (they used to pass `pageSize`,
 * which the service ignores, so Google returned up to 100 files).
 */
import { GOOGLE_MACROS } from '../ai/macros';
import DriveResolver from '../graphql/resolvers/DriveResolver';

const USER_ID = 'user-1';

describe('SearchDrive page size', () => {
  const driveService = { searchFiles: jest.fn().mockResolvedValue({ files: [] }) };
  const state: any = {
    context: {
      user: { _id: USER_ID },
      getService: (id: string) => (id === 'google.DriveService@1.0.0' ? driveService : null),
    },
  };
  const searchDrive = (params: Record<string, unknown>) =>
    (GOOGLE_MACROS.find((m) => m.name === 'SearchDrive') as any).component(params, state);
  const query = "name contains 'Budget' and trashed = false";

  beforeEach(() => driveService.searchFiles.mockClear());

  it.each([
    [undefined, 20],
    [5, 5],
    [5.7, 5],
    ['10', 10],
    [0, 20],
    [-3, 1],
    [500, 100],
    ['many', 20],
  ])('pageSize %p asks Drive for %p files', async (pageSize, expected) => {
    const result = await searchDrive({ query, pageSize });
    expect(result.success).toBe(true);
    expect(driveService.searchFiles).toHaveBeenCalledWith(USER_ID, query, { maxResults: expected });
  });

  it('explains the query syntax in the tool description', () => {
    const tool: any = (GOOGLE_MACROS.find((m) => m.name === 'SearchDrive') as any).tools[0].function;
    expect(tool.description).toMatch(/Drive search expression, not plain words/);
    expect(tool.description).toMatch(/trashed = false/);
    expect(tool.parameters.properties.query.description).toMatch(/single quotes/);
  });
});

describe('driveSearch query page size', () => {
  const driveService = { searchFiles: jest.fn().mockResolvedValue({ files: [] }) };
  const context: any = {
    user: { _id: USER_ID },
    hasRole: () => true,
    getService: (id: string) => (id === 'google.DriveService@1.0.0' ? driveService : null),
  };
  const instance = Object.create((DriveResolver as any).prototype);
  const call = (params: Record<string, unknown>) =>
    (DriveResolver as any).prototype.searchFiles.call(instance, {}, params, context);

  beforeEach(() => driveService.searchFiles.mockClear());

  it('passes pageSize as maxResults and the page token through', async () => {
    await call({ query: "name = 'x'", pageSize: 7, pageToken: 'next' });
    expect(driveService.searchFiles).toHaveBeenCalledWith(USER_ID, "name = 'x'", { maxResults: 7, pageToken: 'next' });
  });

  it('turns GraphQL nulls into omitted options', async () => {
    await call({ query: "name = 'x'", pageSize: null, pageToken: null });
    expect(driveService.searchFiles).toHaveBeenCalledWith(USER_ID, "name = 'x'", {
      maxResults: undefined,
      pageToken: undefined,
    });
  });
});

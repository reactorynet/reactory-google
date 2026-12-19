/**
 * Google Workspace skills: the definitions, the markdown files they point to,
 * that the files only name tools, codes, statuses, services and layouts that
 * exist, and that the reactor's own searchSkills / readSkill tools find and
 * read them once the module registers them.
 */
import fs from 'fs';
import path from 'path';
import yaml from 'js-yaml';
import { GOOGLE_SKILLS } from '../ai/skills';
import aiExports from '../ai';
import { GOOGLE_TOOLS } from '../ai/macros';
import { GOOGLE_SLIDE_LAYOUTS } from '../types/slides.types';
import { GoogleConnectionStatus } from '../types/google.types';
import { GOOGLE_SCOPES } from '../utils/scope-helpers';

// The reactor's skill tools read the enabled modules from this registry.
jest.mock('@reactory/server-core/modules', () => ({
  enabled: [{ id: 'reactory-google', reactor: { skills: require('../ai/skills').GOOGLE_SKILLS } }],
}));

// eslint-disable-next-line import/first
import { searchSkills } from '@reactory/server-modules/reactory-reactor/ai/macro/skills/searchSkills.macro';
// eslint-disable-next-line import/first
import { readSkill } from '@reactory/server-modules/reactory-reactor/ai/macro/skills/readSkill.macro';

const MODULE_ROOT = path.resolve(__dirname, '..');
const content = (skillName: string): string => {
  const skill = GOOGLE_SKILLS.find((s) => s.name === skillName);
  if (!skill) throw new Error(`No skill ${skillName}`);
  return fs.readFileSync(skill.filePath, 'utf8');
};
const allSkillText = () => GOOGLE_SKILLS.map((s) => fs.readFileSync(s.filePath, 'utf8')).join('\n');

/** Every module source file, to check that codes named in the skills exist. */
const moduleSource = (): string => {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (['node_modules', '__tests__', 'skills', 'docs'].includes(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.ts')) out.push(fs.readFileSync(full, 'utf8'));
    }
  };
  walk(MODULE_ROOT);
  return out.join('\n');
};

describe('Google skills', () => {
  it('defines five skills with ids built from the google namespace', () => {
    expect(GOOGLE_SKILLS.map((s) => s.name)).toEqual([
      'googleConnection',
      'findingDriveFiles',
      'workingWithSheets',
      'workingWithDocs',
      'buildingPresentations',
    ]);
    const ids = GOOGLE_SKILLS.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const skill of GOOGLE_SKILLS) {
      expect(skill.id).toBe(`google.${skill.name}@1.0.0`);
      expect(skill.nameSpace).toBe('google');
      expect(skill.version).toBe('1.0.0');
      expect(skill.roles).toEqual(['USER', 'ADMIN']);
      expect(skill.tags).toContain('google');
      expect(skill.description.length).toBeGreaterThan(80);
      expect(skill.examples).toEqual([`@readSkill(id: "${skill.id}")`]);
    }
  });

  it('points every skill at a markdown file in the module that starts with a heading', () => {
    for (const skill of GOOGLE_SKILLS) {
      expect(path.isAbsolute(skill.filePath)).toBe(true);
      expect(skill.filePath.startsWith(path.join(MODULE_ROOT, 'ai', 'skills') + path.sep)).toBe(true);
      expect(skill.filePath.endsWith('.md')).toBe(true);
      expect(fs.readFileSync(skill.filePath, 'utf8')).toMatch(/^# \S/);
    }
  });

  it('is exported from the ai index and registered on the module', () => {
    expect((aiExports as any).skills).toBe(GOOGLE_SKILLS);
    const moduleIndex = fs.readFileSync(path.join(MODULE_ROOT, 'index.ts'), 'utf8');
    expect(moduleIndex).toMatch(/skills: GOOGLE_SKILLS/);
    expect(moduleIndex).toMatch(/^\s+reactor,$/m);
  });

  it('names only tools that exist', () => {
    const tools = new Set([...GOOGLE_TOOLS.map((t) => t.function.name), 'searchSkills', 'readSkill']);
    const named = new Set(
      Array.from(allSkillText().matchAll(/`([A-Z][a-z0-9]+(?:[A-Z][a-z0-9]*)+)`/g), (m) => m[1]),
    );
    expect(named.size).toBeGreaterThan(15);
    for (const name of named) expect(tools).toContain(name);
  });

  it('refers only to skills that exist', () => {
    const names = new Set(GOOGLE_SKILLS.map((s) => s.name));
    const referenced = Array.from(allSkillText().matchAll(/the\s+`(\w+)`\s+skill/g), (m) => m[1]);
    expect(referenced.length).toBeGreaterThan(0);
    for (const name of referenced) expect(names).toContain(name);
  });

  it('names only error codes the module raises', () => {
    const source = moduleSource();
    const codes = new Set(Array.from(allSkillText().matchAll(/\bGOOGLE_[A-Z_]+\b/g), (m) => m[0]));
    expect(codes).toEqual(
      new Set(['GOOGLE_UNKNOWN_SCOPE', 'GOOGLE_NOT_CONNECTED', 'GOOGLE_RECONNECT_REQUIRED', 'GOOGLE_SHEETS_INVALID_VALUES']),
    );
    for (const code of codes) expect(source).toContain(`'${code}'`);
  });

  it('describes the connection statuses and service names the module uses', () => {
    const text = content('googleConnection');
    const statuses = Object.values(GoogleConnectionStatus).filter((s) => s !== GoogleConnectionStatus.AUTHORIZING);
    for (const status of statuses) expect(text).toContain(`| \`${status}\` |`);

    const table = text.split('## Service names')[1].split('\n## ')[0];
    const rows = table.split('\n').filter((line) => line.startsWith('| ') && !line.startsWith('| Task |'));
    const services = rows.flatMap((row) => {
      const cells = row.split(' | ');
      return Array.from(cells[cells.length - 1].matchAll(/`([a-z_]+)`/g), (m) => m[1]);
    });
    expect(services).toEqual(expect.arrayContaining(['gmail', 'calendar', 'drive', 'docs', 'sheets', 'slides', 'contacts', 'tasks']));
    for (const service of services) expect(Object.keys(GOOGLE_SCOPES)).toContain(service);
  });

  it('lists every slide layout and no others', () => {
    const text = content('buildingPresentations');
    const table = text.split('## Layouts and text')[1].split('\n## ')[0];
    const named = new Set(Array.from(table.matchAll(/`([A-Z][A-Z_]+)`/g), (m) => m[1]));
    expect(named).toEqual(new Set(GOOGLE_SLIDE_LAYOUTS));
  });

  it('tells the persona when to read the skills, and gives it the skill tools', () => {
    const persona: any = yaml.load(
      fs.readFileSync(path.join(MODULE_ROOT, 'ai/persona/GoogleWorkspaceAssistant/agent.yaml'), 'utf8'),
    );
    expect(persona.tools.includes).toEqual(expect.arrayContaining(['searchSkills', 'readSkill']));
    for (const skill of GOOGLE_SKILLS) expect(persona.features).toContain(skill.id);
  });
});

describe('Google skills through the reactor skill tools', () => {
  const user = { roles: ['USER'] };
  const state: any = { user, context: { user } };

  it('searchSkills finds them by namespace and by the words people use', async () => {
    const all = await searchSkills({ nameSpace: 'google' }, state);
    expect(all.success).toBe(true);
    expect(all.skills?.map((s) => s.id)).toEqual(GOOGLE_SKILLS.map((s) => s.id));
    expect(all.skills?.[0]).not.toHaveProperty('filePath');

    const first = async (query: string) => (await searchSkills({ query }, state)).skills?.map((s) => s.name);
    expect(await first('spreadsheet')).toEqual(['workingWithSheets']);
    expect(await first('google docs')).toContain('workingWithDocs');
    expect(await first('presentation')).toEqual(['buildingPresentations']);
    expect(await first('reconnect')).toEqual(['googleConnection']);
    expect(await first('drive')).toContain('findingDriveFiles');
  });

  it('readSkill returns the markdown for a skill id', async () => {
    const result = await readSkill({ id: 'google.workingWithSheets@1.0.0' }, state);
    expect(result.success).toBe(true);
    expect(result.content).toBe(content('workingWithSheets'));
  });

  it('keeps them from a user without the USER or ADMIN role', async () => {
    const guest = { roles: ['ANON'] };
    const guestState: any = { user: guest, context: { user: guest } };
    expect((await searchSkills({ nameSpace: 'google' }, guestState)).skills).toEqual([]);
    expect((await readSkill({ id: 'google.workingWithDocs@1.0.0' }, guestState)).success).toBe(false);
  });
});

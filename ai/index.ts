export { GOOGLE_MACROS, GOOGLE_TOOLS } from './macros';
export { GOOGLE_SKILLS } from './skills';
export { GoogleWorkspacePersona } from './persona/GoogleWorkspaceAssistant/GoogleWorkspacePersona';

import { GOOGLE_MACROS, GOOGLE_TOOLS } from './macros';
import { GOOGLE_SKILLS } from './skills';
import { GoogleWorkspacePersona } from './persona/GoogleWorkspaceAssistant/GoogleWorkspacePersona';

export default {
  macros: GOOGLE_MACROS,
  tools: GOOGLE_TOOLS,
  skills: GOOGLE_SKILLS,
  personas: [GoogleWorkspacePersona],
};


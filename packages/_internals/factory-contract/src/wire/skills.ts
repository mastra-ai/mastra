/** One Factory skill as `GET /web/factory/skills` returns it. */
export interface FactorySkillInfo {
  name: string;
  description: string;
  /** SKILL.md body with the frontmatter removed. */
  content: string;
  /**
   * Shipped with Factory, the app's `factory-skills/` folder, `MastraFactory({ skills })`, or `project` for a skill
   * this Factory created. Absent from older servers.
   */
  origin?: 'bundled' | 'folder' | 'code' | 'project';
  /** True for a skill Factory ships, including when the app overrides it. Absent from older servers. */
  builtIn?: boolean;
  /** Set when the SKILL.md fails runtime parsing/validation; the agent will not be able to load the skill. */
  error?: string;
  /** Frontmatter fields besides name and description, kept when the skill is saved from the editor. */
  frontmatter?: Record<string, unknown>;
  /** Set when the project has an edited copy; description and content then come from the edit. */
  edited?: { updatedBy: string; updatedAt: string };
  /** True when the original SKILL.md changed since the project's edit was made. */
  originalChanged?: boolean;
  /** Set for a skill this Factory created (`origin: 'project'`): who saved it last, and when. */
  created?: { updatedBy: string; updatedAt: string };
  /** A created skill's other files by skill-relative path (`references/…`, `scripts/…`, `assets/…`). */
  files?: Record<string, string>;
}

export interface FactorySkillsResponse {
  skills: FactorySkillInfo[];
  /** Whether the caller may edit this project's skills. Present when the catalog is read for a project. */
  canEdit?: boolean;
}

/** Body and reply of the project skill writes; \`skill: null\` means the write deleted it. */
export interface FactorySkillWriteResponse {
  skill: FactorySkillInfo | null;
}

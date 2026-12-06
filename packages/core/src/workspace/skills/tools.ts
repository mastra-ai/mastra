/**
 * Skill Tools — Factory
 *
 * Creates the built-in skill tools for agents. These tools let the model
 * discover and read skill instructions on demand.
 *
 * Design: stateless. The `skill` tool returns the full skill instructions
 * in its tool result — no activation state tracking needed. Instructions
 * persist naturally in conversation history. If context gets compacted,
 * the model just calls the tool again.
 */

import { z } from 'zod/v4';

import { createTool } from '../../tools';
import { getMimeType } from '../filesystem/fs-utils';
import { extractLines } from '../line-utils';
import type { MediaToolResult } from '../tools/media';
import {
  DEFAULT_MAX_MEDIA_BYTES,
  DEFAULT_MEDIA_TYPES,
  contentMediaType,
  isUtf8Text,
  mediaToModelOutput,
  oversizedImageNote,
} from '../tools/media';
import { startSkillSpan } from '../tools/tracing';
import type { Skill, SkillsContext, WorkspaceSkills } from './types';

// =============================================================================
// Factory
// =============================================================================

/**
 * Create all skill tools for a workspace with skills.
 * Returns an empty object if the workspace has no skills.
 *
 * Tools are added at the Agent level (like workspace tools), not inside
 * a processor, to avoid losing tool execute functions on serialization.
 */
export function createSkillTools(skills: WorkspaceSkills) {
  return {
    skill: createSkillTool(skills),
    skill_search: createSkillSearchTool(skills),
    skill_read: createSkillReadTool(skills),
  };
}

/**
 * Format a skill into the activation payload: instructions followed by
 * any references/scripts/assets listings. Shared between the `skill` tool
 * and explicit user activations so both paths produce identical output.
 */
export function formatSkillActivation(skill: Skill): string {
  const parts = [skill.instructions];

  if (skill.references?.length) {
    parts.push(`\n\n## References\n${skill.references.map(r => `- references/${r}`).join('\n')}`);
  }
  if (skill.scripts?.length) {
    parts.push(`\n\n## Scripts\n${skill.scripts.map(s => `- scripts/${s}`).join('\n')}`);
  }
  if (skill.assets?.length) {
    parts.push(`\n\n## Assets\n${skill.assets.map(a => `- assets/${a}`).join('\n')}`);
  }

  return parts.join('');
}

// =============================================================================
// Individual Tools
// =============================================================================

/** Above this many skills, a not-found skill lists suggestions instead of every skill. */
const MAX_LISTED_SKILLS = 20;
const MAX_SUGGESTED_SKILLS = 5;

async function getScopedSkills(skills: WorkspaceSkills, requestContext?: object): Promise<WorkspaceSkills> {
  return skills.getScoped
    ? skills.getScoped({ requestContext: requestContext as SkillsContext['requestContext'] })
    : skills;
}

/**
 * Resolve a skill identifier (name or path) to a Skill.
 * The `skills.get()` method handles both name-based lookup (with tie-breaking)
 * and path-based lookup (escape hatch for disambiguation).
 *
 * Calls `maybeRefresh()` first so edits on disk are picked up between tool
 * invocations without restarting the server. Refresh is gated by an internal
 * staleness check + cooldown, so the cost is a small directory `stat` rather
 * than a full re-walk. File-level reloads (SKILL.md content edits) only
 * trigger when the workspace is configured with `checkSkillFileMtime: true`.
 */
async function resolveSkill(
  skills: WorkspaceSkills,
  identifier: string,
): Promise<{ skill: Skill } | { notFound: string }> {
  await skills.maybeRefresh();

  const skill = await skills.get(identifier);
  if (skill) return { skill };

  const notFound = `Skill "${identifier}" not found.`;
  const allSkills = await skills.list();
  if (allSkills.length <= MAX_LISTED_SKILLS) {
    const skillEntries = allSkills.map(s => `${s.name} (${s.path})`);
    return { notFound: `${notFound} Available skills: ${skillEntries.join(', ')}` };
  }

  // Listing every skill would put the whole catalog into the conversation, so suggest
  // the closest matches instead and point the model at skill_search.
  // Search by the last path segment: earlier segments ("skills/") match every skill.
  const name = identifier.split('/').filter(Boolean).pop() ?? '';
  const query = name.replace(/[-_.]+/g, ' ').trim();
  // An empty query would "match" the first few skills, so don't suggest anything
  const matches = query
    ? await skills.search(query, { topK: MAX_SUGGESTED_SKILLS, includeReferences: false }).catch(() => [])
    : [];
  const suggestions = [...new Set(matches.map(m => `${m.skillName} (${m.skillPath})`))];
  const closest = suggestions.length > 0 ? ` Closest matches: ${suggestions.join(', ')}.` : '';
  return { notFound: `${notFound}${closest} Use the \`skill_search\` tool to find other skills.` };
}

function createSkillTool(skills: WorkspaceSkills) {
  const tool = createTool({
    id: 'skill',
    description:
      "Activate a skill to load its full instructions. You should activate skills proactively when they are relevant to the user's request without asking for permission first.",
    inputSchema: z.object({
      name: z
        .string()
        .describe('The name or path of the skill to activate. Use the path when multiple skills share the same name.'),
    }),
    execute: async ({ name }, context) => {
      const span = startSkillSpan(context, {
        operation: 'activate',
        input: { name },
        attributes: { skillName: name },
      });

      try {
        const scopedSkills = await getScopedSkills(skills, context?.requestContext);
        const result = await resolveSkill(scopedSkills, name);

        if ('notFound' in result) {
          span.end({ success: false });
          return result.notFound;
        }

        const { skill } = result;
        const output = formatSkillActivation(skill);

        span.end({ success: true });
        return output;
      } catch (err) {
        span.error(err);
        throw err;
      }
    },
  });

  return tool;
}

function createSkillSearchTool(skills: WorkspaceSkills) {
  const tool = createTool({
    id: 'skill_search',
    description:
      'Search skills by name, description, and content. Use it to find which skill to load with the `skill` tool, or to find specific details inside skills.',
    inputSchema: z.object({
      query: z.string().describe('The search query'),
      skillNames: z.array(z.string()).optional().describe('Optional list of skill names to search within'),
      topK: z.number().optional().describe('Maximum number of results to return (default: 5)'),
    }),
    execute: async ({ query, skillNames, topK }, context) => {
      const span = startSkillSpan(context, {
        operation: 'search',
        input: { query, skillNames, topK },
        attributes: {},
      });

      try {
        const scopedSkills = await getScopedSkills(skills, context?.requestContext);
        await scopedSkills.maybeRefresh();
        const results = await scopedSkills.search(query, { topK, skillNames });

        if (results.length === 0) {
          span.end({ success: true }, { resultCount: 0 });
          return 'No results found.';
        }

        span.end({ success: true }, { resultCount: results.length });
        return results
          .map(r => {
            const preview = r.content.substring(0, 200) + (r.content.length > 200 ? '...' : '');
            // Reference hits name their file so the model can pass it to skill_read
            const file = r.source !== 'SKILL.md' ? ` ${r.source}` : '';
            const location = r.lineRange ? ` (lines ${r.lineRange.start}-${r.lineRange.end})` : '';
            // The SKILL.md location tells same-named skills apart and, unlike a bare
            // directory path, can never be mistaken for a skill name by `skill` or `skill_read`.
            const skillPath = r.skillPath ? ` (${r.skillPath}/SKILL.md)` : '';
            return `[${r.skillName}]${skillPath}${file}${location} (score: ${r.score.toFixed(2)})\n${preview}`;
          })
          .join('\n\n');
      } catch (err) {
        span.error(err);
        throw err;
      }
    },
  });

  return tool;
}

function createSkillReadTool(skills: WorkspaceSkills) {
  const tool = createTool({
    id: 'skill_read',
    toModelOutput: mediaToModelOutput,
    description:
      'Read a file from a skill directory (references, scripts, or assets). The path is relative to the skill root. PNG, JPEG, WebP, and PDF files up to 10 MiB are returned as native media parts; other binary files return metadata only.',
    inputSchema: z.object({
      skillName: z
        .string()
        .describe('The name or path of the skill. Use the path when multiple skills share the same name.'),
      path: z
        .string()
        .describe('Path to the file relative to the skill root (e.g. "references/colors.md", "scripts/run.sh")'),
      startLine: z
        .number()
        .optional()
        .describe('Starting line number (1-indexed). If omitted, starts from the beginning.'),
      endLine: z
        .number()
        .optional()
        .describe('Ending line number (1-indexed, inclusive). If omitted, reads to the end.'),
    }),
    execute: async ({ skillName, path, startLine, endLine }, context) => {
      const span = startSkillSpan(context, {
        operation: 'read',
        input: { skillName, path, startLine, endLine },
        attributes: { skillName },
      });

      try {
        const scopedSkills = await getScopedSkills(skills, context?.requestContext);
        // Resolve skill by name or path (get() handles both with tie-breaking)
        const resolved = await resolveSkill(scopedSkills, skillName);
        if ('notFound' in resolved) {
          span.end({ success: false });
          return resolved.notFound;
        }
        // Accessors try the name before the path, so address the resolved skill by its
        // SKILL.md location; a bare directory path can equal an ambiguous skill name.
        const resolvedPath = `${resolved.skill.path}/SKILL.md`;

        // Every accessor resolves the same skill-root-relative path; getAsset is the only one
        // that returns the raw bytes instead of decoding them as UTF-8, so read through it and
        // classify the bytes here. Going through getReference first would lossily decode any
        // binary file before getAsset was reached.
        const bytes = await scopedSkills.getAsset(resolvedPath, path);

        if (bytes === null) {
          const refs = (await scopedSkills.listReferences(resolvedPath)).map(f => `references/${f}`);
          const scriptsList = (await scopedSkills.listScripts(resolvedPath)).map(f => `scripts/${f}`);
          const assets = (await scopedSkills.listAssets(resolvedPath)).map(f => `assets/${f}`);
          const allFiles = [...refs, ...scriptsList, ...assets];
          const fileList = allFiles.length > 0 ? `\nAvailable files: ${allFiles.join(', ')}` : '';
          span.end({ success: false });
          return `File "${path}" not found in skill "${skillName}".${fileList}`;
        }

        // Detect supported media before decoding: PDFs can be entirely valid UTF-8.
        // Use the same supported types, size cap, and content check as read_file.
        const declaredType = getMimeType(path);
        // Set when the extension says media but the bytes are text, e.g. an HTML error page saved as .pdf.
        let mislabeledNote: string | undefined;
        if (DEFAULT_MEDIA_TYPES.includes(declaredType)) {
          const fullPath = `${resolved.skill.path}/${path}`;
          // The bytes, not the name, decide the declared type: providers reject a part whose
          // content disagrees with it, and the stored result then fails every later call in the run.
          const mediaType = contentMediaType(bytes, declaredType);
          if (mediaType && DEFAULT_MEDIA_TYPES.includes(mediaType)) {
            span.end({ success: true }, { bytesTransferred: bytes.length });
            // The size cap applies to real media only; text under a media name stays readable below.
            if (bytes.length > DEFAULT_MAX_MEDIA_BYTES) {
              return `Binary file: ${fullPath} (${bytes.length} bytes)`;
            }
            const oversized = oversizedImageNote(bytes, mediaType);
            if (oversized) {
              return `Binary file: ${fullPath} (${bytes.length} bytes) — ${oversized}.`;
            }
            return {
              __workspaceMedia: true,
              text: `${fullPath} (${bytes.length} bytes, ${mediaType})`,
              mediaType,
              data: bytes.toString('base64'),
            } satisfies MediaToolResult;
          }
          mislabeledNote = `the extension says ${declaredType}, but the content is ${mediaType ?? 'not a valid file of that type'}`;
          if (!isUtf8Text(bytes)) {
            span.end({ success: true }, { bytesTransferred: bytes.length });
            return `Binary file: ${fullPath} (${bytes.length} bytes) — ${mislabeledNote}, so it was not sent as media.`;
          }
        }
        // Binary if it contains NUL bytes or is not valid UTF-8 (e.g. PNGs, PDFs — which are
        // often NUL-free). Report the exact byte size and never put mojibake in model context.
        const text = bytes.toString('utf-8');
        const isBinary = bytes.includes(0) || !bytes.equals(Buffer.from(text, 'utf-8'));
        if (isBinary) {
          const fullPath = `${resolved.skill.path}/${path}`;
          span.end({ success: true }, { bytesTransferred: bytes.length });
          return `Binary file: ${fullPath} (${bytes.length} bytes)`;
        }

        const result = extractLines(text, startLine, endLine);

        // An empty range is indistinguishable from a failed read, so the model keeps paginating
        if (result.lines.start === 0 && result.lines.end === 0) {
          const reason =
            (startLine ?? 1) > result.totalLines
              ? `Requested startLine ${startLine} is past the end of the file. The file has been fully read; stop paginating.`
              : `Requested range ${startLine}-${endLine} is empty because startLine is greater than endLine.`;
          span.end({ success: true }, { bytesTransferred: 0 });
          return `File "${path}" has ${result.totalLines} lines (valid range 1-${result.totalLines}). ${reason}`;
        }

        // Header ranged reads so the model sees EOF coming instead of overshooting to find it
        const ranged = startLine !== undefined || endLine !== undefined;
        let header = ranged ? `${path} (lines ${result.lines.start}-${result.lines.end} of ${result.totalLines})` : '';
        if (mislabeledNote) header = `${header || path} — ${mislabeledNote}; showing it as text`;
        const output = header ? `${header}\n${result.content}` : result.content;

        span.end({ success: true }, { bytesTransferred: Buffer.byteLength(result.content, 'utf-8') });
        return output;
      } catch (err) {
        span.error(err);
        throw err;
      }
    },
  });

  return tool;
}

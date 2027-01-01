/**
 * The skill this server gives to apps that load skills from a connector (MCP extension io.modelcontextprotocol/skills;
 * Claude since December 2026): how to use the memory well, loaded only when it is needed, so it costs no room before.
 *
 * One file, the same for everyone, made from integrations/memory-protocol.md (memory-skill.ts is written by
 * scripts/generate-integrations.cjs). The procedures a user approved stay with read_skill: that tool knows which of
 * them may be shown, which version is being tried and which fact in it was corrected.
 *
 * An app checks the text against the digest and the size given here, and the frontmatter against the file's own.
 */

import { createHash } from 'node:crypto';

import { MEMORY_SKILL } from './memory-skill.js';

export const SKILLS_EXTENSION = 'io.modelcontextprotocol/skills';

const { name, description, text } = MEMORY_SKILL;
const uri = `skill://${name}/SKILL.md`;

const entry = {
  uri,
  frontmatter: { name, description },
  resources: [
    {
      uri,
      digest: `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`,
      size: Buffer.byteLength(text, 'utf8'),
    },
  ],
};

/** Every skill served. */
export const listSkills = () => [entry];

/**
 * The entry of one skill, or null.
 * @param wanted params.uri
 */
export const getSkill = (wanted: unknown) => (wanted === uri ? entry : null);

/**
 * A skill's file, or null when the address is not one.
 * @param wanted params.uri
 */
export const readSkillFile = (wanted: unknown) =>
  wanted === uri ? { uri, mimeType: 'text/markdown', text } : null;

import { createHash, randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { isCodexAdapter } from '../config.js';
import type { PackageFile, Renderer } from './types.js';

/** Codex ACP reads skills from .agents/skills below an additional directory.
 * The ACP driver makes a disposable copy for each runtime. The content-addressed
 * package itself must never be a writable workspace shared across sessions. */
export const codexRenderer: Renderer = {
  id: 'codex',
  handles: (role) => role.agent.driver === 'acp' && isCodexAdapter(role.agent.command),
  refuses: () => undefined,
  packagedSkills: (role) => role.skills,

  files(_role, roleMd, skills) {
    const files: PackageFile[] = roleMd === undefined ? [] : [{ path: 'role.md', bytes: roleMd }];
    for (const skill of skills) {
      for (const file of skill.files) {
        files.push({ path: `.agents/skills/${skill.name}/${file.path}`, bytes: file.bytes });
      }
    }
    return files;
  },

  launch(role, dir, snapshot) {
    if (!snapshot) throw new Error('Codex requires a validated role snapshot');
    const { files, scope } = snapshot;
    // Codex persists its selected skill roots in the provider thread. A resume
    // must see the same path, even when the prior runtime has been collected.
    const key = createHash('sha256').update(dir).update('\\0').update(scope ?? randomUUID()).digest('hex');
    const text = files.find((file) => file.path === 'role.md')?.bytes.toString('utf8');
    return {
      args: [],
      env: {},
      session: {
        ...(text?.trim() ? { systemPrompt: text } : {}),
        skills: role.skills.map((skill) => skill.name),
        codexSkills: {
          root: dirname(dirname(dir)), key,
          files: files.filter((file) => file.path !== 'role.md'),
        },
      },
    };
  },
};

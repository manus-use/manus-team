import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadRoleDir } from '../src/roles.js';
import { getRun } from '../src/db/kanban-read.js';
import { codexAction } from '../src/driver/acp/codex-tools.js';
import { codexModeMatches } from '../src/driver/acp/posture.js';
import { nativeFor, renderNative, stageCodexSkills } from '../src/render/native.js';
import { codexRenderer } from '../src/render/codex.js';
import { mtFixture, type MtFixture } from './helpers/mt.js';
import { dispatchHarness, holds, until } from './helpers/dispatch.js';
import { skillMd } from './helpers/traex.js';

let fx: MtFixture;
let dir: string;
const agent = 'agent:\n  driver: acp\n  command: /opt/bin/codex-acp\n';
beforeEach(() => {
  fx = mtFixture();
  dir = join(fx.home, 'roles', 'implementer');
  mkdirSync(join(dir, 'skills', 'parser'), { recursive: true });
  writeFileSync(join(dir, 'skills', 'parser', 'SKILL.md'), skillMd('parser'));
  writeFileSync(join(dir, 'role.md'), 'Implement changes.\n');
});
afterEach(() => fx.cleanup());

function role(settings = agent) {
  writeFileSync(join(dir, 'config.yaml'), settings);
  return loadRoleDir('implementer', dir, { HOME: fx.root }, new Set(['web'])).role;
}

describe('Codex role policy', () => {
  it('defaults to supervised read-only and keeps the Kanban grant independent', async () => {
    const r = role(agent + 'kanban:\n  permission: dispatch\n');
    expect(r.agent).toMatchObject({ codexMode: 'read-only', unsupervised: false });
    expect(r.kanbanPermission).toBe('dispatch');
    const check = await fx.run(['role', 'check', 'implementer']);
    expect(check.code).toBe(0);
    expect(check.out).toContain('Codex ACP in read-only mode');
    expect(check.out).toContain('private copy');
    expect(check.out).toContain('chat Kanban permission dispatch');
  });

  it('accepts explicit full access only with both declarations', () => {
    const r = role(agent + '  codexMode: agent-full-access\n  unsupervised: true\n');
    expect(r.agent.unsupervised).toBe(true);
    expect(r.kanbanPermission).toBeUndefined();
  });

  it.each([
    '  codexMode: agent\n', '  codexMode: permission-profile:admin\n',
    '  codexMode: agent-full-access\n', '  unsupervised: true\n',
    '  codexMode: workspace-write\n  unsupervised: true\n', '  args: [exec]\n',
  ])('refuses incompatible Codex configuration %s', (extra) => {
    expect(() => role(agent + extra)).toThrow(/codex/i);
  });

  it('rejects the plain CLI, a wrong protocol, or a Codex setting for a different provider', () => {
    expect(() => role(agent.replace('codex-acp', 'codex'))).toThrow(/codex-acp/);
    expect(() => role(agent.replace('driver: acp', 'driver: structured-cli') + '  unsupervised: true\n')).toThrow(/driver: acp/);
    expect(() => role(agent.replace('codex-acp', 'traex') + '  codexMode: read-only\n')).toThrow(/codexMode/);
  });

  it.each(['INITIAL_AGENT_MODE', 'CODEX_CONFIG'])('refuses a conflicting %s without printing the value', async (key) => {
    role();
    writeFileSync(join(dir, '.env'), key + '=hidden-value\n', { mode: 0o600 });
    const check = await fx.run(['role', 'check']);
    expect(check.code).not.toBe(0);
    expect(check.out + check.err).toContain(key);
    expect(check.out + check.err).not.toContain('hidden-value');
  });

  it('propagates a gateway agent configuration to a role created from it', async () => {
    writeFileSync(fx.configPath, `workspace: ${fx.workspace}\n${agent}  codexMode: workspace-write\n`);
    expect((await fx.run(['role', 'create', 'reviewer'])).code).toBe(0);
    const copy = loadRoleDir('reviewer', join(fx.home, 'roles', 'reviewer'), fx.env, new Set());
    expect(copy.role.agent.codexMode).toBe('workspace-write');
  });

  it('labels scoped approval targets without revealing free text, turn references or parameters', () => {
    const label = (...argv: string[]) => codexAction('tool', { server: 'manus_team', tool: 'mt_agent', arguments: { argv } });
    expect(label('kanban', 'workflow', 'instances', '--board', 'vi')).toBe('mt kanban workflow instances --board vi');
    expect(label('kanban', 'workflow', 'start', 'demo', '--param', 'secret=foo', '--turn', 'private', '--board=vi'))
      .toBe('mt kanban workflow start demo --board vi');
    expect(label('kanban', 'task', 'comment', 'k_1', 'private')).toBe('mt kanban task comment k_1');
  });

  it('requires positive, consistent evidence from the agent', () => {
    const mode = { type: 'select', id: 'mode', currentValue: 'read-only' };
    const source = { modes: { currentModeId: 'read-only' }, configOptions: [mode] };
    expect(codexModeMatches(source, 'read-only')).toBe(true);
    expect(codexModeMatches({}, 'read-only')).toBe(false);
    expect(codexModeMatches({ ...source, modes: { currentModeId: 'agent' } }, 'read-only')).toBe(false);
    expect(codexModeMatches({ ...source, configOptions: [mode, { ...mode, currentValue: 'agent-full-access' }] }, 'read-only')).toBe(false);
  });
});

describe('native Codex rendering', () => {
  it('captures role bytes and imports mt-kanban without copying secrets or symlinks', () => {
    const user = join(fx.root, '.agents', 'skills', 'mt-kanban');
    mkdirSync(user, { recursive: true });
    writeFileSync(join(user, 'SKILL.md'), skillMd('mt-kanban'));
    writeFileSync(join(user, '.env'), 'secret');
    symlinkSync(join(user, '.env'), join(user, 'alias'));
    const r = role(agent + '  skills: [mt-kanban]\n');
    const root = join(fx.home, 'rendered');
    const snapshot = () => renderNative(root, r, codexRenderer, Buffer.from('As claimed.'), 'task:a');
    const a = snapshot();
    expect(a.session).toMatchObject({ systemPrompt: 'As claimed.', skills: ['parser', 'mt-kanban'] });
    expect(a.files.map((f) => f.path)).toEqual([
      'role.md', '.agents/skills/parser/SKILL.md', '.agents/skills/mt-kanban/SKILL.md',
    ]);
    expect(snapshot().session?.codexSkills?.key).toBe(a.session?.codexSkills?.key);
    const b = renderNative(root, r, codexRenderer, Buffer.from('As claimed.'), 'task:b');
    expect(b.hash).toBe(a.hash);
    expect(b.session?.codexSkills?.key).not.toBe(a.session?.codexSkills?.key);
    writeFileSync(join(user, 'SKILL.md'), skillMd('mt-kanban') + 'Revised.');
    expect(snapshot().hash).not.toBe(a.hash);
    expect(nativeFor(role(agent + '  native: false\n')).ok).toBe(false);
  });

  it('rejects an unsafe copy before writing any skill files', () => {
    expect(() => stageCodexSkills(fx.home, '0'.repeat(64), [
      { path: '.agents/skills/../../escape', bytes: Buffer.from('x') },
    ])).toThrow(/skill path/);
    expect(existsSync(join(fx.home, 'escape'))).toBe(false);
  });

  it('hands a board run its native instructions and worker identity without duplicating them in the prompt', async () => {
    const r = role(agent + '  codexMode: workspace-write\n');
    const h = dispatchHarness({
      roles: [r], renderRoot: join(fx.home, 'rendered'), dirs: { web: fx.workspace },
      supervisedRoles: true, home: fx.home,
    });
    try {
      const task = h.create({ title: 'Implement parser', workspace: 'web' });
      const driver = h.driver('implementer');
      const held = holds(driver);
      h.dispatcher.pass();
      await until(() => held.started, 'the Codex run');
      const start = driver.starts[0]!;
      const run = h.runOf(driver);
      expect(start.session).toMatchObject({ systemPrompt: readFileSync(r.roleMdPath!, 'utf8'), skills: ['parser'] });
      expect(start.env?.['MT_KANBAN_RUN']).toBe(run.runId);
      expect(start.env?.['MT_KANBAN_TOKEN']).toBeTruthy();
      expect(start.env?.['MT_KANBAN_CHAT_TOKEN']).toBeUndefined();
      expect(driver.runtimes[0]?.prompts[0]?.text).not.toMatch(/# Your role|# Skills|Implement changes/);
      expect(getRun(h.t.db, run.runId)?.agentConfig).toMatchObject({ native: true, codexMode: 'workspace-write' });
      held.end('completed', async () => {
        await h.service.complete(task.taskId, { kind: 'run', runId: run.runId }, { summary: 'done' });
      });
      await h.dispatcher.idle();
    } finally {
      h.close();
    }
  });
});

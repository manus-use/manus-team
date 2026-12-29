import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CardView } from '../src/channel/types.js';
import type { InboundCardAction } from '../src/core/router.js';
import { activeGrant, grantTier, revokeGrant } from '../src/db/grants.js';
import { commentsOf, eventsOf, gatesOf, getRun, getTask, subscriptionsOf } from '../src/db/kanban-read.js';
import { notePerson } from '../src/db/people.js';
import { KanbanChat } from '../src/kanban/chat.js';
import { renderTaskCard } from '../src/kanban/chat-render.js';
import type { GateExit } from '../src/kanban/gates.js';
import { PeopleDirectory } from '../src/kanban/people.js';
import { KanbanService } from '../src/kanban/service.js';
import type { RunRow } from '../src/kanban/types.js';
import { Authorizer, defaultAuthConfig } from '../src/policy/auth.js';
import { MASK, addSecrets, clearSecrets } from '../src/secrets.js';
import type { BindingKey, InboundMention, InboundMessage, Principal } from '../src/types.js';
import { ManualClock, testDb, type TestDb } from './helpers/db.js';
import { DEFAULT_ROLES, role, until } from './helpers/dispatch.js';
import { WORKSPACES } from './helpers/kanban.js';

/**
 * /kanban in chat (spec §9.1): tiers, the identity the board records, people
 * named by @-mention, their own reports and the buttons of their cards, and
 * every change done through the service, with the dispatcher told.
 */

const OWNER: Principal = { openId: 'ou_owner', unionId: 'on_owner', displayName: 'Owner' };
const GUEST: Principal = { openId: 'ou_guest', unionId: 'on_guest', displayName: 'Guest' };
const ALICE: Principal = { openId: 'ou_alice', unionId: 'on_alice', displayName: 'Alice Smith' };
const BOB: Principal = { openId: 'ou_bob', unionId: 'on_bob', displayName: 'Bob' };
const NAMELESS: Principal = { openId: 'ou_owner', unionId: null, displayName: 'Owner' };
const KEY: BindingKey = { channel: 'lark', appId: 'cli_app', conversationId: 'oc_team', threadId: 'omt_topic' };

/** As Lark sends a mention of each: its key, the name the text shows, and the ids. */
const AT_ALICE: InboundMention = { key: '@_user_1', name: 'Alice Smith', openId: 'ou_alice', unionId: 'on_alice' };
const AT_BOB: InboundMention = { key: '@_user_2', name: 'Bob', openId: 'ou_bob', unionId: 'on_bob' };
/** Someone the bot answers nobody for: no talk tier. */
const AT_CAROL: InboundMention = { key: '@_user_3', name: 'Carol', openId: 'ou_carol', unionId: 'on_carol' };

let t: TestDb;
let service: KanbanService;
let chat: KanbanChat;
let passes: number;
let cancelled: string[];
let redrawn: Array<{ messageId: string; view: CardView }>;
/** How the next gate exits, by command: a command missing exits 0. */
let exits: Map<string, Partial<GateExit>>;
/** Gates held until the test lets them go, by command. */
let holds: Map<string, Promise<void>>;
let seq = 0;

beforeEach(() => {
  clearSecrets();
  t = testDb();
  // The configuration's lists, and this bot's grants, read at each check as the gateway reads them.
  const authorizer = new Authorizer(
    { ...defaultAuthConfig(OWNER.openId), allowTalk: [OWNER.openId, GUEST.openId, ALICE.openId, BOB.openId] },
    { grants: { tierOf: (unionId) => activeGrant(t.db, 'cli_app', unionId)?.tier } },
  );
  const people = new PeopleDirectory({
    db: t.db,
    appId: 'cli_app',
    canTalk: ({ openId, unionId }) => authorizer.canTalk({ openId: openId ?? '', unionId, displayName: null }),
  });
  exits = new Map();
  holds = new Map();
  service = new KanbanService({
    db: t.db,
    roles: new Map(
      [...DEFAULT_ROLES, role('default'), role('watched', { agent: { ...DEFAULT_ROLES[0]!.agent, unsupervised: false } })].map(
        (r) => [r.name, r],
      ),
    ),
    workspaces: WORKSPACES,
    clock: new ManualClock(),
    people,
    supervisedRoles: true,
    checks: {
      workspaceDirs: new Map([...WORKSPACES].map((w) => [w, `/ws/${w}`])),
      env: {},
      runGate: async (command, opts) => {
        // A held gate ends when the test lets it go, or when the gateway stops, as a killed one does.
        const stopped = new Promise<'stopped'>((resolve) => opts.signal?.addEventListener('abort', () => resolve('stopped')));
        if ((await Promise.race([holds.get(command), stopped])) === 'stopped') {
          return { exitCode: null, signal: 'SIGTERM', timedOut: false, output: '' };
        }
        return { exitCode: 0, signal: null, timedOut: false, output: '', ...exits.get(command) };
      },
    },
  });
  passes = 0;
  cancelled = [];
  redrawn = [];
  chat = new KanbanChat({
    service,
    hasTier: (p, tier) => authorizer.hasTier(p, tier),
    people,
    appId: 'cli_app',
    redraw: async (messageId, view) => {
      redrawn.push({ messageId, view });
    },
    changed: () => (passes += 1),
    cancel: (runId) => cancelled.push(runId),
  });
});
afterEach(() => {
  clearSecrets();
  t.close();
});

function message(sender: Principal = OWNER, messageId = `om_${++seq}`, mentions: InboundMention[] = []): InboundMessage {
  return {
    messageId,
    appId: 'cli_app',
    chatId: 'oc_team',
    chatType: 'group',
    threadId: 'omt_topic',
    sender,
    senderIsBot: false,
    text: '',
    mentionedBot: true,
    mentionAll: false,
    mentions,
    attachments: [],
    createTime: 0,
  };
}

async function say(arg: string, sender: Principal = OWNER, mentions: InboundMention[] = []): Promise<string> {
  return (await chat.run(arg, message(sender, undefined, mentions), KEY)).text;
}

/** The id of the task a `Created` reply names. */
function created(reply: string): string {
  const m = /^Created `(k_[0-9a-z]+)`/.exec(reply);
  if (m?.[1] === undefined) throw new Error(`not created: ${reply}`);
  return m[1];
}

function taskCount(): number {
  return t.db.prepare<[], { n: number }>('SELECT count(*) AS n FROM kanban_tasks').get()?.n ?? 0;
}

describe('/kanban task new', () => {
  it("records the chat's kind from the message, a group's or a direct message's, on the task and its subscription (wake spec §2.1)", async () => {
    const inGroup = created(await say('task new In the group'));
    expect(getTask(t.db, inGroup)?.createdVia).toMatchObject({ kind: 'chat', chatType: 'group' });
    expect(subscriptionsOf(t.db, inGroup).map((s) => [s.chatType, s.wakeCursor])).toEqual([['group', 0]]);
    const direct = created((await chat.run('task new In a direct message', { ...message(OWNER), chatType: 'p2p' }, KEY)).text);
    expect(subscriptionsOf(t.db, direct).map((s) => s.chatType)).toEqual(['p2p']);
  });

  it("creates a task from its field lines, as the sender, from this chat, which follows it; and looks for work", async () => {
    const reply = await say('task new Draft the Q3 summary\nassignee: docs-writer\nworkspace: docs\noutcome: a page in the wiki\nUse last quarter as the model.');
    const taskId = created(reply);
    expect(reply).toBe(
      `Created \`${taskId}\`: **Draft the Q3 summary**, for role docs-writer, in docs. ` +
        'This chat hears when it is done, needs review, has changes requested, blocks, is retried after a failure, gives up or is stranded.',
    );
    expect(getTask(t.db, taskId)).toMatchObject({
      title: 'Draft the Q3 summary',
      body: 'Use last quarter as the model.',
      contract: { outcome: 'a page in the wiki' },
      assignee: { kind: 'role', name: 'docs-writer' },
      workspace: 'docs',
      createdBy: 'lark:on_owner',
      createdVia: { kind: 'chat', channel: 'lark', appId: 'cli_app', conversationId: 'oc_team', threadId: 'omt_topic' },
    });
    expect(subscriptionsOf(t.db, taskId).map((s) => [s.conversationId, s.threadId])).toEqual([['oc_team', 'omt_topic']]);
    expect(passes).toBe(1);
    // A long title is shown cut to 200 characters, on one line.
    const long = await say(`task new ${'x'.repeat(300)}`);
    expect(long).toContain(`: **${'x'.repeat(199)}…**, for nobody yet`);
    const nobody = created(long);
    expect(long).toContain(`(\`/kanban task assign ${nobody} <role or @person>\` gives it to someone)`);
  });

  it("records the root of the thread a task is created in, from the message, as its subscription's", async () => {
    const taskId = created((await chat.run('task new In the topic', { ...message(OWNER), rootId: 'om_root' }, KEY)).text);
    expect(getTask(t.db, taskId)?.createdVia).toMatchObject({ threadId: 'omt_topic', rootId: 'om_root' });
    expect(subscriptionsOf(t.db, taskId).map((s) => [s.threadId, s.rootMessageId])).toEqual([['omt_topic', 'om_root']]);
    // A direct message is unchanged (spec §19.1): no root, whatever the message carries.
    const direct = created((await chat.run('task new In a direct message', { ...message(OWNER), chatType: 'p2p', rootId: 'om_root' }, KEY)).text);
    expect(subscriptionsOf(t.db, direct)[0]?.rootMessageId).toBeNull();
  });

  it('makes one task of one message, however often it arrives', async () => {
    const first = created((await chat.run('task new Once', message(OWNER, 'om_same'), KEY)).text);
    expect((await chat.run('task new Once', message(OWNER, 'om_same'), KEY)).text).toBe(`Already created, as \`${first}\`.`);
    expect(taskCount()).toBe(1);
  });

  it('refuses an unknown role or workspace, and an oversized task, creating nothing', async () => {
    expect(await say('task new t\nassignee: nobody-here')).toBe('Not done: role "nobody-here" is not configured');
    expect(await say('task new t\nassignee: implementer\nworkspace: nowhere')).toBe(
      'Not done: workspace "nowhere" is not configured',
    );
    expect(await say(`task new ${'t'.repeat(513)}`)).toBe('A title is at most 512 bytes; put the rest in the body.');
    expect(await say('task new t\noutcome: ' + 'x'.repeat(8193))).toBe("The contract's outcome is at most 8192 bytes.");
    expect(taskCount()).toBe(0);
  });

  it("gives a task to a role whose agent is supervised: its approvals go to the chat that follows it", async () => {
    const taskId = created(await say('task new Rotate the logs\nassignee: watched'));
    expect(getTask(t.db, taskId)?.assignee).toEqual({ kind: 'role', name: 'watched' });
  });
});

describe('people, named by @-mention', () => {
  it('gives a task to the person a mention names, by their union_id, and says they get a card', async () => {
    const reply = await say('task new Check the links\nassignee: @Alice Smith\nreviewer: @Bob', OWNER, [AT_ALICE, AT_BOB]);
    const taskId = created(reply);
    expect(reply).toBe(
      `Created \`${taskId}\`: **Check the links**, for Alice Smith. ` +
        'They are sent it as a card, in a direct message, once it is ready. ' +
        'This chat hears when it is done, needs review, has changes requested, blocks, is retried after a failure, gives up or is stranded.',
    );
    expect(getTask(t.db, taskId)).toMatchObject({
      assignee: { kind: 'human', name: 'lark:on_alice' },
      reviewer: { kind: 'human', name: 'lark:on_bob' },
    });
    // Once seen, a person may be named by principal too.
    expect(created(await say('task new Again\nassignee: lark:on_alice'))).toMatch(/^k_/);
  });

  it('refuses a person without talk tier, one the message does not mention, and one never seen, creating nothing', async () => {
    expect(await say('task new t\nassignee: @Carol', OWNER, [AT_CAROL])).toBe(
      '@Carol cannot be given work: being assigned lets a person report on the task, which needs talk tier, ' +
        'and the gateway does not know them to have it.',
    );
    expect(await say('task new t\nreviewer: @Dan Lee', OWNER, [AT_ALICE])).toBe(
      '@Dan Lee is not someone this message mentions: type @ and pick them, so Lark says who they are.',
    );
    expect(await say('task new t\nassignee: lark:on_stranger')).toMatch(/^lark:on\\_stranger cannot be given work/);
    expect(await say('task new t\nassignee: @Alice Smith', OWNER, [{ ...AT_ALICE, unionId: null }])).toMatch(
      /^Lark did not say who @Alice Smith is/,
    );
    // A bot is not a person, and cannot be given work.
    expect(await say('task new t\nassignee: @Helper', OWNER, [{ key: '@_user_9', name: 'Helper', openId: 'ou_helper', unionId: null, isBot: true }])).toBe(
      '@Helper is a bot, and a bot is never given a tier here.',
    );
    expect(taskCount()).toBe(0);
  });

  it('gives work to a person a grant lets in, whose card they can press, and refuses it once the grant is revoked', async () => {
    grantTier(t.db, { appId: 'cli_app', unionId: 'on_carol', openId: 'ou_carol', tier: 'talk', by: 'lark:on_owner', via: 'chat', chat: 'oc_team' }, () => ({ write: 'insert' as const }), 1);
    const taskId = created(await say('task new Check the vendors\nassignee: @Carol', OWNER, [AT_CAROL]));
    expect(getTask(t.db, taskId)?.assignee).toEqual({ kind: 'human', name: 'lark:on_carol' });
    const claim = service.claim(taskId);
    if (!claim.ok) throw new Error(claim.message);
    const card = renderTaskCard({ task: getTask(t.db, taskId)!, run: claim.run, parents: [] }, 'cli_app');
    const value = card.buttons.find((b) => b.value['act'] === 'done')?.value ?? {};
    const carol: Principal = { openId: 'ou_carol', unionId: 'on_carol', displayName: 'Carol' };
    expect(await chat.card({ chatId: 'oc_dm', messageId: 'om_card', operator: carol, value, input: 'all answer' })).toBe(
      `Completing \`${taskId}\`: the card shows how it goes.`,
    );
    expect(await chat.idle(5_000)).toBe(true);
    expect(getRun(t.db, claim.run.runId)).toMatchObject({ outcome: 'completed', summary: 'all answer' });
    // Revoked, Carol is a person without talk tier again, and is given no more work.
    revokeGrant(t.db, { appId: 'cli_app', unionId: 'on_carol', by: 'lark:on_owner', via: 'chat', chat: 'oc_team' }, () => ({ write: 'end' as const }), 2);
    expect(await say('task new Again\nassignee: @Carol', OWNER, [AT_CAROL])).toMatch(/^@Carol cannot be given work/);
  });

  it('assigns a task to a person, and says when they have it already', async () => {
    const taskId = created(await say('task new Survey the vendors\nassignee: implementer'));
    expect(await say(`task assign ${taskId} @Alice Smith`, OWNER, [AT_ALICE])).toBe(
      `\`${taskId}\` is now for Alice Smith.`,
    );
    expect(await say(`task assign ${taskId} @Alice Smith`, OWNER, [AT_ALICE])).toBe(
      `\`${taskId}\` is already assigned to Alice Smith.`,
    );
  });
});

describe('people by name in replies (spec §9.3)', () => {
  it('names the assignee, reviewer, run, commenter and gate maker in task list, task show and gate list, never by principal', async () => {
    const { taskId } = await aliceTask('Name check');
    expect(await say(`task comment ${taskId} looks fine`)).toMatch(/^Comment/);
    expect(await say(`gate add ${taskId} true`)).toMatch(/^Gate 1 added/);
    const list = await say('task list');
    expect(list).toMatch(/Alice Smith  Name check$/m);
    const show = await say(`task show ${taskId}`);
    expect(show).toContain('assignee: Alice Smith · reviewer: Bob ·');
    expect(show).toContain('#1 work · Alice Smith · working');
    expect(show).toContain('Owner:\n> looks fine');
    const gates = await say(`gate list ${taskId}`);
    expect(gates).toContain('by Owner)');
    for (const text of [list, show, gates]) {
      expect(text).not.toContain('lark:');
      expect(text).not.toContain('<at');
    }
  });

  it('names human assignees in stats without counting the creator or reviewer as the assignee', async () => {
    await aliceTask('Name check');
    created(await say('task new Still waiting'));
    const stats = await say('stats');
    expect(stats).toMatch(/Assignee +Type +Ready +Running/);
    expect(stats).toMatch(/Alice Smith +human +0 +1/);
    expect(stats).toMatch(/\(unassigned\) +- +1 +0/);
    expect(stats).not.toMatch(/Owner|Bob|lark:|on_alice|Name check/);
  });

  it('shows the principal for a person with no name, and tells two people of one name apart by the start of their union_id', async () => {
    const taskId = created(await say('task new Unnamed\nassignee: @Alice Smith', OWNER, [AT_ALICE]));
    notePerson(t.db, { appId: 'cli_app', unionId: 'on_alice2', openId: 'ou_alice2', name: 'Alice Smith' }, 1);
    expect(await say('task list')).toMatch(/Alice Smith \(on_alice\)  Unnamed$/m);
    expect(await say(`task show ${taskId}`)).toContain('assignee: Alice Smith \\(on\\_alice\\) · reviewer: nobody');
    const quiet = created(await say('task new Quiet one\nassignee: lark:on_alice'));
    t.db.prepare("UPDATE people SET name = NULL WHERE union_id = 'on_alice'").run();
    expect(await say('task list')).toMatch(new RegExp(`^${quiet} +ready +lark:on_alice +Quiet one$`, 'm'));
  });
});

/** A task for Alice, reviewed by Bob, with Alice's run open: what the dispatcher would have claimed. */
/** Alice's task with no reviewer: her done completes it. */
function soloTask(): Promise<{ taskId: string; run: RunRow }> {
  return aliceTask('Check the links', false);
}

async function aliceTask(title = 'Check the links', reviewer = true): Promise<{ taskId: string; run: RunRow }> {
  const taskId = created(
    await say(`task new ${title}\nassignee: @Alice Smith${reviewer ? '\nreviewer: @Bob' : ''}`, OWNER, [AT_ALICE, AT_BOB]),
  );
  const claim = service.claim(taskId);
  if (!claim.ok) throw new Error(claim.message);
  return { taskId, run: claim.run };
}

describe("a person's own reports", () => {
  it('lets the assignee report done, at talk tier, and nobody else', async () => {
    const { taskId, run } = await soloTask();
    expect(await say(`task done ${taskId} all links answer`, GUEST)).toBe(
      `\`/kanban task done\` is for the person a task is assigned to; \`${taskId}\` is for Alice Smith.`,
    );
    // Not even an operator: done is the assignee's report.
    expect(await say(`task done ${taskId} all links answer`)).toMatch(/^`\/kanban task done` is for the person a task is assigned to/);
    const before = passes;
    expect(await say(`task done ${taskId} all links answer`, ALICE)).toBe(`Done: \`${taskId}\` is complete.`);
    expect(getRun(t.db, run.runId)).toMatchObject({ outcome: 'completed', summary: 'all links answer' });
    expect(getTask(t.db, taskId)?.phase).toBe('done');
    expect(passes).toBe(before + 1);
  });

  it("lets the assignee block their task as needing input, and ask for review of a reviewer they mention", async () => {
    const { taskId } = await aliceTask();
    expect(await say(`task block ${taskId} which wiki?`, ALICE)).toBe(
      `Blocked \`${taskId}\` (needs\\_input). An operator unblocks it with \`/kanban task unblock ${taskId} [comment]\`.`,
    );
    expect(getTask(t.db, taskId)).toMatchObject({ phase: 'blocked', blockKind: 'needs_input', blockReason: 'which wiki?' });
    expect(await say(`task unblock ${taskId}`)).toContain('is unblocked');
    expect(service.claim(taskId).ok).toBe(true);
    expect(await say(`task review ${taskId} checked them all\nreviewer: @Bob`, ALICE, [AT_BOB])).toBe(
      `\`${taskId}\` is waiting for review, by Bob.`,
    );
    expect(getTask(t.db, taskId)).toMatchObject({ phase: 'review', reviewer: { kind: 'human', name: 'lark:on_bob' } });
    // Once in review, the assignee's own reports are not the answer.
    expect(await say(`task done ${taskId} x`, ALICE)).toBe(`\`${taskId}\` is review: \`/kanban task done\` reports on work being done.`);
  });

  it('lets the named reviewer answer at talk tier, and an operator answer any review', async () => {
    const { taskId } = await aliceTask();
    expect(await say(`task approve ${taskId}`, BOB)).toBe(`\`${taskId}\` is not waiting for review: it is open.`);
    expect(await say(`task review ${taskId} checked them all`, ALICE)).toContain('is waiting for review, by Bob');
    expect(await say(`task approve ${taskId}`, GUEST)).toBe(
      `\`/kanban task approve\` answers a review, and is for \`${taskId}\`'s reviewer (Bob) or an operator.`,
    );
    expect(await say(`task changes ${taskId} cite the source of each link`, BOB)).toBe(
      `Changes requested on \`${taskId}\`: it goes back to its assignee, with your reason.`,
    );
    expect(getTask(t.db, taskId)?.phase).toBe('open');
    expect(service.claim(taskId).ok).toBe(true);
    expect(await say(`task review ${taskId} sources added`, ALICE)).toContain('is waiting for review');
    // An operator answers a review that is not theirs.
    expect(await say(`task approve ${taskId} fine by me`)).toBe(`Approved: \`${taskId}\` is complete.`);
    expect(getTask(t.db, taskId)?.phase).toBe('done');
  });

  it("lets an operator answer a role's review", async () => {
    const taskId = created(await say('task new Fix the footer\nassignee: implementer\nreviewer: reviewer'));
    const work = service.claim(taskId);
    if (!work.ok) throw new Error(work.message);
    expect((await service.requestReview(taskId, { kind: 'run', runId: work.run.runId }, { summary: 'moved it' })).ok).toBe(true);
    expect(service.closeRun(work.run.runId).ok).toBe(true);
    expect(await say(`task changes ${taskId} keep the old colour`)).toContain('Changes requested on');
    expect(getTask(t.db, taskId)?.phase).toBe('open');
  });

  it("sends the assignee's done for review when the task names a reviewer, and says so", async () => {
    const { taskId, run } = await aliceTask();
    expect(await say(`gate add ${taskId} test -f links.md`)).toContain('Gate 1 added');
    expect(await say(`task done ${taskId} all links answer`, ALICE)).toBe(
      `Sent \`${taskId}\` for review to Bob: the task names a reviewer, so done asks for review.`,
    );
    expect(getRun(t.db, run.runId)).toMatchObject({ outcome: 'review_requested', summary: 'all links answer' });
    expect(getTask(t.db, taskId)?.phase).toBe('review');
    // The gates ran once, as for a review.
    expect(eventsOf(t.db, taskId).filter((e) => e.kind === 'gates_ran').map((e) => (e.payload as { for: string }).for)).toEqual(['review']);
    expect(eventsOf(t.db, taskId).map((e) => e.kind)).toContain('review_requested');
  });

  it("lets an operator answer a role's review while its run is open, ending that run", async () => {
    const taskId = created(await say('task new Fix the footer\nassignee: implementer\nreviewer: reviewer'));
    const work = service.claim(taskId);
    if (!work.ok) throw new Error(work.message);
    expect((await service.complete(taskId, { kind: 'run', runId: work.run.runId }, { summary: 'moved it' })).ok).toBe(true);
    expect(service.closeRun(work.run.runId).ok).toBe(true);
    const review = service.claim(taskId);
    if (!review.ok) throw new Error(review.message);
    // Not someone who is neither the reviewer nor an operator.
    expect(await say(`task approve ${taskId}`, GUEST)).toBe(
      `\`/kanban task approve\` answers a review, and is for \`${taskId}\`'s reviewer (role reviewer) or an operator.`,
    );
    expect(getRun(t.db, review.run.runId)?.outcome).toBeNull();
    // Its gates run in the workspace the reviewer's own run holds: that run is not another task's agent.
    expect(await say(`gate add ${taskId} test -f footer.css`)).toContain('Gate 1 added');
    expect(await say(`task approve ${taskId} fine by me`)).toBe(`Approved: \`${taskId}\` is complete; the review run of role reviewer was ended.`);
    expect(getTask(t.db, taskId)?.phase).toBe('done');
    expect(getRun(t.db, review.run.runId)?.outcome).toBe('superseded');
    expect(cancelled).toEqual([review.run.runId]);
    expect(eventsOf(t.db, taskId).filter((e) => e.kind === 'gates_ran')).toHaveLength(1);
    // The reviewer's own report, later, is refused.
    expect(await service.complete(taskId, { kind: 'run', runId: review.run.runId }, { summary: 'approved' })).toMatchObject({
      ok: false,
      code: 'run_superseded',
    });
  });

  it("lets an operator ask for changes while a role's review run is open, and the rework goes to the assignee", async () => {
    const taskId = created(await say('task new Fix the footer\nassignee: implementer\nreviewer: reviewer'));
    const work = service.claim(taskId);
    if (!work.ok) throw new Error(work.message);
    expect((await service.requestReview(taskId, { kind: 'run', runId: work.run.runId }, { summary: 'moved it' })).ok).toBe(true);
    expect(service.closeRun(work.run.runId).ok).toBe(true);
    const review = service.claim(taskId);
    if (!review.ok) throw new Error(review.message);
    expect(await say(`task changes ${taskId} keep the old colour`)).toBe(
      `Changes requested on \`${taskId}\`: it goes back to its assignee, with your reason; the review run of role reviewer was ended.`,
    );
    expect(cancelled).toEqual([review.run.runId]);
    expect(service.closeRun(review.run.runId).ok).toBe(true);
    const rework = service.claim(taskId);
    expect(rework).toMatchObject({ ok: true, run: { kind: 'work', assignee: { kind: 'role', name: 'implementer' } } });
  });

  it("shows a gate's refusal, its output masked and escaped, and applies nothing", async () => {
    const { taskId, run } = await aliceTask();
    expect(await say(`gate add ${taskId} test -f links.md`)).toContain('Gate 1 added');
    addSecrets(['sk-gate-12345678']);
    exits.set('test -f links.md', { exitCode: 1, output: 'no links.md <at id=all></at> sk-gate-12345678' });
    const reply = await say(`task done ${taskId} all links answer`, ALICE);
    expect(reply).toBe(
      'Not done: the gate test -f links.md exited 1, so the report was not applied. Fix it, then report again.\n' +
        `Its output:\n> no links.md \\<at id=all\\>\\</at\\> ${MASK}`,
    );
    expect(getRun(t.db, run.runId)?.outcome).toBeNull();
  });

  it('refuses a typed done on a run the task no longer has, once its gates are done: reassigned while they ran', async () => {
    const { taskId, run } = await aliceTask();
    expect(await say(`gate add ${taskId} test -f links.md`)).toContain('Gate 1 added');
    let release!: () => void;
    holds.set('test -f links.md', new Promise<void>((resolve) => (release = resolve)));
    const reply = say(`task done ${taskId} all links answer`, ALICE);
    await new Promise((resolve) => setImmediate(resolve));
    // While the gates run, the task is given to someone else.
    expect(await say(`task assign ${taskId} implementer`)).toContain('is now for role implementer');
    release();
    expect(await reply).toBe(`Not done: run ${run.runId.replace(/_/g, '\\_')} of task ${taskId.replace(/_/g, '\\_')} is over: the task has moved on since this report was made`);
    expect(getTask(t.db, taskId)).toMatchObject({ phase: 'open', assignee: { kind: 'role', name: 'implementer' } });
  });

  it('refuses a typed done made while no run was open, once the task is reassigned while its gates run', async () => {
    // Not claimed: the person reports with no run open.
    const taskId = created(await say('task new Check the links\nassignee: @Alice Smith\nworkspace: docs', OWNER, [AT_ALICE]));
    expect(await say(`gate add ${taskId} test -f links.md`)).toContain('Gate 1 added');
    let release!: () => void;
    holds.set('test -f links.md', new Promise<void>((resolve) => (release = resolve)));
    const reply = say(`task done ${taskId} all links answer`, ALICE);
    await new Promise((resolve) => setImmediate(resolve));
    expect(await say(`task assign ${taskId} implementer`)).toContain('is now for role implementer');
    release();
    expect(await reply).toMatch(/^Not done: .*the task has moved on since this report was made/);
    expect(getTask(t.db, taskId)).toMatchObject({ phase: 'open', assignee: { kind: 'role', name: 'implementer' } });
  });

  it("refuses a typed approve of a review not yet claimed, once its reviewer is changed while the gates run", async () => {
    const { taskId } = await aliceTask();
    expect(await say(`task review ${taskId} checked them all`, ALICE)).toContain('is waiting for review, by Bob');
    expect(await say(`gate add ${taskId} test -f links.md`)).toContain('Gate 1 added');
    let release!: () => void;
    holds.set('test -f links.md', new Promise<void>((resolve) => (release = resolve)));
    const reply = say(`task approve ${taskId} fine`, BOB);
    await new Promise((resolve) => setImmediate(resolve));
    expect(service.assignReviewer(taskId, 'reviewer', 'lark:on_owner').ok).toBe(true);
    release();
    expect(await reply).toMatch(/^Not done: .*the task has moved on since this report was made/);
    expect(getTask(t.db, taskId)).toMatchObject({ phase: 'review', reviewer: { kind: 'role', name: 'reviewer' } });
  });

  it("lets the named assignee's comment steer, as an operator's does", async () => {
    const { taskId } = await aliceTask();
    expect(await say(`task comment ${taskId} the wiki moved`, ALICE)).toContain('An agent working on it gets it');
    expect(await say(`task comment ${taskId} the reviewer agrees`, BOB)).toContain('An agent working on it gets it');
    expect(await say(`task comment ${taskId} me too`, GUEST)).toContain('for people');
    expect(commentsOf(t.db, taskId, { steering: true }).map((c) => c.author)).toEqual(['lark:on_alice', 'lark:on_bob']);
  });
});

describe("a person's card", () => {
  /** Press a button of the run's card as `presser`, with what the box held; the value as given, or as the card has it. */
  function press(
    run: RunRow,
    act: string,
    presser: Principal,
    input?: string,
    value: Record<string, unknown> = {},
  ): Promise<string> {
    const card = renderTaskCard({ task: getTask(t.db, run.taskId)!, run, parents: [] }, 'cli_app');
    const base = card.buttons.find((b) => b.value['act'] === 'done')?.value ?? {};
    const action: InboundCardAction = {
      chatId: 'oc_dm',
      messageId: 'om_card',
      operator: presser,
      value: { ...base, act, ...value },
      ...(input === undefined ? {} : { input }),
    };
    return chat.card(action);
  }

  it('names its presser on the redrawn card by chat name, telling two of one name apart', async () => {
    const { taskId, run } = await soloTask();
    notePerson(t.db, { appId: 'cli_app', unionId: 'on_other', openId: 'ou_other', name: 'Alice Smith' }, 1);
    expect(await press(run, 'done', ALICE, 'all links answer')).toBe(`Completing \`${taskId}\`: the card shows how it goes.`);
    expect(await chat.idle(5_000)).toBe(true);
    expect(redrawn.at(-1)?.view.markdown).toBe(`**Check the links** \`${taskId}\`\nDone by Alice Smith \\(on\\_alic…\\).`);
  });

  it("answers at once, reports through the card's run in the background, and redraws the card as worked on, then with what happened", async () => {
    const { taskId, run } = await soloTask();
    expect(await say(`gate add ${taskId} test -f links.md`)).toContain('Gate 1 added');
    let release!: () => void;
    holds.set('test -f links.md', new Promise<void>((resolve) => (release = resolve)));
    // Answered before the gate ends: Lark waits about three seconds for a callback's answer.
    expect(await press(run, 'done', ALICE, 'all links answer')).toBe(`Completing \`${taskId}\`: the card shows how it goes.`);
    await new Promise((resolve) => setImmediate(resolve));
    expect(getRun(t.db, run.runId)?.outcome).toBeNull();
    expect(redrawn.map((r) => r.view.markdown)).toEqual([`**Check the links** \`${taskId}\`\nWorking on it…`]);
    release();
    expect(await chat.idle(5_000)).toBe(true);
    expect(getRun(t.db, run.runId)).toMatchObject({ outcome: 'completed', summary: 'all links answer' });
    expect(redrawn.at(-1)).toEqual({
      messageId: 'om_card',
      view: { markdown: `**Check the links** \`${taskId}\`\nDone by Alice Smith.`, buttons: [] },
    });
  });

  it('sends a Done pressed on a task that names a reviewer for review, and the card says so', async () => {
    const { taskId, run } = await aliceTask();
    expect(await press(run, 'done', ALICE, 'all links answer')).toBe(`Completing \`${taskId}\`: the card shows how it goes.`);
    expect(await chat.idle(5_000)).toBe(true);
    expect(getRun(t.db, run.runId)).toMatchObject({ outcome: 'review_requested', summary: 'all links answer' });
    expect(getTask(t.db, taskId)?.phase).toBe('review');
    expect(redrawn.at(-1)?.view.markdown).toBe(
      `**Check the links** \`${taskId}\`\nSent for review to Bob by Alice Smith.`,
    );
  });

  it("names a presser it has no name for through Lark's person element, not their id", async () => {
    const { taskId, run } = await soloTask();
    // No name from Lark now, and none kept from before.
    t.db.prepare("UPDATE people SET name = NULL WHERE union_id = 'on_alice'").run();
    await press(run, 'done', { ...ALICE, displayName: null }, 'all links answer');
    expect(await chat.idle(5_000)).toBe(true);
    expect(redrawn.at(-1)).toEqual({
      messageId: 'om_card',
      view: { markdown: `**Check the links** \`${taskId}\`\nDone.`, buttons: [], byOpenId: 'ou_alice' },
    });
  });

  it('redraws a card it refused for what a press carried live, saying why, with buttons a new press can be made with', async () => {
    const { taskId, run } = await aliceTask();
    expect(await press(run, 'block', ALICE, '  ')).toBe('Type why it is blocked in the box, then press Block.');
    const first = redrawn.at(-1)?.view;
    expect(first?.markdown).toContain('**Not done.** Type why it is blocked in the box, then press Block.');
    // A redraw mentions nobody: the person was told when the card was sent (spec §19.2).
    expect(first?.markdown).not.toContain('<at id=');
    // The value differs from the button pressed, first: the SDK drops a press it has seen, by the value's start.
    expect(first?.buttons.map((b) => Object.keys(b.value)[0])).toEqual(['try', 'try']);
    expect(first?.buttons.map((b) => b.value['try'])).toEqual(['1', '1']);
    // And in the buttons' names, which the SDK keys a press on whole: the card carries the attempt.
    expect(first?.attempt).toBe(1);
    // A gate's refusal, in the background, the same way; the attempt goes on from the button pressed.
    expect(await say(`gate add ${taskId} test -f links.md`)).toContain('Gate 1 added');
    exits.set('test -f links.md', { exitCode: 1, output: 'no links.md' });
    await press(run, 'done', ALICE, 'all links answer', { try: '1' });
    await chat.idle(5_000);
    const second = redrawn.at(-1)?.view;
    // Said once: the card's own "Not done." heads the board's refusal.
    expect(second?.markdown).toContain('**Not done.** The gate test -f links.md exited 1');
    expect(second?.markdown).not.toContain('Not done:');
    expect(second?.markdown).toContain('> no links.md');
    expect(second?.buttons.map((b) => [b.label, b.value['try']])).toEqual([
      ['Done', '2'],
      ['Block', '2'],
    ]);
    expect(second?.attempt).toBe(2);
    // An attempt that cannot be read starts over.
    await press(run, 'block', ALICE, '', { try: 'x' });
    expect(redrawn.at(-1)?.view.attempt).toBe(1);
    expect(getRun(t.db, run.runId)?.outcome).toBeNull();
  });

  it('takes no second press of a card while one is worked on, so neither redraws over the other', async () => {
    const { taskId, run } = await soloTask();
    expect(await say(`gate add ${taskId} test -f links.md`)).toContain('Gate 1 added');
    let release!: () => void;
    holds.set('test -f links.md', new Promise<void>((resolve) => (release = resolve)));
    await press(run, 'done', ALICE, 'all links answer');
    expect(await press(run, 'block', ALICE, '')).toBe('That card is being worked on: it shows the outcome when it is done.');
    await new Promise((resolve) => setImmediate(resolve));
    expect(redrawn.map((r) => r.view.markdown)).toEqual([`**Check the links** \`${taskId}\`\nWorking on it…`]);
    release();
    await chat.idle(5_000);
    expect(redrawn.at(-1)?.view.markdown).toContain('Done by Alice Smith.');
  });

  it('redraws a card as out of date, not live, when its run ended while the refused report ran', async () => {
    const { taskId, run } = await aliceTask();
    expect(await say(`gate add ${taskId} test -f links.md`)).toContain('Gate 1 added');
    let release!: () => void;
    holds.set('test -f links.md', new Promise<void>((resolve) => (release = resolve)));
    exits.set('test -f links.md', { exitCode: 1, output: 'no links.md' });
    await press(run, 'done', ALICE, 'all links answer');
    await new Promise((resolve) => setImmediate(resolve));
    expect(await say(`task stop ${taskId}`)).toContain('Stopped');
    release();
    await chat.idle(5_000);
    expect(redrawn.at(-1)?.view).toEqual({
      markdown: `**Check the links** \`${taskId}\`\nThis card is out of date: the task has moved on since it was sent.`,
      buttons: [],
    });
  });

  it("kills a press's gates when the gateway stops, applying nothing, and says so on the card", async () => {
    const { taskId, run } = await aliceTask();
    expect(await say(`gate add ${taskId} test -f links.md`)).toContain('Gate 1 added');
    holds.set('test -f links.md', new Promise<void>(() => undefined));
    await press(run, 'done', ALICE, 'all links answer');
    await new Promise((resolve) => setImmediate(resolve));
    chat.stop();
    expect(await chat.idle(5_000)).toBe(true);
    expect(getRun(t.db, run.runId)?.outcome).toBeNull();
    expect(redrawn.at(-1)?.view.markdown).toContain('**Not done.** The gateway is stopping');
    // A typed report's gates too.
    const typed = say(`task done ${taskId} again`, ALICE);
    expect(await typed).toContain('the gateway is stopping');
  });

  /** A chat whose redraw is `redraw`, waited for `ms`, its notes in `notes`. */
  function chatWith(redraw: (messageId: string, view: CardView) => Promise<void>, ms: number, notes: string[]): KanbanChat {
    return new KanbanChat({
      service,
      hasTier: (p, tier) => new Authorizer({ ...defaultAuthConfig(OWNER.openId), allowTalk: [OWNER.openId, ALICE.openId] }).hasTier(p, tier),
      people: new PeopleDirectory({ db: t.db, appId: 'cli_app', canTalk: () => true }),
      appId: 'cli_app',
      redraw,
      redrawTimeoutMs: ms,
      note: (line) => notes.push(line),
    });
  }

  function doneAction(run: RunRow, input: string): InboundCardAction {
    const card = renderTaskCard({ task: getTask(t.db, run.taskId)!, run, parents: [] }, 'cli_app');
    const value = card.buttons.find((b) => b.value['act'] === 'done')?.value ?? {};
    return { chatId: 'oc_dm', messageId: 'om_card', operator: ALICE, value, input };
  }

  it('bounds a redraw that never answers: the press ends, the card is not held, and an ended run is still told out of date', async () => {
    const notes: string[] = [];
    let first = true;
    // The first redraw never answers, as an update with no timeout of its own may not.
    const hung = chatWith(
      async (messageId, view) => {
        if (first) {
          first = false;
          return new Promise<void>(() => undefined);
        }
        redrawn.push({ messageId, view });
      },
      50,
      notes,
    );
    const { taskId, run } = await aliceTask();
    expect(await say(`gate add ${taskId} test -f links.md`)).toContain('Gate 1 added');
    let release!: () => void;
    holds.set('test -f links.md', new Promise<void>((resolve) => (release = resolve)));
    const action = doneAction(run, 'all links answer');
    await hung.card(action);
    await new Promise((resolve) => setImmediate(resolve));
    // While the press's gates run, the run ends another way; a press of the card is told it is out of date.
    expect(await say(`task stop ${taskId}`)).toContain('Stopped');
    expect(await hung.card(action)).toBe(`That card is out of date: \`${taskId}\` has moved on. \`/kanban task show ${taskId}\` says where it is.`);
    release();
    expect(await hung.idle(5_000)).toBe(true);
    expect(notes).toContain('kanban: redrawing card om_card took longer than 50 ms; going on without it');
    expect(redrawn.at(-1)?.view.markdown).toContain('This card is out of date');
  });

  it('applies a press at once while its "Working on it" redraw hangs, and redraws the outcome only after it', async () => {
    const notes: string[] = [];
    const order: string[] = [];
    let first = true;
    const hung = chatWith(
      async (_messageId, view) => {
        if (first) {
          first = false;
          order.push('working');
          return new Promise<void>(() => undefined);
        }
        order.push(view.markdown);
      },
      1_000,
      notes,
    );
    const { run } = await soloTask();
    await hung.card(doneAction(run, 'all links answer'));
    // Applied long before the hung redraw is given up on.
    await until(() => getRun(t.db, run.runId)?.outcome === 'completed', 'the press to be applied');
    expect(getRun(t.db, run.runId)).toMatchObject({ outcome: 'completed', summary: 'all links answer' });
    expect(order).toEqual(['working']);
    expect(await hung.idle(5_000)).toBe(true);
    expect(order).toHaveLength(2);
    expect(order[1]).toContain('Done by Alice Smith.');
  });

  it('applies a press whose redraw throws at once, and notes the failure', async () => {
    const notes: string[] = [];
    const throws = chatWith(
      (() => {
        throw new Error('no card update');
      }) as (messageId: string, view: CardView) => Promise<void>,
      1_000,
      notes,
    );
    const { run } = await soloTask();
    await throws.card(doneAction(run, 'all links answer'));
    expect(await throws.idle(5_000)).toBe(true);
    expect(getRun(t.db, run.runId)).toMatchObject({ outcome: 'completed', summary: 'all links answer' });
    expect(notes).toContain('kanban: redrawing card om_card failed: no card update');
  });

  it("refuses a press on a card for a run that is not a person's, changing nothing", async () => {
    const taskId = created(await say('task new Fix the footer\nassignee: implementer\nreviewer: reviewer'));
    const work = service.claim(taskId);
    if (!work.ok) throw new Error(work.message);
    expect(await press(work.run, 'done', OWNER, 'x')).toBe("That button is not for a person's card.");
    expect((await service.requestReview(taskId, { kind: 'run', runId: work.run.runId }, { summary: 'moved it' })).ok).toBe(true);
    expect(service.closeRun(work.run.runId).ok).toBe(true);
    const review = service.claim(taskId);
    if (!review.ok) throw new Error(review.message);
    // Even an operator, who may answer any review: a role's review run has no card.
    expect(await press(review.run, 'approve', OWNER, 'fine')).toBe("That button is not for a person's card.");
    await chat.idle(5_000);
    expect(redrawn).toEqual([]);
    expect(getRun(t.db, review.run.runId)?.outcome).toBeNull();
  });

  it('refuses a press by someone else, and an altered payload, changing nothing, the card left as it was', async () => {
    const { run } = await aliceTask();
    expect(await press(run, 'done', BOB, 'x')).toBe('This card is for Alice Smith.');
    expect(await press(run, 'done', ALICE, 'x', { run: 'r_other' })).toBe('That button does not match the card it is on.');
    expect(await press(run, 'done', { openId: 'ou_stranger', unionId: 'on_stranger', displayName: 'S' }, 'x')).toBe(
      'You do not have talk tier here.',
    );
    await chat.idle(5_000);
    expect(redrawn).toEqual([]);
    expect(getRun(t.db, run.runId)?.outcome).toBeNull();
  });

  it('does nothing for a card whose run is over, and redraws it as out of date', async () => {
    const { taskId, run } = await soloTask();
    expect(await say(`task done ${taskId} typed it instead`, ALICE)).toContain('is complete');
    expect(await press(run, 'done', ALICE, 'again')).toBe(
      `That card is out of date: \`${taskId}\` has moved on. \`/kanban task show ${taskId}\` says where it is.`,
    );
    expect(redrawn.map((r) => r.view.markdown)).toEqual([
      `**Check the links** \`${taskId}\`\nThis card is out of date: the task has moved on since it was sent.`,
    ]);
    expect(getRun(t.db, run.runId)?.summary).toBe('typed it instead');
  });

  it("unblocks from a notice's button at operator tier, once", async () => {
    const { taskId } = await aliceTask();
    expect(await say(`task block ${taskId} which wiki?`, ALICE)).toContain('Blocked');
    const blocked = eventsOf(t.db, taskId).findLast((e) => e.kind === 'blocked');
    if (blocked === undefined) throw new Error('not blocked');
    const { unblockButton } = await import('../src/kanban/chat-render.js');
    const value = unblockButton('cli_app', blocked).value;
    const action = (presser: Principal): InboundCardAction => ({ chatId: 'oc_team', messageId: 'om_notice', operator: presser, value });
    expect(await chat.card(action(ALICE))).toBe('Unblock changes the board, and needs operator permission.');
    expect(await chat.card(action(OWNER))).toBe(`\`${taskId}\` is unblocked, back to open.`);
    expect(await chat.card(action(OWNER))).toBe(
      `\`${taskId}\` is not blocked as that notice said any more: \`/kanban task show ${taskId}\` says where it is.`,
    );
  });
});

describe('tiers and identity', () => {
  it('lets a talk-tier sender read and comment, and refuses every change of the board', async () => {
    const taskId = created(await say('task new A task\nassignee: implementer'));
    expect(await say('task list', GUEST)).toContain(taskId);
    expect(await say(`task show ${taskId}`, GUEST)).toContain('**A task**');
    expect(await say(`gate list ${taskId}`, GUEST)).toBe(`Task \`${taskId}\` has no gates.`);
    expect(await say(`task comment ${taskId} the 2024 figures, please`, GUEST)).toBe(
      `Comment added to \`${taskId}\`, for people: \`/kanban task show\` shows it. Only an operator's comment, or its assignee's or reviewer's, is given to the task's agent.`,
    );
    expect(await say(`task comment ${taskId} use the 2023 figures`)).toContain('An agent working on it gets it');
    expect(commentsOf(t.db, taskId).map((c) => [c.author, c.body])).toEqual([
      ['lark:on_guest', 'the 2024 figures, please'],
      ['lark:on_owner', 'use the 2023 figures'],
    ]);
    // Shown to people, and only the operator's steers the agent.
    expect(commentsOf(t.db, taskId, { steering: true }).map((c) => c.author)).toEqual(['lark:on_owner']);
    expect(await say(`task show ${taskId}`, GUEST)).toContain('> the 2024 figures, please');
    const before = eventsOf(t.db, taskId).length;
    for (const arg of [
      'task new Another',
      `task assign ${taskId} reviewer`,
      `task link ${taskId} ${taskId}`,
      `task workspace ${taskId} web`,
      `task unblock ${taskId}`,
      `task stop ${taskId}`,
      `task archive ${taskId}`,
      `gate add ${taskId} true`,
      `gate remove ${taskId} 1`,
    ]) {
      expect(await say(arg, GUEST)).toMatch(/^`\/kanban [a-z ]+` changes the board, and needs operator permission\.$/);
    }
    expect(eventsOf(t.db, taskId)).toHaveLength(before);
    expect(taskCount()).toBe(1);
  });

  it('lets a sender Lark gave no union_id read the board, and nothing else', async () => {
    expect(await say('task list', NAMELESS)).toBe('No open tasks. `/kanban task list all` shows done and archived ones too.');
    expect(await say('task new A task', NAMELESS)).toMatch(/^Lark did not say who you are/);
    expect(taskCount()).toBe(0);
  });
});

describe('changing a task', () => {
  it('reassigns, stops and archives, cancelling the turn of the run each decided', async () => {
    const taskId = created(await say('task new Survey the vendors\nassignee: implementer'));
    const first = service.claim(taskId);
    if (!first.ok) throw new Error(first.message);
    expect(await say(`task assign ${taskId} reviewer`)).toBe(
      `\`${taskId}\` is now for role reviewer; its run \`${first.run.runId}\` was superseded.`,
    );
    expect(cancelled).toEqual([first.run.runId]);
    expect(service.closeRun(first.run.runId).ok).toBe(true);

    const second = service.claim(taskId);
    if (!second.ok) throw new Error(second.message);
    expect(await say(`task stop ${taskId}`)).toBe(
      `Stopped \`${taskId}\`: its run was cancelled, and the task is blocked (needs\\_input). \`/kanban task unblock ${taskId}\` runs it again.`,
    );
    expect(cancelled).toEqual([first.run.runId, second.run.runId]);
    expect(getTask(t.db, taskId)).toMatchObject({ phase: 'blocked', blockKind: 'needs_input', blockReason: 'stopped by lark:on_owner' });
    expect(service.closeRun(second.run.runId).ok).toBe(true);

    expect(await say(`task unblock ${taskId} try the 2024 list`)).toBe(`\`${taskId}\` is unblocked, back to open.`);
    expect(commentsOf(t.db, taskId).at(-1)).toMatchObject({ author: 'lark:on_owner', body: 'try the 2024 list' });
    const third = service.claim(taskId);
    if (!third.ok) throw new Error(third.message);
    expect(await say(`task archive ${taskId}`)).toBe(`Archived \`${taskId}\`.`);
    expect(getRun(t.db, third.run.runId)?.outcome).toBe('superseded');
    expect(cancelled).toEqual([first.run.runId, second.run.runId, third.run.runId]);
  });

  it('links two tasks, and sets a workspace while it is not yet fixed', async () => {
    const parent = created(await say('task new Collect the numbers\nassignee: implementer'));
    const child = created(await say('task new Write them up\nassignee: implementer'));
    expect(await say(`task link ${parent} ${child}`)).toBe(`\`${child}\` now waits for \`${parent}\`.`);
    expect(await say(`task link ${parent} ${child}`)).toBe(`\`${child}\` already waits for \`${parent}\`.`);
    expect(await say(`task workspace ${child} docs`)).toBe(`\`${child}\` works in docs.`);
    expect(await say(`task workspace ${child} web`)).toBe(
      `Not done: task ${child.replace(/_/g, '\\_')} works in docs; a fixed workspace does not change`,
    );
    expect(await say(`task assign ${child} @Carol Jones`)).toBe(
      '@Carol Jones is not someone this message mentions: type @ and pick them, so Lark says who they are.',
    );
    expect(await say(`task assign ${child} implementer`)).toBe(`\`${child}\` is already assigned to role implementer.`);
    expect(eventsOf(t.db, child).some((e) => e.kind === 'assignee_set')).toBe(false);
  });

  it('defines, lists and removes gates as the sender, refusing one that holds a known secret, and shows them masked', async () => {
    const taskId = created(await say('task new Publish the page\nassignee: implementer'));
    expect(await say(`gate add ${taskId} --timeout 60 curl -fsS https://wiki.example/page`)).toBe(
      `Gate 1 added to \`${taskId}\` (60 s): curl -fsS https://wiki.example/page`,
    );
    addSecrets(['sk-chat-12345678']);
    expect(await say(`gate add ${taskId} curl -H "k: sk-chat-12345678" https://ci`)).toMatch(
      /^Not done: the gate's command holds a known secret/,
    );
    // A command over several lines is stored as written, and echoed on one line.
    expect(await say(`gate add ${taskId} test -f page.md &&\n  grep -q Summary page.md`)).toBe(
      `Gate 2 added to \`${taskId}\` (300 s): test -f page.md && grep -q Summary page.md`,
    );
    expect(await say(`gate remove ${taskId} 2`)).toBe(`Gate 2 removed from \`${taskId}\`: test -f page.md && grep -q Summary page.md`);
    expect(gatesOf(t.db, taskId).map((g) => [g.command, g.createdBy])).toEqual([
      ['curl -fsS https://wiki.example/page', 'lark:on_owner'],
    ]);
    // Defined before the value was known: listed masked.
    expect(service.addGate(taskId, { command: 'echo sk-late-12345678' }, 'operator:alice').ok).toBe(true);
    addSecrets(['sk-late-12345678']);
    expect(await say(`gate list ${taskId}`)).toContain(`2. echo ${MASK} (300 s, by operator:alice)`);
    expect(await say(`gate remove ${taskId} 1`)).toBe(`Gate 1 removed from \`${taskId}\`: curl -fsS https://wiki.example/page`);
    expect(eventsOf(t.db, taskId).at(-1)).toMatchObject({ kind: 'gate_removed', actor: 'lark:on_owner' });
  });
});

describe('a wrong command line', () => {
  it('is answered with its usage, and an unknown task as the board says', async () => {
    expect(await say('task done k_missing finished', ALICE)).toBe('Not done: no task k\\_missing');
    expect(await say('task show')).toBe('Usage: `/kanban task show <task>`');
    expect(await say('task show k_missing')).toBe('Not done: no task k\\_missing');
    expect(await say('')).toContain('**The task board.**');
  });

  it('answers a task command in its old form, without task, as an unknown command, from anyone, and changes nothing', async () => {
    const taskId = created(await say('task new Survey the vendors\nassignee: implementer'));
    const before = eventsOf(t.db, taskId).length;
    for (const [arg, sender] of [
      ['new Another\nassignee: implementer', OWNER],
      [`assign ${taskId} reviewer`, OWNER],
      [`stop ${taskId}`, OWNER],
      [`archive ${taskId}`, OWNER],
      [`comment ${taskId} hello`, GUEST],
      [`show ${taskId}`, GUEST],
      ['list', GUEST],
      [`done ${taskId} finished`, ALICE],
    ] as const) {
      const verb = arg.split(/\s/)[0];
      expect(await say(arg, sender)).toBe(`Unknown \`/kanban\` command \`${verb}\`. \`/kanban help\` lists them.`);
    }
    expect(eventsOf(t.db, taskId)).toHaveLength(before);
    expect(taskCount()).toBe(1);
    expect(await say('task')).toMatch(/^`\/kanban task` takes new, list, show, /);
  });
});

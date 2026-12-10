# A TRAE CLI renderer for roles

## 1. Goal

A role whose agent is TRAE CLI (`traex`, on the `acp` driver) gets its `role.md` and skills in
the task prompt today, because only bytesec has a renderer (`src/render/`). This adds a second
renderer, so that such a role's board runs and cron fires get them natively, as a rendered
bytesec role's do: `role.md` as the session's system prompt, and the session's skills narrowed
to exactly the role's.

Chat sessions are unchanged: the gateway gives a chat session no `role.md` and no skills, the
role `default` included, and a traex chat session sees whatever traex loads by itself.

## 2. What TRAE CLI takes

Measured against TRAE CLI 0.221.0 over ACP (`traex acp serve`), each with a code word the model
had to repeat:

- **A system prompt.** `session/new` takes `systemPrompt: {mode: "append", content: [{type:
  "text", text}]}`; the model follows it, and the project's own `AGENTS.md` is still loaded beside
  it. A string, an object without `mode`, or `content` that is not a list of content blocks is
  refused with `-32602`. A session resumed (`session/resume`) or loaded (`session/load`) in a new
  process keeps it without its being sent again.
- **A skill selection.** `_meta: {trae: {options: {skills: [names]}}}` on `session/new`,
  `session/resume` or `session/load` gives the session exactly the named skills of those traex
  found. It does not survive a resume or load on its own: one with no selection has every skill
  again. An empty list gives no skills at all. A name traex did not find is dropped silently.
- **Where skills are found.** `$TRAE_HOME/skills` (by default `~/.trae/skills`),
  `~/.agents/skills`, installed plugins, and the project: the working directory's
  `.trae/skills/` and the git root's. `~/.claude/skills` and `~/.config/bytesec/skills` are not
  read. A project skill shadows a user skill of the same name. A skill in a `.trae/skills/` folder
  that git ignores is still loaded. Nothing else loads a skill for the model: not a
  `[[skills.config]]` path entry, not ACP `additionalDirectories` (which lists the skill as a
  command but does not load it), and not a `TRAE_HOME` of the gateway's own, which holds no login.
- **Skill names.** Capitals and underscores load. A name longer than 64 characters does not: the
  skill is skipped, and traex says so in the agent's own message, so the warning would reach the
  chat.
- **No step limit.** TRAE CLI has no setting that bounds the steps of a turn.
- **Agent definitions** (`.trae/agents/<name>.md`, `[agents.<name>]`) describe subagents the
  main agent may spawn; nothing makes a session run as one. Not used here.
- **Project instructions** are one file, the first of `AGENTS.override.md`, `AGENTS.md` and
  `AGENT.md`. Not used here: `role.md` written there would hide the repository's own and reach
  every session in the workspace.

## 3. The renderer

`traexRenderer`, in `src/render/traex.ts`, after `bytesecRenderer` in `RENDERERS`
(`src/render/native.ts`).

- **Which roles.** A role on the `acp` driver whose command's basename is `traex`, `traecli` or
  `trae-cli` (the names TRAE CLI installs). `nativeFor` decides the rest, as now: a role with
  `agent.native: false`, or with no `role.md` and no skills, is not rendered. `native` defaults to
  `true`, so an existing traex role with either is rendered after an upgrade with no setting; the
  docs and the release note say so, and that `native: false` keeps it as it was.
- **Own and imported skills.** `Role.skills` lists the role's own skills (`roles/<role>/skills/`)
  first, then those it imports by name (`agent.skills`). A skill is its own when its directory's
  parent is `join(role.dir, 'skills')`, the test `mt role check` already uses; a shared
  `isOwnSkill(role, skill)` helper replaces that test in both places.
- **What it refuses** (`refuses`, so the role is not rendered and goes in the prompt, with the
  reason in the startup note and in `mt role check`):
  - an imported skill that traex would not find: one not under the role's traex skill roots,
    `$TRAE_HOME/skills` (the role's own `TRAE_HOME`, from its `.env` or `passEnv`, else
    `~/.trae/skills`) and `~/.agents/skills`. `agent.skills` finds a name in more folders than
    these (`userSkillDirs`, which bytesec's lookup needs); a name found only in another is
    refused here, naming the folder it was found in;
  - an own skill whose copy name (section 4) would be longer than 64 characters.
- **`maxSteps`.** The renderer has no `maxSteps`, so a traex role that sets `agent.maxSteps` is
  refused at startup by the existing rule (`team.ts`), with its existing message.
- **The package.** Written as every package is, to `$MT_HOME/rendered/<role>/<hash>/`, by
  `renderNative`, with its hashing, bounds, regular-file rule, check of an existing package and
  sweep unchanged. Its files: `role.md`, if the role has one, and `skills/<name>/…` for each own
  skill. Imported skills are not in it, since traex reads them where `agent.skills` found them; so
  unlike a bytesec package's, its hash does not change when an imported skill is edited, and a
  rework's same-package check (`recordRendering`) does not see such an edit. That is acceptable:
  the imported skill traex reads is always the current one.
- **The launch.** `Launch` gains an optional `session`:

  ```ts
  session?: { systemPrompt?: string; skills: readonly string[] };
  ```

  The traex renderer's `launch(role, dir)` returns no `args`, no `env`, and a `session` whose
  `systemPrompt` is `role.md`'s text (absent for a role with none) and whose `skills` are, in
  `Role.skills` order, each own skill's copy name, `copyName(role, skill, basename(dir))`, and
  each imported skill's name.

## 4. A role's own skills, in the workspace

TRAE CLI loads a skill from the project, so a role's own skills are copied into the run's
working directory.

- **Names.** `copyName(role, skill, hash)` is `mt-<role>-<skill>-<hash8>`, `<hash8>` the first 8
  characters of the package's hash: a folder the gateway owns matches
  `^mt-<role>-<skill>-[0-9a-f]{8}$` for a role and skill of this gateway, and holds a marker file,
  `.mt-owner`, whose one line is this gateway's home (`MT_HOME`, realpath). The hash is in the name
  so that two open runs of one role, claimed either side of an edit to its skills, keep their own
  copies.
- **The copy.** The package's `skills/<skill>/`, its files byte for byte, except `SKILL.md`,
  whose front matter's top-level `name:` line (the first line starting `name:` between the
  leading `---` fences) is replaced by `name: <copy name>`, or added after the opening fence if
  there is none; plus `.mt-owner`.
- **When.** By `placeSkills(cwd, rendered, role)` in `src/render/native.ts`, synchronously, as
  part of the dispatcher's `#render` and the scheduler's `#render`, after the package is rendered
  and before the session is created. Everything in it is synchronous, its git call included
  (`execFileSync`), so that the dispatcher stays synchronous from `#render` to the run's entry in
  `#open`, as it is now. A role with no own skills places nothing.
- **The working directory.** The dispatcher gains a dependency, `cwdOf(workspaceId)`: a named
  workspace's real path from `team.workspaces`, else a task's own directory's `rootPath` from
  `worktreeOf`, else undefined; it is the path `NamedWorkspaces.acquire` gives the session. It is
  asked in `#render`, which `#drive` calls after `#prepare` has made a task's own directory. The
  scheduler already has `workspaceDirs`.
- **How.** `.trae` and `.trae/skills` are made (0700) if missing, and must be real directories: a
  link or a file in their place fails the placing. Each copy is staged in a dot-directory in
  `.trae/skills/` and renamed into place. A copy already there with the same files is used; one
  whose files differ is replaced, as `renderNative` replaces a package. A folder that does not
  match the owned pattern, or whose `.mt-owner` names another home, is never written, replaced or
  removed.
- **Kept out of commits.** Placing first finds whether `cwd` is in a git repository, by looking
  for a `.git` (a directory or a file) in `cwd` and each parent. In one, the repository's local
  exclude file is found with `git -C <cwd> rev-parse --git-path info/exclude`, the output
  resolved against `cwd` (it is relative in a subdirectory, and in a linked worktree it is the
  main repository's shared file); its `info/` directory is made if missing; and the line
  `**/.trae/skills/mt-*-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]/` is
  appended if the file does not already hold it. The pattern matches copies in any subdirectory.
  `.gitignore` is never touched, and the exclude file is never committed. In a repository, if the
  line cannot be confirmed (git missing, `git` failing, as for a repository git refuses as of
  dubious ownership, or the file not writable), the placing fails (section 6): a copy git would
  offer to commit is not left. Outside a repository nothing is added.
- **In use.** `PackagesInUse` counts copies too, in a second key space, by the copy's real path:
  `holdCopies(paths)` and `releaseCopies(paths)`, beside `hold` and `release`. The paths placed
  are recorded on the run's handle (`RunHandle`) or the fire's `Entry` inside `#render`, as the
  scheduler records `entry.packageDir`, and held there, before anything else can run.
- **Removed.** Copies are released, and removed if no longer held, where packages are released
  now: the dispatcher's `#run` `finally`, which every path out of a run reaches, a failure before
  the session included; and the scheduler's `leave()`. A copy is removed only if it is owned
  (above) and git tracks none of its files (`git -C <cwd> ls-files -- <copy>` empty). At startup,
  after the sweep of old packages, and in cron-only mode too as `sweepRendersAtBoot` does, every
  owned copy that no open run or fire holds is removed, under each configured workspace's
  `.trae/skills/` and that of each task's own directory still recorded (`worktreeOf`, not
  removed). Empty `.trae/skills/` and `.trae/` directories are left: git tracks no empty
  directory. A task's own directory is removed with its task, copies and all.
- **Who sees them.** A board run or fire sees only the skills in its session's list. A chat
  session in the same working directory is not narrowed, so while copies exist it can see them,
  under their `mt-` names.
- **Shadowing.** A project skill shadows a user skill of the same name (section 2), so a
  repository whose `.trae/skills/` (in `cwd` or the git root) holds a skill named like one of the
  role's imported skills gives the run the repository's. Placing notes it, naming the skill and
  the folder; it is not a failure.

## 5. The session fields

`StartOptions` (`src/driver/types.ts`) gains `session?`, with the shape of `Launch.session`.

- **How it reaches the driver.** The registry gains an optional `sessionFor(sessionId, key)`
  dependency, asked on every actor build after `argsFor`, and passes its answer to the
  `SessionActor` as a new `session` dependency, which the actor gives to every `driver.start`
  (`session-actor.ts`, beside `env` and `args`). `src/index.ts` wires it beside `argsFor`:
  `dispatcher?.sessionFor(sessionId) ?? scheduler?.sessionFor(sessionId)`, each answering for its
  open runs and fires from the launch it rendered, as `argsFor` is answered now.
- **What the ACP driver sends.** `_meta: {trae: {options: {skills}}}` on `session/new`,
  `session/resume` and `session/load`, and on the fresh session a refused resume falls back to,
  since the selection does not survive a resume or load (section 2). `systemPrompt: {mode:
  "append", content: [{type: "text", text: systemPrompt}]}` on `session/new` only, when given: a
  resumed or loaded session keeps it, so it is never sent twice. The driver's refusal of
  per-session `args` is unchanged: a rendered traex run has none.
- **The prompt.** A rendered run's prompt omits `role.md` and its skills, as a rendered bytesec
  run's does: `briefFor` with `native` for a board run, and no role sections for a fire whose
  render succeeded. `recordRendering` records `native: true` and the package's hash, as for
  bytesec.

## 6. Failures

Each failure gives today's behaviour for that run or fire, the whole role in the task prompt,
with a note naming the role and the reason. None fails the run:

- the package cannot be rendered (as today);
- the copies cannot be placed: no working directory, a read-only one, a link or a file in the
  way, no space, or, in a git repository, the exclude line not confirmed. The copies placed
  for that run before the failure are removed and released. `#render` returns undefined, so
  `recordRendering` records `native: false` and the brief carries the role; the scheduler also
  releases `entry.packageDir` on this fallback. A run is never half native;
- an agent that refuses the new fields fails its start as any refused start does, with the
  agent's error in the log, and is not retried without them. (TRAE CLI accepts them on all three
  methods, section 2.)

## 7. `mt role check`

A traex role shows as rendered for traex, with each skill and where it comes from: `own, copied
into the run's working directory as mt-<role>-<skill>-<hash>` or `imported, from <folder>`, the
folder traex reads it from. A refusal (section 3) shows its reason, and the role as going in the
prompt. A traex role with `agent.maxSteps` is refused, as now.

## 8. Testing

- **The renderer:** the commands it takes and one it does not; `isOwnSkill`; the refusals, an
  imported skill found only in `~/.claude/skills` and a copy name over 64 characters; the role's
  own `TRAE_HOME`; the `maxSteps` refusal; the package's files (role.md and own skills, no
  imported ones); the launch's `session`, in `Role.skills` order.
- **Placing:** the copy's files, `name:` rewritten or added, `.mt-owner`; one already there
  reused, one changed replaced; no staging folder left after a failure part way; `.trae` or
  `.trae/skills` as a link or a file refused; a folder not matching the pattern, one owned by
  another home, and a tracked `mt-kanban` left alone by placing, by removal and by the startup
  sweep; the exclude line added once, at the root, in a subdirectory of a repository and in a
  linked worktree, matching copies there (`git status` shows none), and none outside git; git
  missing and a refused repository failing the placing; a copy in use kept at a close and at the
  startup sweep, one not in use removed; the shadowing note.
- **The driver,** against the fake agent: `skills` on `session/new`, `session/resume`,
  `session/load` and the fresh session after a refused resume; `systemPrompt` on `session/new`
  only; nothing when `session` is absent.
- **The dispatcher and the scheduler:** a traex run and a traex fire start with the session
  fields and a prompt without the role; a placing failure falls back to the prompt with a note,
  `native: false` recorded, and nothing left placed; a run that fails between placing and its
  session's creation leaves no copy; a fire's copies removed when it leaves.
- **Before merging, a real check** with TRAE CLI: a board run of a traex role with one own skill
  and one imported skill, in a git repository, whose agent reports exactly those two skills and
  follows its `role.md`, and whose copy `git status` does not show; the same session resumed in a
  new process, still narrowed to them and with its `role.md`; a role with only `role.md`, whose
  run has no skills.

## 9. Docs

- `docs/configuration.md`, the Roles section: traex rendering; that it is on by default for a
  traex role with a `role.md` or skills, and `native: false` turns it off; which folders an
  imported skill must be in for traex; the workspace copies, the exclude line and what they mean
  for a repository; shadowing; that `agent.maxSteps` does not apply. The `agent.native` row and
  the text that say "a bytesec agent package" are reworded for both renderers.
- The README: the renderers list.
- `docs/kanban-guide.md`: that a traex run's own skills appear as `.trae/skills/mt-…` in its
  working directory while it runs.

## 10. Not in scope

Chat sessions; a traex step limit; agent definitions; plugins; a role's own skills installed in
the user's folders.

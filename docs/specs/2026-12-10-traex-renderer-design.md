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
  read. Of a name in both user folders, `$TRAE_HOME/skills`'s wins over `~/.agents/skills`'s. A
  project skill shadows a user skill of the same name. A plugin's skills are named
  `<plugin>:<skill>`, so none has an imported skill's plain name. A skill folder that is a link is
  followed, and skill installers commonly lay out `~/.trae/skills/<name>` as a link into
  `~/.agents/skills/<name>` (`../../.agents/skills/<name>`). A skill in a `.trae/skills/` folder
  that git ignores is still loaded. Nothing else loads a skill for the model: not a
  `[[skills.config]]` path entry, not ACP `additionalDirectories` (which lists the skill as a
  command but does not load it), and not a `TRAE_HOME` of the gateway's own, which holds no login.
- **Skill names.** Capitals and underscores load. A name longer than 64 characters does not: the
  skill is skipped, and traex says so in the agent's own message, so the warning would reach the
  chat.
- **Its names.** `traecli`, `trae-cli`, `trae-agent`, `ta` and `coco` are links to `traex`, as
  installed on both machines measured.
- **No step limit.** TRAE CLI has no setting that bounds the steps of a turn.
- **Agent definitions** (`.trae/agents/<name>.md`, `[agents.<name>]`) describe subagents the
  main agent may spawn; nothing makes a session run as one. Not used here.
- **Project instructions** are one file, the first of `AGENTS.override.md`, `AGENTS.md` and
  `AGENT.md`. Not used here: `role.md` written there would hide the repository's own and reach
  every session in the workspace.

## 3. The renderer

`traexRenderer`, in `src/render/traex.ts`, after `bytesecRenderer` in `RENDERERS`
(`src/render/native.ts`).

- **Which roles.** A role on the `acp` driver whose command's basename is `traex`, `traecli`,
  `trae-cli` or `trae-agent`. (`ta` and `coco` are links to it too, but too general to claim.)
  `nativeFor` decides the rest, as now: a role with `agent.native: false`, or with no `role.md` and no skills, is not rendered. `native` defaults to
  `true`, so an existing traex role with either is rendered after an upgrade with no setting; the
  docs and the release note say so, and that `native: false` keeps it as it was.
- **Own and imported skills.** `Role.skills` lists the role's own skills (`roles/<role>/skills/`)
  first, then those it imports by name (`agent.skills`). A skill is its own when its directory's
  parent is `join(role.dir, 'skills')`, the test `mt role check` already uses; a shared
  `isOwnSkill(role, skill)` helper replaces that test in both places.
- **What it refuses** (`refuses`, so the role is not rendered and goes in the prompt). `loadTeam`
  notes, once at startup, each role a renderer handles but refuses, with the reason, as a new
  line beside its other role notes; `mt role check` shows it too. A run of such a role gets no
  note of its own, as a bytesec role's today. It refuses:
  - a role whose `agent.env` (its `.env` and `passEnv` merged, or the `agent:` block's) sets
    `TRAE_HOME` or `HOME`: traex would read its skills, and its login, from elsewhere than the
    renderer looks;
  - an imported skill traex would not read. Each name is looked up in traex's own folders,
    `~/.trae/skills` then `~/.agents/skills` (section 2's order), when the role is loaded:
    `loadRoleDir` does it beside `importSkills`, with the same
    `env` and `HOME`, and records the result on the role, `Role.traexSkillDirs`, the folder each
    imported name was found in or none. The folder found must pass `readSkillDir`'s checks too,
    its `SKILL.md` front matter `name` equal to the folder's, since traex names a skill by its
    front matter; and a name whose entry in an earlier traex folder is not a real directory is
    refused, naming it, since traex would read it first. One shape of link there is accepted: a
    link `~/.trae/skills/<name>` whose realpath is the skill's own folder, of the same name,
    directly in realpath(`~/.agents/skills`), the installers' layout. traex follows it, so that
    folder, `~/.agents/skills/<name>`, is the one recorded as found, and it must pass the same
    checks as any folder found (a real directory, a regular `SKILL.md`, `readSkillDir`'s name
    check). Any other link is refused: one to a folder of another name, one leading outside
    `~/.agents/skills` or deeper into it, one whose target fails a check, and a broken one. A
    lookup error is a refusal, never a throw. `refuses` reads only that record, so it stays a function
    of the role, reads no file at a run, and agrees with the startup note and `mt role check`. `agent.skills` finds a name in more folders
    (`userSkillDirs`, bytesec's order), so a name found only in another passes startup and is
    refused here, naming the folder it was found in. "Found" is `importSkills`' test: a real
    directory holding a regular `SKILL.md`, links not followed (traex follows them, so this is the
    stricter of the two, and a skill found only through a link is refused at startup, as today),
    but for the one shape of link above. The folder this lookup finds, for that link the
    `~/.agents/skills` folder it leads to, is the one `mt role check` names;
  - an own skill whose name is not made of `A-Z`, `a-z`, `0-9`, `_` and `-`, or whose `SKILL.md`
    front matter has a `name:` that is not one plain line (a folded or quoted multi-line value);
  - an own skill whose copy name (section 4) would be longer than 64 characters.
- **`maxSteps`.** The renderer has no `maxSteps`, so a traex role that sets `agent.maxSteps` is
  refused at startup by the existing rule (`team.ts`), with its existing message.
- **The package.** Written as every package is, to `$MT_HOME/rendered/<role>/<hash>/`, by
  `renderNative`, with its hashing, bounds, regular-file rule, check of an existing package and
  sweep unchanged. Its files: `role.md`, if the role has one, and `skills/<name>/…` for each own
  skill. Imported skills are not read into it: a renderer gains `packagedSkills(role)`, the
  skills `renderNative` reads (every skill for bytesec, as now; the own skills for traex), so an
  imported skill's size or files cannot fail a traex render. traex reads them from the user's
  folders; so unlike a bytesec package's, its hash does not change when an imported skill is edited, and a
  rework's same-package check (`recordRendering`) does not see such an edit. That is acceptable:
  the imported skill traex reads is always the current one.
- **The launch.** `Launch` gains an optional `session`:

  ```ts
  session?: { systemPrompt?: string; skills: readonly string[] };
  ```

  The traex renderer's `launch(role, dir)` returns no `args`, no `env`, and a `session` whose
  `systemPrompt` is the package's `role.md`, the bytes the claim read and hashed, as UTF-8 text
  (absent for a role with no `role.md`, or an empty one), and whose `skills` are, in
  `Role.skills` order, each own skill's copy name, `copyName(role, skill, basename(dir))`, and
  each imported skill's name.
- **Placing.** The renderer declares `workspaceSkills: true`; only a renderer that does has its
  own skills placed (section 4). bytesec's does not.

## 4. A role's own skills, in the workspace

TRAE CLI loads a skill from the project, so a role's own skills are copied into the run's
working directory.

- **Names.** `copyName(role, skill, hash)` is `mt-<role>-<skill>-<hash8>`, `<hash8>` the first 8
  characters of the package's hash. A folder in `.trae/skills/` is the gateway's, and may be
  replaced or removed, only if its name matches `^mt-.+-[0-9a-f]{8}$` (a copy) or
  `^\.mt-stage-[0-9a-f]{8}-.+$` (a staging folder), it holds a marker file, `.mt-owner`, whose one
  line is this gateway's home (`MT_HOME`, realpath; the dispatcher and the scheduler are given it
  as a new `home` dependency, the realpath of `config.home`; with none, as in tests, nothing is
  placed and a role with own skills goes in the prompt), and git tracks none of its files. The marker,
  not the name, proves it: role and skill names are not escaped into a pattern anywhere. The hash
  is in the name so that two open runs of one role, claimed either side of an edit to its skills, keep their own
  copies.
- **The copy.** The package's `skills/<skill>/`, its files byte for byte, except `SKILL.md`,
  whose front matter's top-level `name:` line (the first line starting `name:` between the
  leading `---` fences) is replaced by `name: <copy name>`, keeping the file's line ending, or
  added after the opening fence if there is none; plus `.mt-owner`. The startup checks of
  section 3 ran on the file as it was then, and the claim reads it again, so after the rewrite
  the copy's front matter is parsed again and its `name` must equal the copy name; a `SKILL.md`
  with no front matter, or one that does not parse to that name, fails the placing. Files keep
  the package's modes (0600), so a skill's script is not executable, as in a bytesec package.
- **When.** By `placeSkills(cwd, rendered, role)` in `src/render/native.ts`, synchronously, as
  part of the dispatcher's `#render` and the scheduler's `#render`, after the package is rendered
  and before the session is created. Everything in it is synchronous, its git call included
  (`execFileSync`), so that the dispatcher stays synchronous from `#render` to the run's entry in
  `#open`, as it is now. A role with no own skills places nothing.
- **The working directory.** The dispatcher gains a dependency, `cwdOf(workspaceId)`: a named
  workspace's real path from `team.workspaces`, else a task's own directory's `rootPath` from
  `worktreeOf`, else undefined; it is the path `NamedWorkspaces.acquire` gives the session. It is
  asked in `#render`, which `#drive` calls after `#prepare` has made a task's own directory. The
  scheduler already has `workspaceDirs`. With no `cwdOf` (a dispatcher built without it, in
  tests), or no path for the workspace, a role with own skills is not placed and goes in the
  prompt (section 6).
- **How.** `.trae` and `.trae/skills` are made (0700) if missing, and must be real directories: a
  link or a file in their place fails the placing. Each copy is staged in
  `.trae/skills/.mt-stage-<hash8>-<random>/`, its `.mt-owner` written first, and renamed into
  place. A copy already there whose files are the same, by `holds()` as a package is checked
  (bytecode caches dropped), is used; an owned one whose files differ is replaced, as
  `renderNative` replaces a package. A folder of the copy's name that is not the gateway's (no
  marker, another home's, or tracked) fails the placing. Every ownership test, for reuse,
  replacement, removal and the startup sweep, is made without following links: the folder must be
  a real directory (`lstat`), and `.mt-owner` a regular file opened with `O_NOFOLLOW`; a link
  named like a copy is never the gateway's, and nothing is walked or replaced through one.
- **Git, only in a repository.** Every git call below is made only when the `.git` search (under
  "Kept out of commits") found a repository. Outside one no git runs: a folder there is
  untracked, nothing is excluded or checked, and a copy is placed, reused and removed by the
  ownership and file tests alone. Placing, each removal and the startup sweep make the `.git`
  search afresh, each time: an agent may run `git init` in a working directory during its run,
  and its copies are then tracked files that removal must not delete.
- **Git, hardened.** Every git command placing, removal and the startup sweep run takes the
  worktree code's whole `OVERRIDES` (`src/kanban/worktree.ts`, exported for it), which turn off
  fsmonitor, hooks, automatic gc and maintenance and the rest; `ls-files` takes `--literal-pathspecs` as well
  (`check-ignore` refuses it). Paths given to git are relative to `cwd` and built from the
  restricted names of section 3, so no glob or pathspec magic can appear in one. A repository's
  configuration can name programs git runs (an fsmonitor, hooks), an agent can write that
  configuration, and the gateway's environment holds its secrets, so git runs in the environment
  agents get, `buildEnv(process.env)`, not the gateway's and not a role's, and is stopped after
  10 s (`killSignal: 'SIGKILL'`). The calls are synchronous (`execFileSync`, with its timeout), through a new synchronous
  runner, `PlaceGit` (`(args, cwd) => {code, stdout, stderr} | {failed: string}`), built once in
  `src/index.ts` and given to the dispatcher and the scheduler as a new optional `placeGit`
  dependency, which `placeSkills`, removal and both boots' sweeps use; tests stand in for it, and
  the tests of section 8 also run it against the real git. A failed, refused or timed-out call is
  a failure, never an empty answer. With no `placeGit` (in tests), placing in a repository fails,
  removal there keeps the folder with a note, and the sweep skips repositories. The calls block the gateway while they run, which is
  accepted: about one, plus two for each own skill, per placing, and one per copy removed.
- **Kept out of commits.** Placing first finds whether `cwd` is in a git repository, by looking
  for a `.git` (a directory or a file) in `cwd` and each parent. In one:
  - the local exclude file is found with `git -C <cwd> rev-parse --git-path info/exclude`, the
    output resolved against `cwd` (it is relative in a subdirectory; in a linked worktree it is
    the main repository's shared file, so one line serves every worktree);
  - its `info/` directory is made if missing, and two lines are appended, after a newline if the
    file does not end with one, unless it already holds them:
    `**/.trae/skills/mt-*-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]/` and
    `**/.trae/skills/.mt-stage-*/`. They match copies and staging folders in any subdirectory;
  - a `.gitignore` negation outranks the exclude file, so what is written is checked with `git -C
    <cwd> check-ignore -q <path>/SKILL.md`: the staging folder once its files are written and
    before its rename, then the copy after it. A copy that fails the check is removed at once.
  The order of a placing in a repository is therefore: first the exclude lines, made present in
  every placing, whether or not a copy is new; then per copy, for a folder already of the copy's
  name, the ownership test, its tracked check (`ls-files`) and, for one reused as it is, its
  `check-ignore`; otherwise the staging folder, marker first, its check, the rename, and the
  copy's check. A reused copy that fails its check is treated as a new one that did: released,
  and removed if no longer held. `.gitignore` is never touched, and the exclude file is never committed. If any of this fails,
  so the copies could not be confirmed ignored, the placing fails (section 6). Outside a
  repository nothing is added.
- **In use.** `PackagesInUse` counts copies too, in a second key space, by the copy's real path:
  `holdCopies(paths)` and `releaseCopies(paths)`, beside `hold` and `release`. The paths placed
  are recorded on the run's handle (`RunHandle`) or the fire's `Entry` inside `#render`, as the
  scheduler records `entry.packageDir`, and held there, before anything else can run.
- **Removed.** Removal and the sweep, like placing, go through `.trae` and `.trae/skills` only if
  they are real directories. Copies are released, and removed if no longer held, where packages
  are released now: the dispatcher's `#run` `finally`, which every path out of a run reaches, a failure before
  the session included; and the scheduler's `leave()`. Removal removes only a folder that is the
  gateway's (above); whether git tracks its files is asked with `git -C <cwd> ls-files -- <copy>`,
  and a folder is removed only when that exits 0 with nothing printed. Any failure keeps the
  folder, with a note. At startup, after the sweep of old packages, and in cron-only mode too as
  `sweepRendersAtBoot` does, every folder of the gateway's that no open run or fire holds is
  removed, copies and staging folders alike, whatever role or skill its name names (so those of a
  role since removed go too), under the `.trae/skills/` of each configured workspace and of each
  task's own directory still recorded, listed by a new `taskDirectories(db)` in
  `src/db/workspaces.ts`. The configured workspaces come from `team.workspaces`, given to the
  dispatcher as a new `workspaceDirs` dependency, as the scheduler already has it. A named workspace no longer configured is not visited; a task's own
  directory is visited while it is recorded, whatever workspace it was made from. Empty `.trae/skills/`
  and `.trae/` directories are left: git tracks no empty directory. The board never removes a
  task's own directory, so its copies go only by these removals.
- **Who sees them.** A board run or fire sees only the skills in its session's list. A chat
  session in the same working directory is not narrowed, so while copies exist it can see them,
  under their `mt-` names, as can a person's own TRAE CLI or IDE in that checkout.
- **Shadowing.** A project skill shadows a user skill of the same name (section 2), so a
  repository whose `.trae/skills/` holds a skill named like one of the role's imported skills
  gives the run the repository's. `#render` checks it for every rendered traex run with a `cwd`,
  own skills or not: a folder, or a `SKILL.md` front matter `name:`, equal to an imported name, in
  `cwd`'s `.trae/skills/` and in the git root's, the git root being the
  directory where the `.git` search above found `.git`. It notes each, naming the skill and the
  folder; it is not a failure.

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
  resumed or loaded session keeps it, so it is never sent twice; and on the fresh `session/new` a
  refused resume falls back to, which is a new session. The ACP driver's refusal of per-session
  `args` is unchanged: a rendered traex run has none. The structured-cli driver refuses a
  `session` it is given, as the ACP driver refuses `args`: it could not apply one.
- **The prompt.** A rendered run's prompt omits `role.md` and its skills, as a rendered bytesec
  run's does: `briefFor` with `native` for a board run, and no role sections for a fire whose
  render succeeded. `recordRendering` records `native: true` and the package's hash, as for
  bytesec.

## 6. Failures

Each failure gives today's behaviour for that run or fire, the whole role in the task prompt,
with a note naming the role and the reason. None fails the run:

- the package cannot be rendered (as today);
- the copies cannot be placed: no working directory, a read-only one, a link or a file in the
  way, no space, or, in a git repository, the exclude line not confirmed. The copies placed or
  reused for that run before the failure are released, and removed if no longer held. `#render` returns undefined, so
  `recordRendering` records `native: false` and the brief carries the role; the scheduler also
  releases `entry.packageDir` on this fallback and clears it, so `leave()` does not release it a
  second time. A run is never half native;
- an agent that refuses the new fields fails its start as any refused start does, with the
  agent's error in the log, and is not retried without them. (TRAE CLI accepts them on all three
  methods, section 2.)

## 7. `mt role check`

A traex role shows as rendered for traex, with each skill and where it comes from: `own, copied
into the run's working directory as mt-<role>-<skill>-<hash>` or `imported, from <folder>`, the
folder traex reads it from. A refusal (section 3) shows its reason, and the role as going in the
prompt. A traex role with `agent.maxSteps` is refused, as now.

## 8. Testing

- **The renderer:** the commands it takes and one it does not; `isOwnSkill`; the refusals: a role
  setting `TRAE_HOME`, an imported skill found only in `~/.claude/skills`, an own skill name with
  another character or a multi-line `name:`, a copy name over 64 characters; the startup note;
  `packagedSkills`, an oversized imported skill not failing the render; the `maxSteps` refusal; the package's files (role.md and own skills, no
  imported ones); the launch's `session`, in `Role.skills` order.
- **Placing:** the copy's files, `name:` rewritten or added, `.mt-owner`; one already there
  reused, one changed replaced; no staging folder left after a failure part way; `.trae` or
  `.trae/skills` as a link or a file refused; a folder not matching the pattern, one owned by
  another home, and a tracked `mt-kanban` left alone by placing, by removal and by the startup
  sweep; the exclude line added once, at the root, in a subdirectory of a repository and in a
  linked worktree, matching copies there (`git status` shows none), and none outside git; git
  missing and a refused repository failing the placing, through the injected git runner; the
  same placing against the real git, `check-ignore` included; a `SKILL.md` edited since startup
  so that its rewritten name does not parse, and CRLF line endings kept; a link named like a copy,
  or a marker that is a link, never treated as the gateway's; a role setting `HOME` refused;
  reuse, removal and the sweep in a working directory outside git, with no git call made; a
  placing whose copies are all reused restoring deleted exclude lines; a reused copy failing its
  check removed if no other run holds it; `Role.traexSkillDirs` recorded at load; the
  hardening, a repository whose `core.fsmonitor` names a script that must not run; a `.gitignore`
  negation failing the placing; a copy in use kept at a close and at the startup sweep, one not in
  use removed; a staging folder left by a crash, and a copy of a role since removed, swept at
  startup; an `ls-files` failure keeping the folder; the shadowing note; a bytesec role's own
  skills not placed.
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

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

Measured against TRAE CLI 0.221.0 over ACP (`traex acp serve`):

- **A system prompt.** `session/new` takes `systemPrompt: {mode: "append", content: [{type:
  "text", text}]}`. The model follows it, and the project's own `AGENTS.md` is still loaded
  beside it. A string, or an object without `mode`, or `content` that is not a list of content
  blocks, is refused with `-32602`. A session resumed in a new process keeps it.
- **A skill selection.** `session/new` takes `_meta: {trae: {options: {skills: [names]}}}`. The
  session then has exactly the named skills of those traex found. The selection does **not**
  survive `session/resume` on its own, but `session/resume` takes the same field, and with it the
  resumed session is narrowed again.
- **Where skills are found.** In the user's folders (`$TRAE_HOME/skills`, by default
  `~/.trae/skills`, and `~/.agents/skills`), in installed plugins, and in the project: the
  working directory's `.trae/skills/` and the git root's. Nothing else loads a skill for the
  model: not a `[[skills.config]]` path entry, not ACP `additionalDirectories` (which lists the
  skill as a command but does not load it), and not a `TRAE_HOME` of the gateway's own, which
  holds no login.
- **No step limit.** TRAE CLI has no setting that bounds the steps of a turn.
- **Agent definitions** (`.trae/agents/<name>.md`, `[agents.<name>]`) describe subagents the
  main agent may spawn; nothing makes a session run as one. They are not used here.
- **Project instructions** are one file, the first of `AGENTS.override.md`, `AGENTS.md` and
  `AGENT.md`. They are not used here: writing `role.md` there would hide the repository's own
  and reach every session in the workspace.

## 3. The renderer

`traexRenderer`, in `src/render/traex.ts`, beside `bytesecRenderer` in `RENDERERS`
(`src/render/native.ts`).

- **Which roles.** A role on the `acp` driver whose command's basename is `traex`, `traecli` or
  `trae-cli` (the names TRAE CLI installs). `nativeFor` already decides the rest: a role with
  `agent.native: false`, or with no `role.md` and no skills, is not rendered. `native` defaults
  to `true`, so a traex role with either is rendered with no setting.
- **`maxSteps`.** Not set (`maxSteps` absent from the renderer), so a traex role that sets
  `agent.maxSteps` is refused at startup by the existing rule, with its existing message.
- **The package.** Written as every package is, to `$MT_HOME/rendered/<role>/<hash>/`, by
  `renderNative`, with its hashing, bounds, regular-file rule, check of an existing package and
  sweep unchanged. Its files: `role.md`, if the role has one, and `skills/<name>/…` for each of
  the role's **own** skills (`roles/<role>/skills/`). Imported skills (`agent.skills`) are not in
  it: TRAE CLI reads them from the user's folders, where `agent.skills` found them.
- **The launch.** `Launch` gains an optional `session`:

  ```ts
  session?: { systemPrompt?: string; skills: readonly string[] };
  ```

  The traex renderer's launch has no `args` and no `env`, and a `session` whose `systemPrompt`
  is `role.md`'s text (absent for a role with none) and whose `skills` are the role's imported
  skills' names, then its own skills' workspace names (section 4), in the role's order. Its own
  skills' names are filled in when they are placed (section 4), since they depend on the
  package's hash.

## 4. A role's own skills, in the workspace

TRAE CLI loads a skill from the project, so a role's own skills are copied into the run's
working directory.

- **When.** After the package is rendered, before the session is created, by a new
  `placeSkills(cwd, rendered, role)` in `src/render/native.ts`, called by the dispatcher
  (`#render`) and the cron scheduler (`#render`). `cwd` is the run's or fire's working directory,
  resolved as the session's will be: `NamedWorkspaces.acquire`'s, a named workspace's real path
  or a task's own directory. A role with no own skills places nothing.
- **Where.** `<cwd>/.trae/skills/mt-<role>-<skill>-<hash8>/`, `<hash8>` the first 8 characters
  of the package's hash. The copy is the package's `skills/<skill>/`, its files byte for byte
  except `SKILL.md`, whose front matter `name:` is rewritten to the folder's name. That name is
  what the session's `skills` list holds. The hash is in the name so that two open runs of one
  role, claimed either side of an edit to its skills, each keep their own copy.
- **How.** `.trae` and `.trae/skills` are made if missing (0700), and must be real directories:
  a link or a file in their place fails the placing. Each copy is staged in a dot-directory in
  `.trae/skills/` and renamed into place; a copy already there with the same files is used, and
  one whose files differ is replaced as `renderNative` replaces a package. Only folders whose
  names start `mt-` are ever written or removed; the repository's own skills are never touched.
- **Kept out of commits.** In a git repository, one line, `/.trae/skills/mt-*/`, is added to the
  repository's local exclude file, found with `git -C <cwd> rev-parse --git-path info/exclude`
  (so a git worktree's is found too), if the file does not already hold it. The exclude file is
  never committed; `.gitignore` is never touched. Outside a git repository nothing is added. If
  the line cannot be added, the copies are still used, and the note says they are not ignored
  by git.
- **Removed.** When a run closes, or a fire ends, its copies are removed from its working
  directory unless another open run or fire uses the same one (the `PackagesInUse` count,
  extended to copies). At startup, after the sweep of old packages, every `mt-*` copy under a
  configured workspace's `.trae/skills/`, or under an open task's own directory's, that no open
  run uses is removed. A task's own directory is removed with its task, copies and all.
- **Who sees them.** A board run or fire sees only the skills in its session's list. A chat
  session in the same working directory is not narrowed, so while copies exist it can see them,
  under their `mt-` names.

## 5. The ACP driver

`StartOptions` (`src/driver/types.ts`) gains `session?`, with the shape of `Launch.session`.
The registry gives it to the session's actor as it gives `env` and `args`: a new optional
`sessionFor(sessionId, key)` dependency, which the dispatcher and the scheduler answer for
their open runs and fires from the launch they rendered, as `argsFor` is answered now.

When `session` is given, the ACP driver adds to `session/new`, `session/resume` and
`session/load` alike:

- `systemPrompt: {mode: "append", content: [{type: "text", text: systemPrompt}]}`, when
  `systemPrompt` is given;
- `_meta: {trae: {options: {skills}}}`.

They are sent again on every resume and load, because the selection does not survive a resume
(section 2), and on the fresh session a refused resume falls back to. The ACP driver's refusal
of per-session `args` is unchanged: a rendered traex run has none.

A rendered run's prompt omits `role.md` and its skills, as a rendered bytesec run's does
(`recordRendering` records `native: true` and the hash, as for bytesec).

## 6. Failures

Each failure gives today's behaviour, the role in the task prompt, for that run or fire, with a
note naming the role and the reason; none fails the run:

- the package cannot be rendered (as today);
- a copy cannot be placed: a read-only directory, a link or a file in the way, no space. The
  copies placed for that run before the failure are removed, and the whole role, `role.md`
  included, goes in the prompt, so a run is never half native;
- an unexpected agent refuses the new fields: the start fails as a refused start does, with the
  agent's error in the log. There is no retry without them.

The exclude line failing is not a failure of the render (section 4).

## 7. `mt role check`

A traex role shows as rendered for traex, with each skill and where it comes from: `own,
copied into the run's workspace` or `imported, read from <folder>`. A traex role with
`agent.maxSteps` is refused, as now.

## 8. Testing

- **The renderer:** the commands it takes and one it does not; the `maxSteps` refusal; the
  package's files (role.md and own skills, no imported ones); the launch's `session`.
- **Placing:** a copy written by a rename, with `name:` rewritten; one already there reused, one
  changed replaced; `.trae` or `.trae/skills` as a link or a file refused; a folder not starting
  `mt-` left alone; the exclude line added once, in a repository and in a git worktree, and not
  outside git; a copy in use kept at a close and at the startup sweep, one not in use removed.
- **The driver,** against the fake agent: the fields on `session/new`, `session/resume` and
  `session/load`, and on the fresh session after a refused resume; none when `session` is absent.
- **The dispatcher and the scheduler:** a traex run and a traex fire start with the session
  fields and a prompt without the role; a failure to place falls back to the prompt with a note.
- **Before merging, a real check** with TRAE CLI: a board run of a traex role with one own skill
  and one imported skill, whose agent reports exactly those two skills and follows its
  `role.md`; then the same session resumed in a new process, still narrowed to them.

## 9. Docs

- `docs/configuration.md`, the Roles section: traex rendering; the workspace copies, the exclude
  line and what they mean for a repository; that `agent.maxSteps` does not apply to a traex role.
- The README: the renderers list.
- `docs/kanban-guide.md`: that a traex run's own skills appear as `.trae/skills/mt-…` in its
  working directory while it runs.

## 10. Not in scope

Chat sessions; a traex step limit; agent definitions; plugins; a role's own skills installed in
the user's folders.

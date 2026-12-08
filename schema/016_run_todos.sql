-- manus-team migration 016: a board run's todo list
-- See docs/specs/2026-12-08-hook-nudges-and-todos-design.md §3.5.
--
-- A run on a rendered bytesec role tells the gateway its agent's TodoWrite list
-- through its package's PreToolUse hook; the latest list is kept on the run, as
-- JSON, an array of {content, status}, each item masked and cut, for the run's
-- progress card. Only the latest is kept. A run that never wrote one, and every
-- run from before 016, has null, which shows no checklist. db/kanban.ts is the
-- only writer (src/db/WRITERS.md).
ALTER TABLE kanban_runs ADD COLUMN todos TEXT;  -- the latest list, as JSON; null: none

UPDATE schema_version SET version = 16;

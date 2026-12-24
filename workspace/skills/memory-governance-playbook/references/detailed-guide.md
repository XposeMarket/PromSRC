# Cleanups, conflicts and examples

The placement rules are in SKILL.md. This covers cleaning up what is already there.

## When a file needs a cleanup

- `USER.md` or `SOUL.md` is over about 16,000 characters.
- Several entries cover the same rule, or one says it replaces another.
- Entries name one project, a pull request, a date-bound status or a job that no longer exists.

A long `MEMORY.md` is less urgent, because only matching entries load. Fix conflicts there first, since a stale entry can be recalled without its correction.

## How to clean up

1. Back up the file.
2. Give every entry one outcome: keep, shorten, merge, move or delete. Account for all of them by id.
3. Check that what an entry relies on still exists (job, file, setting) before you keep it.
4. Show the user the cuts and wait for approval. Deleting or changing a permission, spending or publishing rule always needs a clear yes.
5. Write moved entries to their new home first, check they are there, then remove them from the old file.
6. Read the result back.

Do not reorganise other entries as a side effect of saving one fact.

## Conflicts

The newest direct statement from the user wins. Checked current state beats an old note about that state. If you cannot tell which is right and it changes what you would do, ask. Otherwise keep the newer one and drop the older one.

## Examples

| The user says | Save it in |
|---|---|
| "Keep replies short" | `USER.md` |
| "Always push back on my ideas before you build them" | `SOUL.md` |
| "Never use gradients in this game" | the game folder's `AGENTS.md` |
| "Let's go with Postgres for this app" | that project's notes |
| "We dropped the old billing provider because of fees" | `MEMORY.md`, or project notes if only one project cares |
| "Our refund window is 30 days" | `BUSINESS.md` |
| "Finish the header tomorrow" | `write_note` with status open |
| "Make this button blue" | nowhere, just do it |

Good entry: `Invoices: send as PDF, never as a link. Exception: Acme wants both.`

Weak entry: `On Tuesday the user was annoyed about invoices and we discussed several options before agreeing PDFs are better.`

## Agents

Subagents and team members can only write their own private `MEMORY.md` and notes. If one learns something the user's main profile needs, it reports it, and the main chat decides.

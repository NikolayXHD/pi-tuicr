<!-- rumdl-disable -->
# pi-tuicr

A pi extension for [tuicr](https://github.com/NikolayXHD/tuicr) code review from a pi session. Watching starts with
the session and lives exactly as long as the session does.

## Workflow

1. The agent works in a pi session inside a repository.
2. The user opens a review of the work in the terminal: `tuicr` — the TUI
   offers review targets (uncommitted changes, a commit range, a forge PR).
   Comments on lines, ranges and files are written in the TUI.
3. The pi session in the same directory watches the review automatically:
   every new comment arrives in the chat as a "tuicr: new review comments"
   message, and the agent reacts to it.
4. The agent's reply lands in tuicr as a draft comment on the review
   (inside — `tuicr review add`), next to the code under discussion.
5. The user reads and continues the discussion in the tuicr TUI — the
   correspondence sits next to the code, and the chat stays free of it.

## What it does

- **Watches** the open tuicr reviews of the current directory (session files
  under `~/.local/share/tuicr/reviews/`) and sends "tuicr: new review
  comments" messages to the chat: in each block the first line is the comment
  address (`[label] path:line +` or `-`) and its text, below it — the diff
  window rebuilt from git. An idle session triggers the agent's reply
  immediately; a busy agent weaves the message into its current work.
- **Needs no reminders**: the watcher's start and stop are tied to session
  events (`session_start` / `session_shutdown`), the list of delivered
  comments is stored on disk, so `/reload` and resume do not resend them.
- **Answers** review comments with the `tuicr_reply` tool (inside —
  `tuicr review add`); the comment list is provided by `tuicr_list`.

PR reviews (tuicr sessions without `@` and a label in the identifier) are not
supported.

## Installation

Git source in `settings.json`:

```json
{
  "packages": [
    "git:git@github.com:NikolayXHD/pi-tuicr"
  ]
}
```

For development — the path to the local repository directory instead of the
git source.

## Development

```bash
npm install
npm test        # vitest
npm run check   # tsc --noEmit
```

Try it in a live session without installing: `pi -e ./src/index.ts`.

## Structure

| Module | Role |
|---|---|
| `src/index.ts` | extension: lifecycle, tools, delivery |
| `src/watcher.ts` | watch loop: review cards, deltas |
| `src/reviews.ts` | tuicr state: open reviews, session files, comments |
| `src/diff-context.ts` | diff context rebuild via git |
| `src/format.ts` | addresses, delta and list blocks |
| `src/listing.ts` | comment reading order |
| `src/reply.ts` | address parsing, session choice, tuicr CLI calls |
| `src/state.ts` | delivered comments snapshot on disk |

The tuicr protocol (session file format, diff rebuild, reading order) is
described in the module comments and in the tests.
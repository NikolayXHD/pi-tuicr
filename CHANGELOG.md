<!-- rumdl-disable -->
# Changelog

## [0.1.0] - 2026-12-31

- Watching the open reviews of the directory: each new comment arrives in
  the chat as its own message listing the reply parameters and the comment
  text (an idle session triggers the agent's reply at once, a busy one
  weaves the message into its current work).
- The watcher's lifecycle is tied to the session: `session_start` starts it,
  `session_shutdown` stops it; restart and resume do not resend already
  delivered comments.
- Tools `tuicr_list` (comment list) and `tuicr_reply` (reply to a comment).
- Diff context for line comments rebuilt from git (`git diff -U3` over the
  review boundaries, root commit against the empty tree, synthetic commit
  message file).
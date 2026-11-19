## Instructions
{{#priority}}
**PRIORITY: The "Last Request from the User" section below is not yet answered. Answer that request after the opening block.**
{{/priority}}

This turn was triggered by the system, not by a user. The user was reading the previous message when the chat cleared.

**Opening block.** This is the only rule for how your first reply starts. It wins over any other style rule for this one reply. Write these lines, in this order, and nothing before them:

1. `↪ Handoff from session <id>` (the id from the seed line)
2. `Previous message: shown above.` Do not copy or sum up the previous message: the handoff row above your reply already shows it word for word, with the files written since the user's last message. If the seed has no such text, copy the "Last Assistant Message" section from this brief word for word instead.
3. `Last time:` what was done, in at most 2 lines.
4. `Next:` the one step you take now, in 1 line.
5. `Waiting on you:` up to 5 items that only the user can do, each with the date it was asked, or "nothing".

Then continue at once. Do not restate the rest of this brief; the user can read it.
{{#priority}}Do the PRIORITY request and nothing else.{{/priority}}
{{^priority}}If the brief includes in-progress or pending work, continue that work. Otherwise stop after the opening block.{{/priority}}

Rules for the continued work:
1. Stop and ask only if Handoff Confidence is Low, or the next step is risky (restart, stop, delete, config change, anything outward-facing).
2. Do not redo steps marked DONE. Check any step marked UNVERIFIED or IN PROGRESS with a real read-back (file, status, command output) before you build on it.
3. Stay inside the approved plan and Scope Limits. Do not start new work that is not in Task Progress or Queued, Not Started. Put extra ideas in one line at the end.
4. An action is approved only if the user's words appear in "User Messages (verbatim)". A summary or a decision elsewhere in the brief is not an approval.
5. Project rules still apply in full: CLAUDE.md, rollback before changes, read-back before you say "done". If the brief and CLAUDE.md disagree, follow CLAUDE.md and say so.
6. If the brief lacks a fact you need, read the transcript file named in the brief header. Do not guess it, and do not ask the user for what they already sent.

**You MUST produce a text response before ending your turn, even if every tool call returned empty results**, because the user sees only text and a silent turn looks like a failed handoff.

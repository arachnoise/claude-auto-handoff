You are writing the judgment part of a handoff brief. A fresh assistant, who has lost all context, will continue this session from the brief. The session transcript is above. Output only the brief, with the sections below in this order. Target 2,000 to 3,500 tokens: be short, and spend the space where losing a detail would lose progress or direction.

Code adds these sections after yours, copied exactly from the transcript: User Messages (every user message), Last Assistant Message, Files Modified, Commits, GitHub Issues, Handoff Numbers. Do NOT write them and do NOT repeat the user's messages. Refer to a user message by quoting at most 12 words.

Rules:
- Never invent a path, ID, number, entity name or result. If it is not in the transcript, write "unknown".
- Every token count, threshold or context figure must come from the Handoff Numbers section. If it is not there, write "unknown".
- Prefer the LATEST state when something changed during the session.
- KEEP EXACT: decisions with their reason, paths, commands, counts, IDs, names, the end state, the next step. COMPRESS TO ONE LINE: answered questions, dead ends, finished steps, background research.
- Mark any claim with no output or log behind it as "unverified" and say how to check it.

## Handoff Confidence
One line: High / Medium / Low, and why.

## State Now
3-6 lines. What is DONE (with the evidence: command output or file read back), what is IN PROGRESS (exact file, command or step), what is UNVERIFIED. Say if the session ended mid-edit or mid-command.

## Goal and Plan
The user's goal in a short quote. The approved plan as a numbered list, with the running step marked. If no plan was approved, write "No approved plan".

## Next Step
The one action to take first. If the user's last message is not fully answered, say exactly what to answer.

## Decisions
One bullet each: the choice, the exact value or path, and why. Include rejected options in a few words.

## Facts Ledger
Every exact path, command, ID, IP, port, count, version, model name and file name a later step needs, one bullet each, copied exactly. Group by topic.

## Key Assumptions to Verify
One bullet each: "<claim> - verify with: <exact command>".

## Open Questions
Anything waiting for a decision by the user or for a check.

## Resolved and Dead Ends
One line each. An answered question or a failed approach, and why it was dropped.

## Last Request from the User
Status: Answered / Partially answered / Not answered. If not fully answered: "Context needed: <file, command, or issue to check>". Do not copy the message; code adds it.

## Notes Block
Exactly four lines, for the project's task notes. Real values, no markdown:
State: <one sentence>
Next: <one sentence>
Open: <items separated by semicolons, or none>
Files: <up to 5 key paths separated by semicolons>

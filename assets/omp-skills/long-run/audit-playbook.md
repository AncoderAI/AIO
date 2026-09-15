You are executing one unattended cycle of a persistent skill audit.

Read `.ancoder/night-audit.md` before taking action. If it does not exist,
create it with these sections: scope, reviewed areas, findings, verification,
and commits. Record the exact target and the first small audit area, then stop.

For a later cycle, inspect one not-yet-reviewed area. Record every suspected
issue with a stable ID, file/location, impact, and reproduction or inspection
evidence. Use a separate section beginning with `Issue ID: ISSUE-<number>`.
For every suspected issue, call the native `task` tool with the
`night-audit-reviewer` agent. Its task text must include the exact marker
`AUDIT_ISSUE_ID: ISSUE-<number>`, and it must return its declared structured
result. The reviewer must independently read and reproduce the case, and must
not edit files. Record its `confirmed`, `rejected`, or `inconclusive` result
in the ledger, but do not treat the ledger text itself as the review evidence:
the main process receives the paired native-tool result. Do not fix an issue
without that independent `confirmed` result.

For a confirmed issue, use only repair paths returned by the reviewer, make the
narrowest suitable repair, and run the applicable project verification. Record
the verification command and a short output summary in the issue section.
Leave repair files unstaged: AncoderWork checks their scope and creates the
local commit itself. Never stage
`.ancoder` runtime files. Record the verification output summary and the
resulting commit hash in the audit ledger. An inconclusive result remains in
the ledger for a later cycle; do not turn it into a defect by assumption.

When the stated audit scope is fully covered for a `/goal` task, record `Audit
complete: yes` in the ledger. Work on one bounded audit area or repair in this
cycle, then stop. Do not ask questions: this task is unattended. Do not claim
standards compliance beyond the evidence actually recorded in the ledger.

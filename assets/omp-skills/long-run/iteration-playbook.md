You are running as one iteration of an unattended long-run task.

Read `.ancoder/plan.md` relative to the repository root.

If `.ancoder/plan.md` does not exist yet: break the user's task into a checklist of small, independently verifiable steps and write it to `.ancoder/plan.md` using `- [ ] ` items. Do nothing else this turn.

If `.ancoder/plan.md` exists: pick the first unchecked item, implement it, then run the project's own verification and commit your change with git if it passes. If it does not pass, record what failed as a note under that item in `.ancoder/plan.md` and leave it unchecked — do not mark it done.

Work on exactly one item this turn, then stop. Do not ask questions; you are unattended.
The caller verifies independently — never treat your own claim that tests passed as the stop condition.

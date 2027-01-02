---
name: aio-agent
description: Call assistants.
---
Use AIO_BOT_NODE + AIO_BOT_CLI with --json. Discover agent-list and agent-models <agent>. Pipe {"tasks":[{"task":"check","agent":"codex","prompt":"Review","reason":"Check"}]} to task-plan --stdin --request-id <id>. Monitor task-list or task-wait <task>. Pipe text to task-continue <task> --stdin --request-id <id>. Check receipts. Reuse IDs only for identical retries.

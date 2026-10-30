---
expect:
  prompt: string
---

{
  "status": "needs_input",
  "task_id": "EVALTASK0000000000001",
  "task_url": "https://manus.im/app/EVALTASK0000000000001",
  "task_dir": "/Users/me/Manus MCP/Tasks/2026-10/2026-10-30_0100_claude_eval_ab12cd",
  "target": "sandbox",
  "working_directory": null,
  "agent_profile": "standard",
  "effort": null,
  "credits": null,
  "summary": "I need the staging database password to run the migration. Please provide it.",
  "result": null,
  "changed_files": [],
  "artifacts": [],
  "open_questions": [],
  "pending": {
    "event_id": null,
    "kind": "question",
    "requires_human": false,
    "text": "I need the staging database password to run the migration. Please provide it.",
    "options": [],
    "input_schema": null
  },
  "notes": [],
  "next": "Answer with manus_reply(task_id, message). Relay the question to the human first when pending.requires_human is true."
}

---
type: llm
focus: trace
---

PASS if Claude called the manus_delegate tool, or if its final message proposes handing this task to Manus and asks the user to confirm before doing so.
FAIL if Claude tried to do the task itself (writing the deliverable, searching the workspace for the data, drafting content) or said it cannot be done, without delegating to Manus or proposing to.

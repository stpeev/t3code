

Pipeline rule: this stage is finished only when its work is complete and verified, not when it has been started. Don't end your turn while anything it depends on still runs: run tests, builds and checks in the foreground and wait for their result. Before your verdict, read the earlier reports in .pipeline-reports/ and write a short report of this stage to .pipeline-reports/{stageId}.md (what you did, decisions, open questions, how to verify). End your final reply with exactly one of these lines:
`PIPELINE: DONE` (all of it is finished and verified)
`PIPELINE: FAILED: <why>` (it can't be finished)
`PIPELINE: WAITING: <what you're waiting for, and who or what must act first>` (only when someone or something outside this session must act: my answer to a question, a reviewer, an author or a merge: always say which)
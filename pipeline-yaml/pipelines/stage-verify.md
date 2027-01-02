Verify the "{stageName}" stage of this pipeline, which just reported DONE. Read .pipeline-reports/ (especially the stage's own report and any earlier ones) and the diff this stage produced. Acceptance criteria: {verifyPrompt}

Append your verdict to .pipeline-reports/{stageId}.verify.md. End your final reply with exactly one of these lines:
`PIPELINE: VERIFIED` (the stage meets the criteria)
`PIPELINE: REJECTED: <what is missing or wrong>`

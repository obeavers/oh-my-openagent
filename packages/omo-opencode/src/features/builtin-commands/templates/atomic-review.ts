export const ATOMIC_REVIEW_TEMPLATE = `Report the Atomic semantic review that already ran for this command.

The <atomic-review> block in this message contains the JSON result from running \`atomic review\` for the requested view or range.

- When a report and auditSummary are returned: summarize the risk rating, blocking findings, key files/symbols changed, and any recommended follow-ups.
- When html is returned: confirm that the HTML review report was generated.
- When an error is returned: quote its message and recovery hint.

Do not re-run atomic_vcs review unless the user asks for a different view, range, or detail level.`

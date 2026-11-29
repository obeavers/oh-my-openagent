export const REWIND_TEMPLATE = `Report the Atomic rewind that already ran for this command.

The <atomic-rewind> block in this message is the result of undoing this session's last Atomic operation.

- "kind":"undone": name the operation that was undone and say its files hold their earlier content again.
- "kind":"refused": give the reason. When a "foreign" operation is listed, name its id and actor. Nothing was changed.
- "error": quote its message and its recovery.

Do not call atomic_op again and do not edit files for this command. Older states are reached with atomic_op restore.`

# Backend safety notes

The milestone revision endpoint must consume a revision slot with one
conditional database update (`submitted` status and a positive remaining count
in the `WHERE` clause). A zero-row result is a conflict, not permission to
retry an in-memory decrement; this keeps concurrent requests from issuing
duplicate notifications.

Mutation cache invalidation belongs after the database write has committed.
Route handlers should invalidate on a successful response (or an explicit
transaction commit hook), so a failed mutation cannot erase a still-valid
cached representation.

SEP-0010 verification must derive signer weights and thresholds from the
Horizon account when multi-signature accounts are supported. Do not treat the
client account as a single signer with weight one when the account requires a
medium or high threshold.

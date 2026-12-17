# Backend reliability notes

JWT logout must revoke the issued token identifier (`jti`) server-side; clearing
the cookie is not enough when the response also returns a bearer token. The
same denylist check belongs in bearer authentication middleware.

The on-chain reconciliation job should compare active escrow records with
contract state, emit a bounded discrepancy report, and make repair idempotent.
It must never mutate project balances automatically without an operator-approved
reconciliation action.

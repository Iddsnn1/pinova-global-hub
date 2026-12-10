# PSTP Neon storage rollout

The legacy `PstpDisputeRepository` and `PstpAuditRepository` still use the JSON-file `StorageEngine`. The new `NeonPstpDisputeRepository` and `NeonPstpAuditRepository` are isolated async repositories and are not wired into live routes yet.

## Preview-only rollout sequence

1. Review `db/migrations/20261210_pstp_durable_storage.sql`.
2. Confirm the Neon project and branch are the PiNova Preview/Testnet branch, not Production.
3. Back up the Preview branch and apply the migration manually to Preview only.
4. Run the repository contract suite and a Preview-only schema readiness check.
5. Wire async route handlers to the Neon repositories in a separate reviewed change.
6. Keep dispute intake and settlement endpoints fail-closed until order ownership, authenticated actor mapping, idempotency, and server-verified payment checks are enforced by the durable workflow.

Never apply this migration to Production as part of this change. Application startup does not run migrations.

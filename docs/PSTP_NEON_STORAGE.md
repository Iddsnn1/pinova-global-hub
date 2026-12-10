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

## Preview schema reconnaissance (read-only, 2026-12-10)

The Neon Preview branch `br-shiny-dust-b2gghz70` is ready and currently contains the existing `orders`, `products`, `user_identities`, and `pinova_schema_migrations` tables. The PSTP tables do not yet exist.

The Preview dataset currently reports 2 orders (both marked server-verified), 4 product rows, and 0 user identity rows. The two order-item product IDs did not match any current `products.id` values. Therefore, do not derive seller ownership from a live products join without first defining and testing the intended historical-order reconciliation behavior. The order JSONB snapshots include product `sellerId` and `sellerName`, but the Preview dataset does not currently provide identity rows to map those seller IDs to authenticated usernames.

This reconnaissance used catalog inspection and aggregate/read-only SELECT queries only. No rows were changed and no migration was executed. Before route integration, add a repository contract that resolves the buyer from the authoritative order row, resolves seller identity from a documented authoritative source (including historical snapshot handling), and rejects ambiguous/missing seller identity rather than trusting request-body fields.

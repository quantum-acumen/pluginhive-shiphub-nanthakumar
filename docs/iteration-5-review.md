# Iteration 5 code review notes

## Findings and corrections

- **Seller ownership could be supplied by the request body.** Rate selection and label creation passed `body.sellerId` into services, so an authenticated seller could try to act on another seller's order by changing that value. Both controllers now use the seller identity attached by bearer-token authentication. An API regression test sends a forged seller ID and checks that the authenticated seller ID is passed through.
- **The PostgreSQL baseline did not match the reference repository.** `sellers.carrier_id` was declared `BIGINT` while `carriers.id` is `UUID`; the repository also selected a nonexistent `public_id` and `is_active`. The schema now uses UUID carrier references and includes `is_active`, while repository reads consistently expose `sellers.id` as the public ID. The database integration test covers carrier/seller creation, lookup, and the carrier count join.

## Remaining operational decision

PostgreSQL currently has a small idempotent baseline schema rather than versioned migration files. CI checks that it can be rolled back transactionally and reapplied twice against an empty disposable database. Before the schema evolves into data migrations, add explicit versioned up/down scripts and validate rollback behavior against representative data.

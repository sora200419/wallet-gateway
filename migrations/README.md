# Migrations

Plain SQL files, run once each in name order at startup by `src/database.ts` (recorded in `schema_migrations`).
Name them `NNN_what.sql`. Never edit one that has already run anywhere; add a new one instead.

Migrations run on the app's pool, so its limits apply: 10 s per statement (`statement_timeout`) and 12 s per query on the client. A slow migration such as an index on a large table needs its own client with a longer limit before it is added.

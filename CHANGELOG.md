# @runnerty/executor-mysql changelog

## 4.0.0 (unreleased)

Version for Runnerty 4.

- **`@runnerty/module-core` 4** (interpreter 4): the params of the process and the query are interpreted with `@runnerty/interpreter-core` 4. The expressions keep their meaning. As in 3.x, a value between single quotes is not replaced (`'@GV(NAME)'` stays as it is): write `@GVQ(NAME)` for a quoted value. What comes from outside the plan (a row of a `for_each`, the output of another process) is data: it reaches the query as it is, without being interpreted.
- **Written in TypeScript.** The package is compiled to CommonJS (`dist/`) and published with its declarations. It needs Runnerty 4, which loads a module by the `main` of its package.
- More tests (`npm test`), without a server: queries, results, exports, errors and retries.
- **Dependencies**: mysql2 3.26 (was 3.24), fast-csv 5.0.8, json-stream-stringify 3.1.7; exceljs 4.4 was already the latest.
- **MySQL 8 without TLS: `allowPublicKeyRetrieval` or `serverPublicKey`.** With `caching_sha2_password` (the default of MySQL 8), the server asks for its RSA key to receive the password over a connection without TLS, when it does not have it in its cache (after a restart, for a new user). mysql2 3.26 no longer fetches that key unless it is allowed, because whoever is in the middle could give another one: the process fails with `Server requested authentication using caching_sha2_password, which needs the server's RSA public key`. Connect with `ssl`, give the key of the server with `serverPublicKey` (the path of its PEM file), or set `"allowPublicKeyRetrieval": true` to fetch it as 3.x did.

### Bug fixes

- **A process with `retries` no longer hangs after its first failure.** The executor kept, between attempts, that the process had ended and that its connection was closed: the retry ran the query but could never end the process, so the chain stayed running for ever (also in 3.x). Every attempt has its own state now, and what a previous attempt does late (the answer of a query that had timed out) does not end the next one.
- **A process killed by its timeout ends once.** The executor did not stop its query: when the database answered later, the process ended again (a second `on_end` or `on_fail`, also in 3.x). Now the kill closes the connection, and what the query does after it is ignored; a process killed before its query starts does not open a connection.
- **`fileExport` releases its connection and says how many rows it wrote.** The JSON export ended the process without closing the pool, and without the values that the CSV and XLSX exports give (`PROCESS_EXEC_DB_COUNTROWS`, `PROCESS_EXEC_DB_FIRSTROW`...).
- **A `command_file` that cannot be written can be read.** The executor asked for permission to write the SQL file before reading it.
- **Without a query, or with a TLS file that cannot be read, no connection is opened.** The process failed, but the executor went on and opened a pool that nobody closed.

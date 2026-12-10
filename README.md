<p align="center">
  <a href="http://runnerty.io">
    <img height="257" src="https://runnerty.io/assets/header/logo-stroked.png">
  </a>
  <p align="center">Smart Processes Management</p>
</p>

[![NPM version][npm-image]][npm-url] [![Downloads][downloads-image]][npm-url]
<a href="#badge">
<img alt="code style: prettier" src="https://img.shields.io/badge/code_style-prettier-ff69b4.svg">
</a>

# MySQL executor for [Runnerty]:

### Installation:

Through NPM. While Runnerty 4 is a prerelease, the version of the module for it is published with the tag `next`:

```bash
npm i @runnerty/executor-mysql@next
```

You can also add modules to your project with the CLI of [runnerty] 4:

```bash
npx runnerty@next add @runnerty/executor-mysql@next
```

This command installs the module in your project, adds example configuration in your [config.json] and creates an example plan of use.

If you have installed [runnerty] globally (`npm i -g runnerty@next`) you can include the module with this command:

```bash
runnerty add @runnerty/executor-mysql@next
```

### Configuration:

Add in [config.json]:

```json
{
  "id": "mysql_default",
  "type": "@runnerty-executor-mysql",
  "user": "mysqlusr",
  "password": "mysqlpass",
  "database": "MYDB",
  "host": "myhost.com",
  "port": "3306"
}
```

```json
{
  "id": "mysql_default",
  "type": "@runnerty-executor-mysql",
  "user": "mysqlusr",
  "password": "mysqlpass",
  "database": "MYDB",
  "host": "myhost.com",
  "port": "3306",
  "ssl": {
    "ca": "./ssl/my.ca"
  }
}
```

A `queryTimeout` (in milliseconds) set here applies to **every** query run through this executor, exports included (it can still be overridden per query in the plan). It is the time of the whole query, until its last row: give an export that takes long a bigger one in its process.

```json
{
  "id": "mysql_default",
  "type": "@runnerty-executor-mysql",
  "user": "mysqlusr",
  "password": "mysqlpass",
  "database": "MYDB",
  "host": "myhost.com",
  "port": "3306",
  "queryTimeout": 30000
}
```

#### Configuration params:

| Parameter               | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| :---------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| user                    | The MySQL user to authenticate as.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| password                | The password of that MySQL user.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| database                | Name of the database to use for this connection. (Optional)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| host                    | The hostname of the database you are connecting to.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| port                    | The port number to connect to, as a number or as a text. (Default: 3306)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| socketPath              | The path to a unix domain socket to connect to. When used host and port are ignored. (Optional)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| charset                 | The charset for the connection (collation). (Default: 'UTF8MB4_UNICODE_CI')                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| timezone                | The timezone configured on the MySQL server. (Default: 'local')                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| insecureAuth            | Allow connecting to MySQL instances that ask for the old (insecure) authentication method. (Default: false)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| allowPublicKeyRetrieval | MySQL 8 without TLS: fetch the RSA key of the server to send the password (`caching_sha2_password`). Whoever is in the middle could give another key: prefer `ssl` or `serverPublicKey`. (Default: false)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| serverPublicKey         | MySQL 8 without TLS: the path of the file (PEM) with the RSA public key of the server. (Optional)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| flags                   | Connection flags, separated by commas (`"-FOUND_ROWS,IGNORE_SPACE"`: a `-` turns off a default one), or a list of them. More information [here](https://github.com/mysqljs/mysql#connection-flags). (Optional)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| multipleStatements      | Allow multiple mysql statements per query. Set it to `false` to refuse them. (Default: true)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| connectTimeout          | Milliseconds before a timeout occurs during the initial connection to the MySQL server. `0`: no limit. (Default: 60000)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| queryTimeout            | Milliseconds that a query can last, from when it is sent until its last row is received (mysql2 does not restart the count when rows arrive): a query that is still running, or still sending rows, when that time is over fails with a timeout error (`Query inactivity timeout`), and its connection is closed. Prevents a hung query from blocking the chain forever. Set here, it limits every query of this executor, **also its exports**: an export that lasts longer fails and its file is removed. The query is also stopped in the server (`KILL QUERY`): see [When a process is killed, or its query times out](#when-a-process-is-killed-or-its-query-times-out). Disabled by default (no timeout). It can be overridden per query in the plan. (Optional) |
| dateStrings             | Return the dates (`TIMESTAMP`, `DATETIME`, `DATE`) as texts (`2026-12-04 10:00:00`) instead of JavaScript dates: `true`, or the list of the types to return as texts. (Default: false)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| debug                   | Print what is sent to and received from the server (the protocol) to the standard output. (Default: false)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ssl/ca                  | SSL CA File (Optional)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ssl/cert                | SSL CERT File (Optional)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ssl/key                 | SSL KEY File (Optional)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |

### Plan sample:

Add in [plan.json]:

```json
{
  "id": "mysql_default",
  "command_file": "/etc/runnerty/sql/test.sql"
}
```

```json
{
  "id": "mysql_default",
  "command": "SELECT NOW()"
}
```

Overriding the timeout for a single query (in milliseconds) with `queryTimeout`. This takes precedence over the executor-level `queryTimeout`:

```json
{
  "id": "mysql_default",
  "command": "SELECT NOW()",
  "queryTimeout": 30000
}
```

#### Plan params:

| Parameter                                 | Description                                                                                                                                     |
| :---------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------- |
| command                                   | The query. With `multipleStatements` (the default), several statements separated by `;`.                                                        |
| command_file                              | The path of a file with the query, instead of `command`.                                                                                        |
| values                                    | The parameters of the query: the values of its `?`. See [Values in a query](#values-in-a-query). (Optional)                                     |
| args                                      | Values that the expressions of the query can read with `@GV`. See [Values in a query](#values-in-a-query). (Optional)                           |
| queryTimeout                              | Milliseconds that the query can last, its rows included (an export too), after which it fails. It overrides the one of the executor. (Optional) |
| localInFile                               | The file of a `LOAD DATA LOCAL INFILE`. See [Loading files](#loading-files). (Optional)                                                         |
| xlsxFileExport, csvFileExport, fileExport | The file where the rows are written. See [Generation of files](#generation-of-files). (Optional)                                                |

The params of the configuration can also be given in the plan, for one process.

### When a process is killed, or its query times out:

A process is killed by its `timeout`, or when its chain (or Runnerty) is stopped; a query fails when it reaches its `queryTimeout`. In both cases the executor closes the connection of the query at once, and removes what an export had written (the file that was there is left as it was: see [Generation of files](#generation-of-files)). MySQL does not notice that a connection was closed until it writes to it: a query that is not sending rows (a long `SELECT`, an `UPDATE` that waits for a lock, a `SLEEP`) would go on running in the server, with its locks, next to a retry or the next execution. So, if the query is still running, the executor also asks the server to stop it:

- It opens a short connection of its own, with the same options as the one of the query (`user`, `password`, `ssl`, `serverPublicKey`, `allowPublicKeyRetrieval`...), and sends `KILL QUERY` with the id of the thread of the query. The same user can always stop its own queries.
- Nothing is sent when no query runs: the process was killed before it was sent (while it connected), or after it ended.
- The process ends when it has been sent, 5 seconds later at most (also to connect; the `connectTimeout` of the executor, if it is shorter): killed, or failed with the error of the timeout (`Query inactivity timeout`), as it would have. If the server cannot be reached, does not answer or refuses it, the process ends all the same, and the log has a warning (`KILL QUERY <id> (to stop the query in the server) failed: ...`).
- The module declares that time in its `package.json` (`"runnerty": { "cancelGrace": "10s" }`): when the executor runs isolated (by default Runnerty 4 isolates only the shell, wait and iterable executors: this one when `general.executorIsolation.types` lists it), Runnerty waits that long for the kill (or its own `executorIsolation.cancelGrace`, if it is longer) before it kills the process of the executor, so the `KILL QUERY` is not cut half way.
- A statement that was changing an InnoDB table is rolled back. In a table without transactions (MyISAM), what it had changed stays.

### Values in a query:

A query can receive values in two ways. They are not equally safe when the value comes from outside the plan: a row or an output of another process, an item of an iteration, a value given when the chain is started (`--custom_values`, the API).

#### `values`: the parameters of the query

The query has a `?` where each value goes, and `values` has them in order. The values are not part of the text of the query: the MySQL client writes each one escaped for the server, whatever it contains. **This is the way to give a query a value that comes from outside the plan.**

```json
{
  "id": "mysql_default",
  "command": "SELECT * FROM users WHERE name = ? AND id IN (?)",
  "values": ["@GV(PROCESS_EXEC_DB_FIRSTROW_NAME)", [1, 2, 3]]
}
```

- A text is written between quotes and escaped, a number as it is, `null` as `NULL`, a list as a list (`1, 2, 3`). An object is written as a text: it is not turned into `column = value` pairs.
- `??` is the place of an identifier (the name of a table or of a column), written between backticks.
- With `values`, every `?` of the query that is not inside quotes or in a comment is a parameter. A `?` without a value is left as it is.
- `PROCESS_EXEC_COMMAND_EXECUTED` is the query as it is written, with its `?`.

#### `@GV`, `@GVQ` and `args`: text replaced in the query

The expressions of the interpreter are replaced in the text of the query, once, before it is sent: `@GV(NAME)` writes the value as it is and `@GVQ(NAME)` writes it between single quotes. `args` are more values for these expressions, besides the ones of the process, for a `command` and for a `command_file`:

```json
{
  "id": "mysql_default",
  "command_file": "./sql/report.sql",
  "args": { "YEAR": "@GETDATE('YYYY')", "TABLE": "sales" }
}
```

```sql
SELECT * FROM @GV(TABLE) WHERE year = @GV(YEAR)
```

- A value between single quotes is not replaced (`'@GV(NAME)'` stays as it is): write `@GVQ(NAME)`.
- What comes from outside the plan is data: the expressions that it contains are not evaluated (`@ENV(SECRET)` inside a row reaches the query as that text).
- **Neither `@GV` nor `@GVQ` escape the value.** `@GVQ` only puts the quotes: a value with a quote in it ends the text and the rest is read as SQL (`o'brien' OR '1'='1`). Use them for what the plan itself decides (a date, the name of a table, a number that it computes), and `values` for the rest.
- `@QUOTE(@GVESCAPE(NAME))` writes the value between quotes with its quotes and backslashes escaped with a backslash. MySQL reads it well with its default `sql_mode`, but not with `NO_BACKSLASH_ESCAPES`, and it does not know the charset of the connection: it is not a replacement for `values`.
- `runnerty validate` warns of a value from outside the plan written in the query (an output, a row, a result, a value that a process shares from data, a custom value that the API can give), also in a `command_file` and through `args`, with the line of the file. See [what it checks](https://docs.runnerty.io/validate-and-inspect/#what-it-checks).

### Generation of files:

The saved can be indicated in the file of the results obtained from a query in csv, xlsx and json format. These files will be generated with streams.
You only have to indicate the corresponding property in the parameters:

- A process writes one file: with more than one of these properties, `xlsxFileExport` is the one that is used, then `csvFileExport`, then `fileExport`.
- The folder of the file must exist, and the file must be writable: if not, the process fails and the query is not sent.
- The file is written to a temporary file next to it (`<file>.<random>.tmp`), which takes its place when it is complete, with the permissions, owner and group of the file it replaces (a file of another user, whom Runnerty cannot give a file to, or a file with other names, hard links, is written over instead when the file is complete, which keeps them, and every name of the file gets the new content). Writing over a file is not whole or nothing: it starts only when the file system has the space the file needs to grow (if not, the process fails with `ENOSPC` and the file is left as it was), and when it fails or the process ends in the middle, the file is left with the start of the new content and, after it, the rest of the old one (it is not emptied first, nor cut to its new size until the copy ends: it is as long as the old file at least, and it can look complete), and the complete file is left in the temporary file, which the error names. A kill does not stop a copy that has started: the process ends when the copy has ended, with the file complete, or with the error of the copy, which names the temporary file, in the error of the kill. When the executor runs isolated (`general.executorIsolation`), Runnerty waits for that only as long as its `cancelGrace` (10 s for this module, which declares it in its `package.json`, or the one of Runnerty if it is longer) and then kills the process of the executor: a copy that lasts longer is stopped in the middle, which leaves the file like that (part new, part old), and the process ends with `EXECUTOR_OUTCOME_UNKNOWN`, an error that names no file. Then the warning that the kill writes in the log when it starts to wait (`... is being written: if it does not end, the complete file is <file>.<random>.tmp`) names it; raise `executorIsolation.cancelGrace` for files that take long to copy. The process ends when the file is complete. If the query fails, the file cannot be written or the process is killed, the temporary file is removed and the file that was there (the last good export) is left as it was. The file is written in place when the path is not a regular file (a pipe, a device, `/dev/stdout`, a link that points to nothing) or the temporary file cannot be created (a folder that cannot be written, with a file that can): then an export that does not end well removes only a file that it created, and leaves one that was there.

#### XLSX

XLSX Format

| Parameter      | Description                   |
| :------------- | :---------------------------- |
| xlsxFileExport | Path of xlsx file export.     |
| xlsxAuthorName | Author file name. (Optional)  |
| xlsxSheetName  | Name of the sheet. (Optional) |

Sample:

```json
{
  "id": "mysql_sample",
  "command": "SELECT * FROM USERS",
  "xlsxFileExport": "./my_output.xlsx",
  "xlsxAuthorName": "Runnerty",
  "xlsxSheetName": "MySheetSample"
}
```

#### CSV

CSV Format

| Parameter                         | Description                                                                                                                                                                             |
| :-------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| csvFileExport                     | Path of csv file export.                                                                                                                                                                |
| csvOptions/headers                | Type: boolean/string[]. The headers will be auto detected from the first row or you can to provide headers array: ['h1name','h2name',...].                                              |
| csvOptions/delimiter              | Alternate delimiter. (Default: ',')                                                                                                                                                     |
| csvOptions/quote                  | Alternate quote. (Default: '"')                                                                                                                                                         |
| csvOptions/alwaysWriteHeaders     | Set to true if you always want headers written, even if no rows are written. (Default: false)                                                                                           |
| csvOptions/rowDelimiter           | Specify an alternate row delimiter (i.e \r\n). (Default: '\n')                                                                                                                          |
| csvOptions/quoteHeaders           | If true then all headers will be quoted. (Default: quoteColumns value)                                                                                                                  |
| csvOptions/quoteColumns           | If true then columns and headers will be quoted (unless quoteHeaders is specified). (Default: false). More info [here.](https://c2fo.io/fast-csv/docs/formatting/options/#quotecolumns) |
| csvOptions/escape                 | Alternate escaping value. (Default: '"')                                                                                                                                                |
| csvOptions/includeEndRowDelimiter | Set to true to include a row delimiter at the end of the csv. (Default: false)                                                                                                          |
| csvOptions/writeBOM               | Set to true if you want the first character written to the stream to be a utf-8 BOM character. (Default: false)                                                                         |

Sample:

```json
{
  "id": "mysql_sample",
  "command": "SELECT * FROM USERS",
  "csvFileExport": "@GV(WORK_DIR)/users.csv",
  "csvOptions": {
    "delimiter": ";",
    "quote": "\""
  }
}
```

#### JSON

JSON Format

Sample:

```json
{
  "id": "mysql_sample",
  "command": "SELECT * FROM USERS",
  "fileExport": "@GV(WORK_DIR)/users.json"
}
```

### Loading files:

For file upload you must indicate the path of the file to be loaded in the `localInFile` parameter and in the `LOAD DATA LOCAL INFILE` statement you must indicate `mystream`. For example:

- `localInFile`: Plain file path

```json
{
  "id": "mysql_sample",
  "command": "LOAD DATA LOCAL INFILE 'mystream' INTO TABLE DBSAMPLE.TABLESAMPLE FIELDS TERMINATED BY ',' LINES TERMINATED BY '\n'",
  "localInFile": "/sample.csv"
}
```

### Output (Process values):

#### Standard

- `PROCESS_EXEC_MSG_OUTPUT`: MySQL output message.
- `PROCESS_EXEC_ERR_OUTPUT`: Error output message.

#### Query output

- `PROCESS_EXEC_DATA_OUTPUT`: MySQL query output data.
- `PROCESS_EXEC_DB_COUNTROWS`: MySQL query count rows.
- `PROCESS_EXEC_DB_FIRSTROW`: MySQL query first row data.
- `PROCESS_EXEC_DB_FIRSTROW_[FIELD_NAME]`: MySQL first row field data.

#### Operation output

- `PROCESS_EXEC_DB_FIELDCOUNT`: MySQL field count.
- `PROCESS_EXEC_DB_AFFECTEDROWS`: MySQL affected rows count.
- `PROCESS_EXEC_DB_CHANGEDROWS`: MySQL changed rows count.
- `PROCESS_EXEC_DB_INSERTID`: MySQL insert ID.
- `PROCESS_EXEC_DB_WARNINGCOUNT`: MySQL warning count.
- `PROCESS_EXEC_DB_MESSAGE`: MySQL message.

[runnerty]: https://www.runnerty.io
[downloads-image]: https://img.shields.io/npm/dm/@runnerty/executor-mysql.svg
[npm-url]: https://www.npmjs.com/package/@runnerty/executor-mysql
[npm-image]: https://img.shields.io/npm/v/@runnerty/executor-mysql.svg
[david-badge]: https://david-dm.org/runnerty/executor-mysql.svg
[david-badge-url]: https://david-dm.org/runnerty/executor-mysql
[config.json]: http://docs.runnerty.io/config/
[plan.json]: http://docs.runnerty.io/plan/

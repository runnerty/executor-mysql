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

Through NPM

```bash
npm i @runnerty/executor-mysql
```

You can also add modules to your project with [runnerty]

```bash
npx runnerty add @runnerty/executor-mysql
```

This command installs the module in your project, adds example configuration in your [config.json] and creates an example plan of use.

If you have installed [runnerty] globally you can include the module with this command:

```bash
runnerty add @runnerty/executor-mysql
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

A `queryTimeout` (in milliseconds) set here applies to **every** query run through this executor (it can still be overridden per query in the plan):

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

| Parameter               | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| :---------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| user                    | The MySQL user to authenticate as.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| password                | The password of that MySQL user.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| database                | Name of the database to use for this connection. (Optional)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| host                    | The hostname of the database you are connecting to.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| port                    | The port number to connect to. (Default: 3306)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| socketPath              | The path to a unix domain socket to connect to. When used host and port are ignored. (Optional)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| charset                 | The charset for the connection (collation). (Default: 'UTF8_GENERAL_CI')                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| timezone                | The timezone configured on the MySQL server. (Default: 'local')                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| insecureAuth            | Allow connecting to MySQL instances that ask for the old (insecure) authentication method. (Default: false)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| allowPublicKeyRetrieval | MySQL 8 without TLS: fetch the RSA key of the server to send the password (`caching_sha2_password`). Whoever is in the middle could give another key: prefer `ssl` or `serverPublicKey`. (Default: false)                                                                                                                                                                                                                                                                                                                                                                                     |
| serverPublicKey         | MySQL 8 without TLS: the path of the file (PEM) with the RSA public key of the server. (Optional)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| flags                   | Connection flags. More information [here](https://github.com/mysqljs/mysql#connection-flags).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| multipleStatements      | Allow multiple mysql statements per query. (Default: true)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| connectTimeout          | Milliseconds before a timeout occurs during the initial connection to the MySQL server. (Default: 60000)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| queryTimeout            | Milliseconds without an answer of the server after which the query fails with a timeout error, and its connection is closed. Prevents a hung query from blocking the chain forever — e.g. when the server silently drops an idle/pooled connection and mysql2 reports it only as a non-fatal "packets out of order" warning. Closing the connection stops a query that is sending rows; a statement that is changing data may still complete on the server. Disabled by default (no timeout). Applies to every query of this executor and can be overridden per query in the plan. (Optional) |
| ssl/ca                  | SSL CA File (Optional)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ssl/cert                | SSL CERT File (Optional)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ssl/key                 | SSL KEY File (Optional)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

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

### Generation of files:

The saved can be indicated in the file of the results obtained from a query in csv, xlsx and json format. These files will be generated with streams.
You only have to indicate the corresponding property in the parameters:

- A process writes one file: with more than one of these properties, `xlsxFileExport` is the one that is used, then `csvFileExport`, then `fileExport`.
- The folder of the file must exist, and the file must be writable: if not, the process fails and the query is not sent.
- The process ends when the file is complete. If the query fails, the file cannot be written or the process is killed, the incomplete file is removed.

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
- `PROCESS_EXEC_DB_FIRSTROW_[FILED_NAME]`: MySQL first row field data.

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

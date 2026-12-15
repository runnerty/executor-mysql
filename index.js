'use strict';

const mysql = require('mysql2');
const Excel = require('exceljs');
const csv = require('fast-csv');
const fs = require('fs');
const fsp = require('fs').promises;
const { JsonStreamStringify } = require('json-stream-stringify');
const path = require('path');

const Executor = require('@runnerty/module-core').Executor;

class mysqlExecutor extends Executor {
  constructor(process) {
    super(process);
    this.ended = false;
    this.endOptions = {
      end: 'end'
    };
  }

  async prepareQuery(values) {
    const options = {
      useExtraValue: values.args || false,
      useProcessValues: true,
      useGlobalValues: true,
      altValueReplace: 'null'
    };

    try {
      const query = await this.paramsReplace(values.command, options);
      return query;
    } catch (err) {
      throw err;
    }
  }

  async executeQuery(connection, query, params) {
    const queryOptions = {
      sql: query
    };

    // Optional per-query timeout (in milliseconds), mapped to mysql2's native
    // query `timeout`. It guards against a query that never settles: e.g. when
    // the database server silently drops an idle/pooled connection, mysql2 may
    // emit only a non-fatal "packets out of order" warning instead of an error,
    // leaving the query — and therefore the whole Runnerty chain — hung forever.
    // When set, mysql2 raises a PROTOCOL_SEQUENCE_TIMEOUT error on expiry, which
    // is handled by the `error` listeners below so the process always ends.
    if (params.queryTimeout) {
      queryOptions.timeout = params.queryTimeout;
    }

    if (params.localInFile) {
      if (fs.existsSync(params.localInFile)) {
        queryOptions.infileStreamFactory = () => {
          return fs.createReadStream(params.localInFile);
        };
      } else {
        throw new Error(`executeMysql - localInFile not exists: ${params.localInFile}`);
      }
    }

    try {
      // Check the export directory before sending the query. Once it is sent, its
      // events can fire at any time: awaiting anything before the listeners below
      // are attached can miss them all and leave the process hanging forever.
      const exportFile = params.xlsxFileExport || params.csvFileExport || params.fileExport;
      if (exportFile) await fsp.access(path.dirname(exportFile));

      const queryStream = connection.query(queryOptions);
      const author = 'Runnerty';
      const sheetName = 'Sheet';
      let isFirstRow = true;
      let firstRow = {};
      let resultSetHeader;
      let rowCounter = 0;
      const results = [];

      // XLSX FILE EXPORT
      // ****************
      if (params.xlsxFileExport) {
        const fileStreamWriter = fs.createWriteStream(params.xlsxFileExport).on('error', err => {
          this._closePool(connection);
          this._error(`executeMysql - fileStreamWriter: ${err}`);
        });
        const options = {
          stream: fileStreamWriter,
          useStyles: true,
          useSharedStrings: true
        };
        const workbook = new Excel.stream.xlsx.WorkbookWriter(options);

        const sheet = workbook.addWorksheet(params.xlsxSheetName ? params.xlsxSheetName : sheetName);
        workbook.creator = params.xlsxAuthorName ? params.xlsxAuthorName : author;

        workbook.lastPrinted = new Date();

        queryStream.on('result', row => {
          if (isFirstRow) {
            firstRow = row;
            if (row.constructor.name === 'ResultSetHeader') {
              resultSetHeader = row;
            }
            sheet.columns = this.generateHeader(row);
            isFirstRow = false;
          }
          sheet.addRow(row).commit();
          rowCounter++;
        });
        queryStream.on('end', async _ => {
          try {
            await workbook.commit();
          } catch (err) {
            this._closePool(connection);
            return this._error(`executeMysql - xlsx: ${err}`);
          }
          this.prepareEndOptions(firstRow, rowCounter, resultSetHeader, results);
          this._end();
          this._closePool(connection);
        });
        queryStream.on('error', err => {
          this._closePool(connection);
          this._error(`executeMysql: ${err}`);
        });
      }
      // CSV FILE EXPORT
      // ***************
      else if (params.csvFileExport) {
        // Settle once the file is written, not when the CSV stream ends.
        const fileStreamWriter = fs
          .createWriteStream(params.csvFileExport)
          .on('finish', () => {
            this.prepareEndOptions(firstRow, rowCounter, resultSetHeader, results);
            this._end();
            this._closePool(connection);
          })
          .on('error', err => {
            this._closePool(connection);
            this._error(`executeMysql - fileStreamWriter: ${err}`);
          });

        const paramsCSV = params.csvOptions || {};
        if (!paramsCSV.hasOwnProperty('headers')) paramsCSV.headers = true;
        const csvStream = csv.format(paramsCSV).on('error', err => {
          this._closePool(connection);
          this._error(`executeMysql - csvStream: ${err}`);
        });

        // STREAMED
        queryStream
          .on('result', row => {
            if (isFirstRow) {
              firstRow = row;
              if (row.constructor.name === 'ResultSetHeader') {
                resultSetHeader = row;
              }
              isFirstRow = false;
            }
            rowCounter++;
          })
          .on('error', err => {
            this._closePool(connection);
            this._error(`executeMysql: ${err}`);
          })
          .stream()
          // The stream re-emits the query error handled above: listen, or it is uncaught.
          .on('error', err => this._error(`executeMysql: ${err}`))
          .pipe(csvStream)
          .pipe(fileStreamWriter);
      }
      // TEXT FILE EXPORT JSON
      // *********************
      else if (params.fileExport) {
        const fileStreamWriter = fs.createWriteStream(params.fileExport);

        fileStreamWriter
          .on('finish', () => {
            this._end();
            this._closePool(connection);
          })
          .on('error', err => {
            this._closePool(connection);
            this._error(`ERROR executeMysql - fileStreamWriter ${err}`);
          });

        // STREAMED
        new JsonStreamStringify(
          queryStream
            .on('result', row => {
              if (isFirstRow) {
                firstRow = row;
                if (row.constructor.name === 'ResultSetHeader') {
                  resultSetHeader = row;
                }
                isFirstRow = false;
              }
              rowCounter++;
            })
            .on('error', err => {
              this._closePool(connection);
              this._error(`ERROR executeMysql - queryStream ${err}`);
            })
            .stream()
        )
          // JsonStreamStringify re-emits the query error handled above: listen, or it is uncaught.
          .on('error', err => this._error(`ERROR executeMysql - queryStream ${err}`))
          .pipe(fileStreamWriter);
      }
      // NO FILE EXPORT - DATA_OUTPUT
      // ****************************
      else {
        queryStream.on('result', row => {
          if (isFirstRow) {
            firstRow = row;
            if (row.constructor.name === 'ResultSetHeader') {
              resultSetHeader = row;
            }
            isFirstRow = false;
          }
          rowCounter++;
          results.push(row);
        });
        queryStream.on('end', _ => {
          this._closePool(connection);
          this.prepareEndOptions(firstRow, rowCounter, resultSetHeader, results);
          this._end();
        });
        queryStream.on('error', err => {
          this._closePool(connection);
          this._error(`executeMysql: ${err}`);
        });
      }
    } catch (err) {
      this._closePool(connection);
      this._error(`executeMysql: ${err}`);
    }
  }

  prepareEndOptions(firstRow, rowCounter, resultSetHeader, results) {
    //STANDARD OUPUT:
    this.endOptions.data_output = results || '';

    //EXTRA DATA OUTPUT:
    this.endOptions.extra_output = {};
    this.endOptions.extra_output.db_countrows = rowCounter;
    if (resultSetHeader) {
      this.endOptions.extra_output.db_fieldCount = resultSetHeader.fieldCount;
      this.endOptions.extra_output.db_affectedRows = resultSetHeader.affectedRows;
      this.endOptions.extra_output.db_changedRows = resultSetHeader.changedRows;
      this.endOptions.extra_output.db_insertId = resultSetHeader.insertId;
      this.endOptions.extra_output.db_warningCount = resultSetHeader.warningCount;
      this.endOptions.extra_output.db_message = resultSetHeader.info;
      this.endOptions.msg_output = resultSetHeader.info || '';
    } else {
      this.endOptions.extra_output.db_firstRow = JSON.stringify(firstRow);
      if (firstRow instanceof Object) {
        const keys = Object.keys(firstRow);
        let keysLength = keys.length;
        while (keysLength--) {
          const key = keys[keysLength];
          this.endOptions.extra_output['db_firstRow_' + key] = firstRow[key];
        }
      }
    }
  }

  generateHeader(row) {
    const columns = [];
    for (let i = 0; i < Object.keys(row).length; i++) {
      columns.push({
        header: Object.keys(row)[i],
        key: Object.keys(row)[i],
        width: 30
      });
    }
    return columns;
  }

  async exec(params) {
    // Runnerty retries a failed process on this same instance: every attempt
    // starts unsettled, or a retry after an error could never end the process.
    this.ended = false;
    this.poolClosed = false;
    this.endOptions = { end: 'end' };
    // MAIN:
    try {
      if (!params.command) {
        if (params.command_file) {
          // Load SQL file:
          try {
            await fsp.access(params.command_file, fs.constants.F_OK | fs.constants.W_OK);
            params.command = await fsp.readFile(params.command_file, 'utf8');
          } catch (err) {
            throw new Error(`Load SQLFile: ${err}`);
          }
        } else {
          this._error('executeMysql dont have command or command_file');
        }
      }
      const query = await this.prepareQuery(params);
      this.endOptions.command_executed = query;

      //SSL
      if (params.ssl) {
        try {
          if (params.ssl.ca) params.ssl.ca = fs.readFileSync(params.ssl.ca);
          if (params.ssl.cert) params.ssl.cert = fs.readFileSync(params.ssl.cert);
          if (params.ssl.key) params.ssl.key = fs.readFileSync(params.ssl.key);
        } catch (error) {
          this._error(`executeMysql reading ssl file/s: ${error}`);
        }
      }

      const poolOptions = {
        host: params.host,
        socketPath: params.socketPath,
        port: params.port,
        ssl: params.ssl,
        user: params.user,
        password: params.password,
        database: params.database,
        multipleStatements: params.multipleStatements || true,
        charset: params.charset,
        timezone: params.timezone,
        insecureAuth: params.insecureAuth,
        debug: params.debug,
        connectTimeout: params.connectTimeout || 60000,
        dateStrings: params.dateStrings || false
      };

      // caching_sha2_password / sha256_password over a connection without TLS or
      // socketPath: since mysql2 3.26 the client no longer fetches the server's RSA
      // public key unless allowed. Passed only when set, so mysql2's defaults apply.
      if (params.allowPublicKeyRetrieval !== undefined) {
        poolOptions.allowPublicKeyRetrieval = params.allowPublicKeyRetrieval;
      }
      if (params.serverPublicKey !== undefined) {
        poolOptions.serverPublicKey = params.serverPublicKey;
      }

      const connection = mysql.createPool(poolOptions);
      this.pool = connection;

      connection.on('error', err => {
        this._error(`executeMysql: ${err}`);
      });

      const result = await this.executeQuery(connection, query, params);
      return result;
    } catch (err) {
      this._error(`executeMysql: ${err}`);
    }
  }

  kill(params, reason, options) {
    // Process timeout: tear down the hung attempt's sockets and ignore its late
    // events, so they cannot settle the process again (exec() resets the flag).
    // mysql2 has no public API to destroy a pool's connections (pool.end() waits
    // for the server), hence `_allConnections`.
    // ponytail: a stale mysql2 query timer of a killed attempt can still fire
    // inside a retry that is still running past that attempt's start + queryTimeout;
    // that is an extra error, never a hang.
    this.ended = true;
    const conns = (this.pool && this.pool._allConnections) || { length: 0 };
    for (let i = 0; i < conns.length; i++) conns.get(i).destroy();
    super.kill(params, reason, options);
  }

  _closePool(pool) {
    // End the pool only once: after a `queryTimeout` error mysql2 still delivers
    // the late result and emits `end` when the server answers, and a second
    // pool.end() throws "Can't add new command when connection is in closed state".
    if (this.poolClosed) return;
    this.poolClosed = true;
    pool.end();
  }

  _error(errMsg) {
    // Settle only once: a hung query recovered via `queryTimeout` can surface an
    // error from both the query stream and the pool-level `error` listener.
    if (this.ended) return;
    this.ended = true;
    this.endOptions.end = 'error';
    this.endOptions.messageLog = errMsg || this.endOptions.messageLog;
    this.endOptions.err_output = errMsg || this.endOptions.err_output;
    this.end(this.endOptions);
  }

  _end() {
    if (!this.ended) this.end(this.endOptions);
    this.ended = true;
  }
}

module.exports = mysqlExecutor;

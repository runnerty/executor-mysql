/* eslint-disable @typescript-eslint/no-explicit-any --
   The rows of a query, and the options of mysql2, exceljs and fast-csv that the plan gives as they are. */
import mysql = require('mysql2');
import Excel = require('exceljs');
import csv = require('fast-csv');
import fs = require('fs');
import path = require('path');
import { JsonStreamStringify } from 'json-stream-stringify';
import { Executor, LITERAL_VALUES } from '@runnerty/module-core';
import type { EndOptions } from '@runnerty/module-core';

const fsp = fs.promises;

/** The params of a process and the config of the executor (see schema.json), interpreted. */
interface MysqlParams {
  /** The query, or the file that has it. */
  command?: string;
  command_file?: string;
  /** Values that the query can read, besides the ones of the process. */
  args?: Record<string, unknown>;

  // The connection:
  host?: string;
  socketPath?: string;
  port?: string | number;
  user?: string;
  password?: string;
  database?: string;
  /** The paths of its `ca`, `cert` and `key` files, and the other options of TLS. */
  ssl?: any;
  multipleStatements?: boolean;
  charset?: string;
  timezone?: string;
  insecureAuth?: boolean;
  /**
   * MySQL 8 (caching_sha2_password) asks for the RSA key of the server to send the password over a connection
   * without TLS. mysql2 does not fetch it unless this is true (whoever is in the middle could give another key).
   */
  allowPublicKeyRetrieval?: boolean;
  /** The path of the file with the RSA public key of the server (PEM): no need to fetch it, nor TLS. */
  serverPublicKey?: string;
  debug?: boolean;
  connectTimeout?: number;
  dateStrings?: boolean;
  /** Milliseconds without an answer after which the query fails. */
  queryTimeout?: number;
  /** The file of a LOAD DATA LOCAL INFILE. */
  localInFile?: string;

  // Where the result is written, instead of being the data of the process:
  xlsxFileExport?: string;
  xlsxSheetName?: string;
  xlsxAuthorName?: string;
  csvFileExport?: string;
  csvOptions?: any;
  fileExport?: string;
}

/** The pool of an execution: what the executor uses of mysql2. */
interface QueryPool {
  query(options: any): any;
  end(): unknown;
}

/**
 * The state of one execution. A retry is another execution of the same executor: it must not find the process
 * as ended, nor the pool as closed, because the previous attempt was.
 */
interface Attempt {
  ended: boolean;
  poolClosed: boolean;
  /** Its connections, once they are created. */
  pool?: QueryPool;
  endOptions: EndOptions & { extra_output?: Record<string, any> };
}

const newAttempt = (): Attempt => ({ ended: false, poolClosed: false, endOptions: { end: 'end' } });

class mysqlExecutor extends Executor<MysqlParams> {
  /** The execution that is running (or the last one). */
  attemptState: Attempt = newAttempt();

  /**
   * The query, interpreted once. `text` is the query as it is written (in the plan, in the config of the executor
   * or in its file), not the `command` that exec receives: that one is already interpreted, and interpreting it
   * again would evaluate what the first time left in it as data (a row of another process that says
   * "@ENV(SECRET)").
   */
  async prepareQuery(text: unknown, args?: Record<string, unknown>): Promise<string> {
    // The args were interpreted with the other params of the process: what they have now are values, not
    // expressions. The query reads them as data.
    const extra: Record<string | symbol, unknown> | false =
      args && typeof args === 'object' ? { ...args, [LITERAL_VALUES]: Object.keys(args) } : false;

    return await this.paramsReplace(text, {
      useExtraValue: extra,
      useProcessValues: true,
      useGlobalValues: true,
      altValueReplace: 'null'
    });
  }

  /** A param as it is written, not interpreted: the one of the process or, when it does not have it, of the config. */
  async written(name: string): Promise<unknown> {
    if (Object.hasOwn(this.process.exec, name)) return this.process.exec[name];
    return (await this.process.loadExecutorConfig())[name];
  }

  async executeQuery(
    connection: QueryPool,
    query: string,
    params: MysqlParams,
    attempt = this.attemptState
  ): Promise<void> {
    const queryOptions: Record<string, any> = {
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
      const localInFile = params.localInFile;
      if (fs.existsSync(localInFile)) {
        queryOptions.infileStreamFactory = () => {
          return fs.createReadStream(localInFile);
        };
      } else {
        throw new Error(`executeMysql - localInFile not exists: ${params.localInFile}`);
      }
    }

    try {
      const queryStream = connection.query(queryOptions);
      const author = 'Runnerty';
      const sheetName = 'Sheet';
      let isFirstRow = true;
      let firstRow: any = {};
      let resultSetHeader: any;
      let rowCounter = 0;
      const results: any[] = [];

      // XLSX FILE EXPORT
      // ****************
      if (params.xlsxFileExport) {
        await fsp.access(path.dirname(params.xlsxFileExport));
        const fileStreamWriter = fs.createWriteStream(params.xlsxFileExport);
        const options = {
          stream: fileStreamWriter,
          useStyles: true,
          useSharedStrings: true
        };
        const workbook = new Excel.stream.xlsx.WorkbookWriter(options);

        const sheet = workbook.addWorksheet(params.xlsxSheetName ? params.xlsxSheetName : sheetName);
        workbook.creator = params.xlsxAuthorName ? params.xlsxAuthorName : author;

        workbook.lastPrinted = new Date();

        queryStream.on('result', (row: any) => {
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
        queryStream.on('end', async () => {
          await workbook.commit();
          this.prepareEndOptions(firstRow, rowCounter, resultSetHeader, results, attempt);
          this._end(attempt);
          this._closePool(connection, attempt);
        });
        queryStream.on('error', (err: unknown) => {
          this._closePool(connection, attempt);
          this._error(`executeMysql: ${err}`, attempt);
        });
      }
      // CSV FILE EXPORT
      // ***************
      else if (params.csvFileExport) {
        await fsp.access(path.dirname(params.csvFileExport));
        const fileStreamWriter = fs.createWriteStream(params.csvFileExport);

        const paramsCSV = params.csvOptions || {};
        if (!Object.hasOwn(paramsCSV, 'headers')) paramsCSV.headers = true;
        const csvStream = csv
          .format(paramsCSV)
          .on('error', err => {
            this._closePool(connection, attempt);
            this._error(`executeMysql - csvStream: ${err}`, attempt);
          })
          .on('end', () => {
            fileStreamWriter.end();
            this.prepareEndOptions(firstRow, rowCounter, resultSetHeader, results, attempt);
            this._end(attempt);
            this._closePool(connection, attempt);
          });

        // STREAMED
        queryStream
          .on('result', (row: any) => {
            if (isFirstRow) {
              firstRow = row;
              if (row.constructor.name === 'ResultSetHeader') {
                resultSetHeader = row;
              }
              isFirstRow = false;
            }
            rowCounter++;
          })
          .on('error', (err: unknown) => {
            this._closePool(connection, attempt);
            this._error(`executeMysql: ${err}`, attempt);
          })
          .stream()
          .pipe(csvStream)
          .pipe(fileStreamWriter);
      }
      // TEXT FILE EXPORT JSON
      // *********************
      else if (params.fileExport) {
        await fsp.access(path.dirname(params.fileExport));
        const fileStreamWriter = fs.createWriteStream(params.fileExport);

        fileStreamWriter
          .on('finish', () => {
            // (as the other exports: how many rows there were, and the connection is released)
            this.prepareEndOptions(firstRow, rowCounter, resultSetHeader, results, attempt);
            this._end(attempt);
            this._closePool(connection, attempt);
          })
          .on('error', err => {
            this._closePool(connection, attempt);
            this._error(`ERROR executeMysql - fileStreamWriter ${err}`, attempt);
          });

        // STREAMED
        new JsonStreamStringify(
          queryStream
            .on('result', (row: any) => {
              if (isFirstRow) {
                firstRow = row;
                if (row.constructor.name === 'ResultSetHeader') {
                  resultSetHeader = row;
                }
                isFirstRow = false;
              }
              rowCounter++;
            })
            .on('error', (err: unknown) => {
              this._closePool(connection, attempt);
              this._error(`ERROR executeMysql - queryStream ${err}`, attempt);
            })
            .stream()
        ).pipe(fileStreamWriter);
      }
      // NO FILE EXPORT - DATA_OUTPUT
      // ****************************
      else {
        queryStream.on('result', (row: any) => {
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
        queryStream.on('end', () => {
          this._closePool(connection, attempt);
          this.prepareEndOptions(firstRow, rowCounter, resultSetHeader, results, attempt);
          this._end(attempt);
        });
        queryStream.on('error', (err: unknown) => {
          this._closePool(connection, attempt);
          this._error(`executeMysql: ${err}`, attempt);
        });
      }
    } catch (err) {
      this._closePool(connection, attempt);
      this._error(`executeMysql: ${err}`, attempt);
    }
  }

  prepareEndOptions(
    firstRow: any,
    rowCounter: number,
    resultSetHeader: any,
    results: any[] | undefined,
    attempt = this.attemptState
  ): void {
    const endOptions = attempt.endOptions;
    //STANDARD OUPUT:
    endOptions.data_output = results || '';

    //EXTRA DATA OUTPUT:
    const extra: Record<string, any> = {};
    endOptions.extra_output = extra;
    extra.db_countrows = rowCounter;
    if (resultSetHeader) {
      extra.db_fieldCount = resultSetHeader.fieldCount;
      extra.db_affectedRows = resultSetHeader.affectedRows;
      extra.db_changedRows = resultSetHeader.changedRows;
      extra.db_insertId = resultSetHeader.insertId;
      extra.db_warningCount = resultSetHeader.warningCount;
      extra.db_message = resultSetHeader.info;
      endOptions.msg_output = resultSetHeader.info || '';
    } else {
      extra.db_firstRow = JSON.stringify(firstRow);
      if (firstRow instanceof Object) {
        const keys = Object.keys(firstRow);
        let keysLength = keys.length;
        while (keysLength--) {
          const key = keys[keysLength];
          extra['db_firstRow_' + key] = (firstRow as Record<string, any>)[key];
        }
      }
    }
  }

  generateHeader(row: Record<string, unknown>): { header: string; key: string; width: number }[] {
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

  override async exec(params: MysqlParams): Promise<void> {
    // Every execution has its own state: a retry starts as the first attempt did.
    const attempt = newAttempt();
    this.attemptState = attempt;

    // MAIN:
    try {
      let text: unknown;
      if (params.command) {
        text = await this.written('command');
      } else if (params.command_file) {
        // Load SQL file:
        try {
          await fsp.access(params.command_file, fs.constants.R_OK);
          text = await fsp.readFile(params.command_file, 'utf8');
        } catch (err) {
          throw new Error(`Load SQLFile: ${err}`, { cause: err });
        }
      } else {
        this._error('executeMysql dont have command or command_file', attempt);
        return;
      }
      const query = await this.prepareQuery(text, params.args);
      attempt.endOptions.command_executed = query;

      //SSL
      if (params.ssl) {
        try {
          if (params.ssl.ca) params.ssl.ca = fs.readFileSync(params.ssl.ca);
          if (params.ssl.cert) params.ssl.cert = fs.readFileSync(params.ssl.cert);
          if (params.ssl.key) params.ssl.key = fs.readFileSync(params.ssl.key);
        } catch (error) {
          this._error(`executeMysql reading ssl file/s: ${error}`, attempt);
          return;
        }
      }
      let serverPublicKey: string | undefined;
      if (params.serverPublicKey) {
        try {
          serverPublicKey = fs.readFileSync(params.serverPublicKey, 'utf8');
        } catch (error) {
          this._error(`executeMysql reading serverPublicKey: ${error}`, attempt);
          return;
        }
      }

      // (killed while the query was being prepared: it is not run)
      if (attempt.ended) return;
      const connection = mysql.createPool({
        host: params.host,
        socketPath: params.socketPath,
        // (the config gives it as a text: node takes both)
        port: params.port as number | undefined,
        ssl: params.ssl,
        user: params.user,
        password: params.password,
        database: params.database,
        multipleStatements: params.multipleStatements || true,
        charset: params.charset,
        timezone: params.timezone,
        insecureAuth: params.insecureAuth,
        allowPublicKeyRetrieval: params.allowPublicKeyRetrieval,
        serverPublicKey,
        debug: params.debug,
        connectTimeout: params.connectTimeout || 60000,
        dateStrings: params.dateStrings || false
      });
      attempt.pool = connection;

      // (not in the types of mysql2: the pool emits the errors of its connections)
      (connection as unknown as NodeJS.EventEmitter).on('error', (err: unknown) => {
        this._error(`executeMysql: ${err}`, attempt);
      });

      await this.executeQuery(connection, query, params, attempt);
    } catch (err) {
      this._error(`executeMysql: ${err}`, attempt);
    }
  }

  /**
   * The process is killed (its timeout, or its chain is stopped): it ends now, and what the query does after that
   * (its rows, its end or its error, when the server answers) does not end it again.
   */
  override kill(params: MysqlParams, reason?: unknown, options?: EndOptions): void | Promise<void> {
    const attempt = this.attemptState;
    attempt.ended = true;
    if (attempt.pool) this._closePool(attempt.pool, attempt);
    return super.kill(params, reason, options);
  }

  _closePool(pool: QueryPool, attempt = this.attemptState): void {
    // End the pool only once: after a `queryTimeout` error mysql2 still delivers
    // the late result and emits `end` when the server answers, and a second
    // pool.end() throws "Can't add new command when connection is in closed state".
    if (attempt.poolClosed) return;
    attempt.poolClosed = true;
    pool.end();
  }

  _error(errMsg?: string, attempt = this.attemptState): void {
    // Settle only once: a hung query recovered via `queryTimeout` can surface an
    // error from both the query stream and the pool-level `error` listener.
    if (attempt.ended) return;
    attempt.ended = true;
    attempt.endOptions.end = 'error';
    attempt.endOptions.messageLog = errMsg || attempt.endOptions.messageLog;
    attempt.endOptions.err_output = errMsg || attempt.endOptions.err_output;
    this.end(attempt.endOptions);
  }

  _end(attempt = this.attemptState): void {
    if (!attempt.ended) this.end(attempt.endOptions);
    attempt.ended = true;
  }
}

// Runnerty loads the class that the module exports: module.exports = mysqlExecutor.
export = mysqlExecutor;

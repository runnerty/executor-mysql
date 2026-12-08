/* eslint-disable @typescript-eslint/no-explicit-any --
   The rows of a query, and the options of mysql2, exceljs and fast-csv that the plan gives as they are. */
import mysql = require('mysql2');
import Excel = require('exceljs');
import csv = require('fast-csv');
import fs = require('fs');
import path = require('path');
import stream = require('stream');
import { JsonStreamStringify } from 'json-stream-stringify';
import { Executor, LITERAL_VALUES } from '@runnerty/module-core';
import type { EndOptions } from '@runnerty/module-core';
import { commitFile, discardFile, discardWhenCommitted, replacedFile, writtenFlags, writtenPath } from './replace-file';
import type { ReplacedFile } from './replace-file';

const fsp = fs.promises;

/** The params of a process and the config of the executor (see schema.json), interpreted. */
interface MysqlParams {
  /** The query, or the file that has it. */
  command?: string;
  command_file?: string;
  /** Values that the query can read, besides the ones of the process. */
  args?: Record<string, unknown>;
  /** The parameters of the query: mysql2 writes each one, escaped, where the query has a `?`. */
  values?: unknown[];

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
  /** Flags of the connection, separated by commas ("-FOUND_ROWS"), or a list of them. */
  flags?: string | string[];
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
  /**
   * Milliseconds that the query can last, its rows included, after which it fails: mysql2 arms its timer once,
   * when the query is sent, and does not restart it when rows arrive (an export that lasts longer fails).
   */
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

/** The connection of an execution and its pool: what the executor uses of mysql2. */
interface QueryConnection {
  query(options: any): any;
  /** Closes it now, without waiting for the query that it runs. */
  destroy(): void;
  /** Its socket. */
  stream?: { destroy(): unknown };
  /** The id of its thread in the server (mysql2 reads it when it connects): the one that a KILL QUERY names. */
  threadId?: number | null;
  /** A connection that is lost (closed or reset by the server, or by whoever is in between) emits it. */
  on(event: 'error', listener: (err: unknown) => void): unknown;
}

interface QueryPool {
  getConnection(callback: (err: unknown, connection: QueryConnection) => void): void;
  end(callback?: (err?: unknown) => void): unknown;
}

/**
 * The state of one execution. A retry is another execution of the same executor: it must not find the process
 * as ended, nor the pool as closed, because the previous attempt was.
 */
interface Attempt {
  ended: boolean;
  poolClosed: boolean;
  /** Its pool, once it is created, and the connection that runs its query. */
  pool?: QueryPool;
  connection?: QueryConnection;
  /** The options of its connection: a kill opens another one with them, to stop the query in the server. */
  connectionOptions?: Record<string, any>;
  /** Its query has been sent and has not ended (in the server, it may be running). */
  querying: boolean;
  /** The file that it is writing, and the streams that write it: an export that is not complete yet. */
  exportFile?: ReplacedFile;
  /** The file of its export, while it is made: a kill waits for it, to remove it. */
  opening?: Promise<ReplacedFile>;
  streams: { destroy(): unknown }[];
  endOptions: EndOptions & { extra_output?: Record<string, any> };
}

const newAttempt = (): Attempt => ({
  ended: false,
  poolClosed: false,
  querying: false,
  streams: [],
  endOptions: { end: 'end' }
});

class mysqlExecutor extends Executor<MysqlParams> {
  /** The execution that is running (or the last one). */
  attemptState: Attempt = newAttempt();
  /**
   * The query is interpreted here, once, with its args (see prepareQuery): module-core gives it as it is written.
   * (Interpreted before, with the values of the process only, a function that needs an arg failed.)
   */
  override rawParams = ['command'];
  /**
   * Milliseconds that a kill, or a query that timed out, waits for the KILL QUERY of the query, its connection
   * included: then the process ends without it (see _killQuery).
   */
  killQueryTimeout = 5000;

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
    connection: QueryConnection,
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

    // The parameters of the query. They are not part of its text: mysql2 writes them where the query has a `?`,
    // escaped for the server (its quotes, its backslashes), whatever they contain.
    if (params.values !== undefined) {
      queryOptions.values = params.values;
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

    // The file of an export is opened before the query is sent: one that cannot be written (its folder, its
    // permissions, a folder with its name) fails the process without running the query.
    const exportFile = params.xlsxFileExport || params.csvFileExport || params.fileExport;
    let output: fs.WriteStream | undefined;
    if (exportFile) {
      output = await this.openExport(exportFile, attempt);
      // (killed while it was opened)
      if (!output) return;
    }

    attempt.querying = true;
    const queryStream = connection.query(queryOptions);
    // (its end, or its error: the server is not running it any more, or the connection is closed after it)
    queryStream.on('end', () => (attempt.querying = false));
    queryStream.on('error', () => (attempt.querying = false));
    let firstRow: any = {};
    let resultSetHeader: any;
    let rowCounter = 0;
    const results: any[] = [];

    queryStream.on('result', (row: any) => {
      if (!rowCounter) {
        firstRow = row;
        if (row.constructor.name === 'ResultSetHeader') {
          resultSetHeader = row;
        }
      }
      rowCounter++;
    });

    // Its errors are heard for as long as the query lives: one that it emits when nobody reads its rows any more
    // (its timeout, after the streams of an export were destroyed) would be an uncaught exception. (A connection
    // that is lost is not one of them: mysql2 tells it to the connection, see exec.)
    let queryError: any;
    queryStream.on('error', (err: unknown) => (queryError ??= err));

    // The end of the query and, with an export, of its file. It ends the process once: what the query does after
    // that (mysql2 emits `end` after an error, and the late answer of a query that had timed out) changes nothing.
    let finished = false;
    const finish = (err?: any): void => {
      if (finished) return;
      finished = true;
      if (err !== undefined) this.discardExport(attempt);
      // An error that the server answered leaves the connection ready to be closed in order. After any other one
      // (the timeout of the query, a file that cannot be written) the query may still be running: the connection
      // is closed without waiting for it.
      const timedOut = err !== undefined && err.code === 'PROTOCOL_SEQUENCE_TIMEOUT';
      const answered = err !== undefined && err === queryError && !err.fatal && !timedOut;
      // The server goes on with a query that timed out, with its locks, after its connection is closed (it does
      // not notice until it writes to it): it is stopped there too, as a kill does, before the process fails.
      const threadId = timedOut && !attempt.poolClosed ? connection.threadId : undefined;
      this._closePool(attempt, err !== undefined && !answered);
      if (attempt.ended) return;
      if (err !== undefined) {
        const fail = (): void => this._error(`executeMysql: ${err}`, attempt);
        if (typeof threadId !== 'number' || !attempt.connectionOptions) return fail();
        // (it never fails and is bounded by killQueryTimeout: the process fails with the timeout, as before)
        void this._killQuery(threadId, attempt.connectionOptions).then(fail, fail);
        return;
      }
      this.prepareEndOptions(firstRow, rowCounter, resultSetHeader, results, attempt);
      // The file of an export is complete: it takes the place of the one there was before the process ends.
      this.commitExport(attempt).then(
        () => this._end(attempt),
        (commitErr: unknown) => {
          this.discardExport(attempt);
          this._error(`executeMysql: ${commitErr}`, attempt);
        }
      );
    };

    // NO FILE EXPORT - DATA_OUTPUT
    // ****************************
    if (!output) {
      queryStream.on('result', (row: any) => results.push(row));
      queryStream.on('error', finish);
      queryStream.on('end', () => finish());
      return;
    }

    // An export ends when its file is complete (not when its last row is read), or with its first error: the one
    // of the query, not the one of a stream that was closed because of it.
    const exported = (err?: unknown): void => finish(err ? (queryError ?? err) : undefined);

    // XLSX FILE EXPORT
    // ****************
    if (params.xlsxFileExport) {
      const xlsx = output;
      const workbook = new Excel.stream.xlsx.WorkbookWriter({
        stream: xlsx,
        useStyles: true,
        useSharedStrings: true
      });
      const sheet = workbook.addWorksheet(params.xlsxSheetName ? params.xlsxSheetName : 'Sheet');
      workbook.creator = params.xlsxAuthorName ? params.xlsxAuthorName : 'Runnerty';
      workbook.lastPrinted = new Date();

      // (exceljs writes to the file by itself: it ends, well or not, when the file does)
      stream.finished(xlsx, exported);
      const fail = (err: unknown): void => void xlsx.destroy(err as Error);

      queryStream.on('result', (row: any) => {
        if (xlsx.destroyed) return;
        if (rowCounter === 1) sheet.columns = this.generateHeader(row);
        sheet.addRow(row).commit();
      });
      queryStream.on('error', fail);
      queryStream.on('end', () => {
        if (queryError === undefined && !xlsx.destroyed) workbook.commit().catch(fail);
      });
    }
    // CSV FILE EXPORT
    // ***************
    else if (params.csvFileExport) {
      const paramsCSV = params.csvOptions || {};
      if (!Object.hasOwn(paramsCSV, 'headers')) paramsCSV.headers = true;
      const rows = queryStream.stream();
      const csvStream = csv.format(paramsCSV);
      attempt.streams.push(rows, csvStream);

      // STREAMED
      stream.pipeline(rows, csvStream, output, exported);
    }
    // TEXT FILE EXPORT JSON
    // *********************
    else {
      const rows = queryStream.stream();
      const jsonStream = new JsonStreamStringify(rows);
      attempt.streams.push(rows, jsonStream);
      // json-stream-stringify only listens to the errors of the rows while it waits for one, and then it emits
      // them a second time: the rows always have who hears their error, and the second one is not uncaught.
      rows.on('error', (err: Error) => jsonStream.destroy(err));
      jsonStream.on('error', () => undefined);

      // STREAMED
      stream.pipeline(jsonStream, output, exported);
    }
  }

  /**
   * Opens the file of an export: a temporary file next to it (see replacedFile), which takes its place when the
   * export is complete. Nothing if the attempt was killed meanwhile.
   * The streams of an export are of its attempt: they are destroyed if it does not end well.
   */
  async openExport(file: string, attempt: Attempt): Promise<fs.WriteStream | undefined> {
    // (a kill waits for it: an isolated executor ends its process as soon as it ends, and its temporary file, made
    // after that, was left)
    const opening = replacedFile(file).then(one => (attempt.exportFile = one));
    attempt.opening = opening;
    let exportFile: ReplacedFile;
    try {
      exportFile = await opening;
    } finally {
      if (attempt.opening === opening) attempt.opening = undefined;
    }
    if (attempt.ended) {
      this.discardExport(attempt);
      return;
    }
    // (a kill meanwhile has removed the temporary file: it is not created again)
    const handle = await fsp.open(writtenPath(exportFile), writtenFlags(exportFile));
    const output = fs.createWriteStream(writtenPath(exportFile), { fd: handle });
    attempt.streams.push(output);
    if (attempt.ended) {
      this.discardExport(attempt);
      return;
    }
    return output;
  }

  /**
   * The export is complete: its file takes the place of the one there was. (Then it is not of the attempt any
   * more: a kill that comes later does not remove it.)
   */
  async commitExport(attempt: Attempt): Promise<void> {
    const output = attempt.exportFile;
    if (!output) return;
    if (!output.inPlace) await commitFile(output);
    if (attempt.exportFile === output) attempt.exportFile = undefined;
  }

  /**
   * An export that did not end well (an error, a kill): its streams are destroyed, so that nothing else is
   * written and its file is closed, and what it wrote is removed: its temporary file, and the file that was there
   * is left as it was. (Written in place, only a regular file that the export created: a pipe, a device or a file
   * that was there are left.)
   */
  discardExport(attempt: Attempt): void {
    for (const one of attempt.streams.splice(0)) one.destroy();
    const output = attempt.exportFile;
    attempt.exportFile = undefined;
    if (!output) return;
    // (a temporary file is of this attempt alone; written in place, a newer attempt writes the same file)
    const err = discardFile(output, this.attemptState === attempt);
    if (err)
      this.logger.log('warn', `executeMysql: the incomplete file of ${output.file} could not be removed: ${err}`);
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
      // (mysql2 calls it warningStatus: it is the number of warnings of the statement)
      extra.db_warningCount = resultSetHeader.warningStatus;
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

      // The folder of an export is checked before a connection is opened, and the query sent.
      const exportFile = params.xlsxFileExport || params.csvFileExport || params.fileExport;
      if (exportFile) await fsp.access(path.dirname(exportFile));

      // (killed while the query was being prepared: it is not run)
      if (attempt.ended) return;
      const connectionOptions: Record<string, any> = {
        host: params.host,
        socketPath: params.socketPath,
        // (the config gives it as a text: node takes both)
        port: params.port as number | undefined,
        ssl: params.ssl,
        user: params.user,
        password: params.password,
        database: params.database,
        // (?? and not ||: false, and 0 for the timeout, are values that the plan can give)
        multipleStatements: params.multipleStatements ?? true,
        flags: params.flags as string[] | undefined,
        // A value of `values` that is an object is written as a text, not as `column = value` pairs, which
        // would let a value change what the query compares.
        stringifyObjects: true,
        charset: params.charset,
        timezone: params.timezone,
        insecureAuth: params.insecureAuth,
        allowPublicKeyRetrieval: params.allowPublicKeyRetrieval,
        serverPublicKey,
        debug: params.debug,
        connectTimeout: params.connectTimeout ?? 60000,
        dateStrings: params.dateStrings || false
      };
      attempt.connectionOptions = connectionOptions;
      const pool: QueryPool = mysql.createPool(connectionOptions);
      attempt.pool = pool;

      // The connection of the attempt, and not one that the pool chooses for the query: it is the one that a
      // kill, or the timeout of the query, closes.
      const connection = await new Promise<QueryConnection>((resolve, reject) => {
        pool.getConnection((err, one) => (err ? reject(err) : resolve(one)));
      });
      // A connection that is lost while the query runs (the server restarts or closes it, a proxy resets it) is
      // told only to the connection: mysql2 does not tell a query that has no callback, which would never end,
      // nor its export. The attempt ends here, for as long as its connection lives (also when it is lost before
      // the query is sent, while the file of an export is opened: the attempt has ended, and the query is not sent).
      connection.on('error', (err: unknown) => {
        this.discardExport(attempt);
        this._closePool(attempt, true);
        this._error(`executeMysql: ${err}`, attempt);
      });
      // (killed while it connected: the query is not sent)
      if (attempt.ended) return this._destroy(connection);
      attempt.connection = connection;

      await this.executeQuery(connection, query, params, attempt);
    } catch (err) {
      // (nothing that fails here has sent the query: the connection, if there is one, is closed in order)
      this.discardExport(attempt);
      this._closePool(attempt);
      this._error(`executeMysql: ${err}`, attempt);
    }
  }

  /**
   * The process is killed (its timeout, or its chain is stopped): it ends now. Its connection is closed without
   * waiting for the query, which would go on next to the one of a retry, and what it was writing to a file is
   * discarded. What the query does after that (its rows, its end or its error) does not end the process again.
   * The server does not notice that the connection was closed until it writes to it: a query that is running is
   * stopped there too (see _killQuery) before the process ends.
   */
  override async kill(params: MysqlParams, reason?: unknown, options?: EndOptions): Promise<void> {
    const attempt = this.attemptState;
    // (read before the connection is closed: a query that ended, or that was never sent, has nothing to stop)
    const threadId = attempt.querying && !attempt.poolClosed ? attempt.connection?.threadId : undefined;
    attempt.ended = true;
    // (its export file is being made: once it is, so that it is removed)
    if (attempt.opening) await attempt.opening.catch(() => undefined);
    const ending = await this.waitForCommit(attempt, reason, options);
    this.discardExport(attempt);
    this._closePool(attempt, true);
    if (typeof threadId === 'number' && attempt.connectionOptions) {
      await this._killQuery(threadId, attempt.connectionOptions);
    }
    return super.kill(params, reason, ending);
  }

  /**
   * For a kill: a copy of the export over its file that has started (see commitFile) is not stopped, and the kill
   * waits for it: an isolated executor ends its process as soon as the kill ends, which left the file cut and the
   * temporary file, with the complete one, with nothing naming it. Gives the options of the end of the kill, with
   * the error of a copy that cut the file (it names the complete one).
   */
  async waitForCommit(attempt: Attempt, reason: unknown, options?: EndOptions): Promise<EndOptions | undefined> {
    const output = attempt.exportFile;
    if (!output?.copying) return options;
    const warn = (message: string): void => {
      this.logger.log('warn', `executeMysql: killed: ${message}`);
    };
    await discardWhenCommitted(output, warn);
    if (!output.cut) return options;
    warn(output.cut.message);
    return { ...options, err_output: `${this.processId} - killed: ${reason}. ${output.cut.message}` };
  }

  /**
   * Stops the query of a thread in the server, with KILL QUERY: a long SELECT, an UPDATE that waits for a lock or
   * a SLEEP would go on there (with its locks) after its connection was closed, next to the query of a retry or of
   * the next execution. For a kill, and for a query that reached its queryTimeout. It is sent over a short
   * connection of its own, with the options of the one of the query (the same user, TLS and key of the server;
   * allowPublicKeyRetrieval as the plan gives it), and it never fails the kill or the end of the process: an error,
   * or no answer in killQueryTimeout, is a warning in the log, and the process ends as it would have.
   */
  async _killQuery(threadId: number, options: Record<string, any>): Promise<void> {
    const limit = this.killQueryTimeout;
    const command = `KILL QUERY ${threadId}`;
    await new Promise<void>(resolve => {
      let connection: any;
      let settled = false;
      const done = (err?: any): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        // (1094, unknown thread: the server had already ended it, which is what the kill asks for)
        if (err && err.errno !== 1094) {
          this.logger.log('warn', `executeMysql: ${command} (to stop the query in the server) failed: ${err}`);
        }
        if (connection) {
          if (err) this._destroy(connection);
          else connection.end(() => undefined);
        }
        resolve();
      };
      const timer = setTimeout(() => done(new Error(`no answer in ${limit} ms`)), limit);
      try {
        connection = mysql.createConnection({
          ...options,
          // (a connectTimeout of the plan that is shorter is kept: 0, no limit, is not)
          connectTimeout: options.connectTimeout ? Math.min(options.connectTimeout, limit) : limit
        });
        // (it is heard for as long as the connection lives: an error after the kill is not uncaught)
        connection.on('error', done);
        connection.query(command, (err: unknown) => done(err ?? undefined));
      } catch (err) {
        done(err);
      }
    });
  }

  /**
   * Releases the connection of an attempt, once. `abort`: its query may still be running, and the connection is
   * closed without waiting for it.
   */
  _closePool(attempt = this.attemptState, abort = false): void {
    // End the pool only once: after a `queryTimeout` error mysql2 still delivers
    // the late result and emits `end` when the server answers, and a second
    // pool.end() throws "Can't add new command when connection is in closed state".
    if (attempt.poolClosed) return;
    attempt.poolClosed = true;
    // pool.end() closes in order: mysql2 sends the QUIT after the answer of the query that is running. Until
    // then the connection stays open, the rows keep arriving and the server goes on with the query.
    if (abort && attempt.connection) this._destroy(attempt.connection);
    // (with a callback: without one, mysql2 throws the error of closing a connection)
    attempt.pool?.end(err => {
      if (err) this.logger.log('warn', `executeMysql: closing the connection: ${err}`);
    });
  }

  /** Closes a connection now. mysql2 only ends its side of the socket: the server could still send its rows. */
  _destroy(connection: QueryConnection): void {
    connection.destroy();
    connection.stream?.destroy();
  }

  _error(errMsg?: string, attempt = this.attemptState): void {
    // Settle only once: the query, its export and its connection can each report an error of the same attempt
    // (a connection that is lost also ends the streams of its export).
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

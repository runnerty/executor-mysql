import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import mysql = require('mysql2');
import { LITERAL_VALUES } from '@runnerty/module-core';
import type { ExecutorProcess } from '@runnerty/module-core';
import MysqlExecutor = require('../src/index');
import { fakeServer, sendError, sendRows, sendSomeRows } from './fake-server';
import type { FakeServer } from './fake-server';

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));
const until = async (condition: () => boolean, ms = 3000): Promise<void> => {
  const limit = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > limit) throw new Error('timed out waiting');
    await sleep(5);
  }
};
/** How a process ended or, if it has not after `ms`, that it hangs. */
const within = (settled: Promise<string>, ms = 2000): Promise<string> =>
  new Promise(resolve => {
    const timer = setTimeout(() => resolve('still running'), ms);
    settled.then(how => {
      clearTimeout(timer);
      resolve(how);
    });
  });

// What nobody handles ends runnerty (or restarts it, with --supervise): no test may leave one.
const unhandled: string[] = [];
process.on('uncaughtException', err => unhandled.push(`uncaughtException: ${err}`));
process.on('unhandledRejection', err => unhandled.push(`unhandledRejection: ${err}`));

// What a query of mysql2 does, without a server: it emits its rows (or an error) and can be read as a stream.
class FakeQuery extends EventEmitter {
  constructor(outcome: { rows?: unknown[]; error?: Error }) {
    super();
    // (a moment later, as the answer of a server: who asks has put its listeners by then)
    setTimeout(() => {
      if (outcome.error) return this.emit('error', outcome.error);
      for (const row of outcome.rows || []) this.emit('result', row);
      this.emit('end');
    }, 15);
  }

  // As mysql2 does: the stream is fed by the rows as they arrive.
  stream(): Readable {
    const stream = new Readable({ objectMode: true, read() {} });
    this.on('result', row => stream.push(row));
    this.on('error', err => stream.destroy(err as Error));
    this.on('end', () => stream.push(null));
    return stream;
  }
}

// A pool whose end() throws on a second call, like mysql2 does
// ("Can't add new command when connection is in closed state"). It gives one connection, which runs the query, or
// the error of connecting (`connectError`).
class FakePool extends EventEmitter {
  ends = 0;
  /** How many times its connection was destroyed (closed without waiting for the query). */
  destroys = 0;
  queries: any[] = [];
  queryStream: EventEmitter | undefined;
  /** Its connection: a connection that is lost emits its error there, not on the query (as in mysql2). */
  connection: EventEmitter | undefined;

  constructor(
    private readonly outcome?: { rows?: unknown[]; error?: Error },
    private readonly connectError?: Error
  ) {
    super();
  }

  getConnection(callback: (err: Error | null, connection?: unknown) => void): void {
    if (this.connectError) return process.nextTick(() => callback(this.connectError as Error));
    this.connection = Object.assign(new EventEmitter(), {
      // (the id of its thread in the server, which mysql2 reads when it connects: the one that a KILL QUERY names)
      threadId: 42,
      query: (options: unknown) => this.query(options),
      destroy: () => this.destroys++
    });
    process.nextTick(() => callback(null, this.connection));
  }

  query(options: unknown): EventEmitter {
    this.queries.push(options);
    this.queryStream = this.outcome ? new FakeQuery(this.outcome) : new EventEmitter();
    return this.queryStream;
  }

  end(): void {
    if (++this.ends > 1) throw new Error("Can't add new command when connection is in closed state");
  }
}

// The short connection that a kill opens to send its KILL QUERY: it answers at once, and says what it was asked.
interface KillConnection {
  options: Record<string, unknown>;
  queries: string[];
  ended: boolean;
  destroyed: boolean;
}
function fakeKillConnection(options: Record<string, unknown>, kills: KillConnection[]): unknown {
  const kill: KillConnection = { options, queries: [], ended: false, destroyed: false };
  kills.push(kill);
  return Object.assign(new EventEmitter(), {
    query: (sql: string, callback: (err: Error | null) => void) => {
      kill.queries.push(sql);
      process.nextTick(() => callback(null));
    },
    end: () => (kill.ended = true),
    destroy: () => (kill.destroyed = true)
  });
}

const createPool = mysql.createPool;
const createConnection = mysql.createConnection;
const cleanups: (() => unknown)[] = [];
const tmpFiles: string[] = [];
const tmpFile = (name: string): string => {
  const file = path.join(os.tmpdir(), `runnerty-mysql-test-${process.pid}-${name}`);
  tmpFiles.push(file);
  return file;
};

afterEach(async () => {
  (mysql as any).createPool = createPool;
  (mysql as any).createConnection = createConnection;
  for (const file of tmpFiles.splice(0)) fs.rmSync(file, { force: true });
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  assert.deepEqual(unhandled.splice(0), []);
});

// Drives the executor the way runnerty does: execMain(resolve, reject). `pools`: the pool of each attempt
// (none: the real pool of mysql2).
function run(
  exec: Record<string, unknown>,
  pools: FakePool[],
  over: Partial<ExecutorProcess> = {},
  config: Record<string, unknown> = {}
) {
  const state = { ended: 0, errored: 0, retried: 0 };
  const created: FakePool[] = [];
  /** What mysql2 was asked for, for each pool. */
  const options: Record<string, unknown>[] = [];
  /** The connections that a kill opened to stop the query in the server. */
  const kills: KillConnection[] = [];
  if (pools.length) {
    (mysql as any).createPool = (given: Record<string, unknown>) => {
      const pool = pools[created.length] || pools[pools.length - 1];
      created.push(pool);
      options.push(given);
      return pool;
    };
    (mysql as any).createConnection = (given: Record<string, unknown>) => fakeKillConnection(given, kills);
  }
  const proc: ExecutorProcess = {
    id: 'P',
    name: 'P',
    uId: 'P_uid',
    exec: { id: 'mysql_default', ...exec },
    values: () => ({ WHO: 'ana' }),
    loadExecutorConfig: () =>
      Promise.resolve({ id: 'mysql_default', type: '@runnerty-executor-mysql', host: 'db', ...config }),
    end: async () => {
      state.ended++;
    },
    error: async () => {
      state.errored++;
    },
    retry: () => {
      state.retried++;
    },
    time_out: () => {},
    ...over
  };
  const executor = new MysqlExecutor({
    logger: { log: () => {} },
    checkExecutorParams: () => {},
    runtime: {},
    process: proc
  });
  const settled = new Promise<string>(resolve => {
    executor.execMain(
      () => resolve('resolved'),
      () => resolve('rejected')
    );
  });
  return { executor, process: proc, state, settled, created, options, kills };
}

describe('queries', () => {
  test('the rows are the data of the process, with the values of the first one', async () => {
    const pool = new FakePool({
      rows: [
        { id: 1, name: 'ana' },
        { id: 2, name: 'luis' }
      ]
    });
    const { process: proc, state, settled } = run({ command: 'SELECT * FROM users WHERE name <> @GVQ(WHO)' }, [pool]);
    assert.equal(await settled, 'resolved');
    assert.deepEqual(state, { ended: 1, errored: 0, retried: 0 });
    assert.deepEqual(JSON.parse(String(proc.data_output)), [
      { id: 1, name: 'ana' },
      { id: 2, name: 'luis' }
    ]);
    assert.equal(proc.extra_output?.PROCESS_EXEC_DB_COUNTROWS, 2);
    assert.equal(proc.extra_output?.PROCESS_EXEC_DB_FIRSTROW_NAME, 'ana');
    // The query was interpreted with the values of the process, and its connection released:
    assert.equal(pool.queries[0].sql, "SELECT * FROM users WHERE name <> 'ana'");
    assert.equal(proc.command_executed, "SELECT * FROM users WHERE name <> 'ana'");
    assert.equal(pool.ends, 1);
  });

  test('a query that changes rows gives what it changed', async () => {
    class ResultSetHeader {
      fieldCount = 0;
      affectedRows = 3;
      changedRows = 2;
      insertId = 7;
      warningStatus = 0;
      info = 'Rows matched: 3  Changed: 2  Warnings: 0';
    }
    const pool = new FakePool({ rows: [new ResultSetHeader()] });
    const { process: proc, settled } = run({ command: 'UPDATE users SET active = 1' }, [pool]);
    assert.equal(await settled, 'resolved');
    assert.equal(proc.extra_output?.PROCESS_EXEC_DB_AFFECTEDROWS, 3);
    assert.equal(proc.extra_output?.PROCESS_EXEC_DB_CHANGEDROWS, 2);
    assert.equal(proc.extra_output?.PROCESS_EXEC_DB_INSERTID, 7);
    assert.equal(proc.msg_output, 'Rows matched: 3  Changed: 2  Warnings: 0');
  });

  test('the query can be in a file, also one that cannot be written', async () => {
    const file = tmpFile('query.sql');
    fs.writeFileSync(file, 'SELECT 1 AS one', { mode: 0o444 });
    const pool = new FakePool({ rows: [{ one: 1 }] });
    const { settled } = run({ command_file: file }, [pool]);
    assert.equal(await settled, 'resolved');
    assert.equal(pool.queries[0].sql, 'SELECT 1 AS one');
  });

  test('the timeout of the query is given to mysql2', async () => {
    const pool = new FakePool({ rows: [] });
    const { settled } = run({ command: 'SELECT 1', queryTimeout: 1500 }, [pool]);
    assert.equal(await settled, 'resolved');
    assert.equal(pool.queries[0].timeout, 1500);
  });
});

// What comes from outside the plan (a row of another process, a value given when the chain is started) is data:
// runnerty lists its names in LITERAL_VALUES. Such a value reaches the query as it is, whatever it contains.
describe('the query is interpreted once', () => {
  const data = (values: Record<string, unknown>) => ({
    values: () => ({ WHO: 'ana', ...values, [LITERAL_VALUES]: Object.keys(values) })
  });

  test('a value that is data reaches an inline query as it is written', async () => {
    process.env.RUNNERTY_TEST_SECRET = 's3cr3t';
    const pool = new FakePool({ rows: [] });
    const { settled } = run(
      { command: 'SELECT * FROM users WHERE name = @GVQ(ROW_NAME) OR id = @GV(ROW_ID)' },
      [pool],
      data({ ROW_NAME: "o'brien @ENV(RUNNERTY_TEST_SECRET)", ROW_ID: '1 /* @GV(WHO) */' })
    );
    assert.equal(await settled, 'resolved');
    assert.equal(
      pool.queries[0].sql,
      "SELECT * FROM users WHERE name = 'o'brien @ENV(RUNNERTY_TEST_SECRET)' OR id = 1 /* @GV(WHO) */"
    );
  });

  test('the args reach an inline query, over the values of the process', async () => {
    const pool = new FakePool({ rows: [] });
    const { settled } = run(
      { command: 'SELECT * FROM users WHERE name = @GVQ(WHO) AND id = @GV(ID)', args: { WHO: 'luis', ID: 7 } },
      [pool]
    );
    assert.equal(await settled, 'resolved');
    assert.equal(pool.queries[0].sql, "SELECT * FROM users WHERE name = 'luis' AND id = 7");
  });

  // (the params were interpreted before the args were known: the function failed without its value)
  test('a function of an inline query that needs an arg has it', async () => {
    const pool = new FakePool({ rows: [] });
    const { settled } = run({ command: 'SELECT @NUMBER(@GV(ID)) AS id', args: { ID: '7' } }, [pool]);
    assert.equal(await settled, 'resolved');
    assert.equal(pool.queries[0].sql, 'SELECT 7 AS id');
  });

  test('an arg that takes its value from data is data, in an inline query and in a file', async () => {
    process.env.RUNNERTY_TEST_SECRET = 's3cr3t';
    const file = tmpFile('args.sql');
    fs.writeFileSync(file, 'SELECT * FROM users WHERE name = @GVQ(NAME)');
    const args = { NAME: '@GV(ROW_NAME)' };
    const row = data({ ROW_NAME: 'x @ENV(RUNNERTY_TEST_SECRET)' });

    const inline = new FakePool({ rows: [] });
    const first = run({ command: 'SELECT * FROM users WHERE name = @GVQ(NAME)', args }, [inline], row);
    assert.equal(await first.settled, 'resolved');
    assert.equal(inline.queries[0].sql, "SELECT * FROM users WHERE name = 'x @ENV(RUNNERTY_TEST_SECRET)'");

    const fromFile = new FakePool({ rows: [] });
    const second = run({ command_file: file, args }, [fromFile], row);
    assert.equal(await second.settled, 'resolved');
    assert.equal(fromFile.queries[0].sql, "SELECT * FROM users WHERE name = 'x @ENV(RUNNERTY_TEST_SECRET)'");
  });

  test('a query written in the config of the executor is interpreted with the values of the process', async () => {
    const pool = new FakePool({ rows: [] });
    const { settled } = run({ args: { ID: 7 } }, [pool], data({ ROW_NAME: '@GV(WHO)' }), {
      command: 'SELECT @GVQ(WHO), @GVQ(ROW_NAME), @GV(ID)'
    });
    assert.equal(await settled, 'resolved');
    assert.equal(pool.queries[0].sql, "SELECT 'ana', '@GV(WHO)', 7");
  });
});

// `values`: the parameters of the query. mysql2 writes each one where the query has a `?`, escaped: the way to
// give a query what comes from outside the plan.
describe('values of the query', () => {
  const data = (values: Record<string, unknown>) => ({
    values: () => ({ ...values, [LITERAL_VALUES]: Object.keys(values) })
  });

  test('they are given to mysql2 with the query, which is not changed', async () => {
    const pool = new FakePool({ rows: [] });
    const { process: proc, settled } = run(
      { command: 'SELECT * FROM users WHERE name = ? AND id = ?', values: ['@GV(ROW_NAME)', 7] },
      [pool],
      data({ ROW_NAME: "o'brien @GV(ROW_NAME)" })
    );
    assert.equal(await settled, 'resolved');
    assert.equal(pool.queries[0].sql, 'SELECT * FROM users WHERE name = ? AND id = ?');
    assert.deepEqual(pool.queries[0].values, ["o'brien @GV(ROW_NAME)", 7]);
    assert.equal(proc.command_executed, 'SELECT * FROM users WHERE name = ? AND id = ?');
  });

  test('without values, the query has none (a ? is not a parameter)', async () => {
    const pool = new FakePool({ rows: [] });
    const { settled } = run({ command: "SELECT '?'" }, [pool]);
    assert.equal(await settled, 'resolved');
    assert.equal('values' in pool.queries[0], false);
  });

  test('the server receives them escaped (real client of mysql2)', async () => {
    const server = await fakeServer(connection => sendRows(connection, ['id'], [['1']]));
    cleanups.push(() => server.close());
    const { settled } = run(
      {
        command: "SELECT * FROM users WHERE name = ? AND id IN (?) AND note <> '?' AND filter = ?",
        values: ['@GV(ROW_NAME)', [1, 2], { admin: 1 }]
      },
      [],
      data({ ROW_NAME: "o'brien\\' OR 1=1 -- " }),
      { host: '127.0.0.1', port: server.port, user: 'u', password: 'p' }
    );
    assert.equal(await within(settled), 'resolved');
    assert.deepEqual(server.queries, [
      "SELECT * FROM users WHERE name = 'o\\'brien\\\\\\' OR 1=1 -- ' AND id IN (1, 2) AND note <> '?' AND filter = '[object Object]'"
    ]);
  });
});

describe('errors', () => {
  test('a connection that cannot be opened ends the process with its error, once', async () => {
    const pool = new FakePool(undefined, new Error('connect ECONNREFUSED 127.0.0.1:3306'));
    const { process: proc, state, settled } = run({ command: 'SELECT 1' }, [pool]);
    assert.equal(await settled, 'rejected');
    await sleep(20);
    assert.deepEqual(state, { ended: 0, errored: 1, retried: 0 });
    assert.match(String(proc.err_output), /executeMysql: Error: connect ECONNREFUSED/);
    assert.equal(pool.ends, 1);
  });

  test('without a query, the process fails and no connection is opened', async () => {
    const { process: proc, state, settled, created } = run({}, [new FakePool({ rows: [] })]);
    assert.equal(await settled, 'rejected');
    await sleep(20);
    assert.deepEqual(state, { ended: 0, errored: 1, retried: 0 });
    assert.match(String(proc.err_output), /dont have command or command_file/);
    assert.equal(created.length, 0);
  });

  // After a `queryTimeout` error, mysql2 still delivers the late result and emits
  // `end` once the server answers: the pool must be ended only once.
  test('late end after a query timeout error ends the pool once and settles once', async () => {
    const pool = new FakePool();
    const { state, settled, kills } = run({ command: 'SELECT SLEEP(10)', queryTimeout: 1000 }, [pool]);
    while (!pool.queryStream) await sleep(5);
    const queryStream = pool.queryStream as EventEmitter;

    queryStream.emit(
      'error',
      Object.assign(new Error('Query inactivity timeout'), { code: 'PROTOCOL_SEQUENCE_TIMEOUT' })
    );
    queryStream.emit('result', { 'SLEEP(10)': 0 });
    assert.doesNotThrow(() => queryStream.emit('end'));

    assert.equal(await settled, 'rejected');
    await sleep(20);
    assert.equal(pool.ends, 1);
    // (the query is still running: its connection is closed, not left to wait for it, and the server is asked to
    // stop it)
    assert.equal(pool.destroys, 1);
    assert.deepEqual(
      kills.map(kill => kill.queries),
      [['KILL QUERY 42']]
    );
    assert.deepEqual(state, { ended: 0, errored: 1, retried: 0 });
  });

  test('after an error of the server the connection is closed in order, not destroyed', async () => {
    const pool = new FakePool({ error: Object.assign(new Error("Table 'db.nope' doesn't exist"), { errno: 1146 }) });
    const { settled } = run({ command: 'SELECT * FROM nope' }, [pool]);
    assert.equal(await settled, 'rejected');
    assert.equal(pool.ends, 1);
    assert.equal(pool.destroys, 0);
  });
});

describe('connection', () => {
  // MySQL 8 (caching_sha2_password) without TLS: mysql2 3.26 does not fetch the key of the server unless it is
  // allowed, or given. Without these params a plan could not connect to it.
  test('allowPublicKeyRetrieval and the key of the server (a file) are given to mysql2', async () => {
    const keyFile = tmpFile('server.pem');
    fs.writeFileSync(keyFile, '-----BEGIN PUBLIC KEY-----\nabc\n-----END PUBLIC KEY-----\n');
    const pool = new FakePool({ rows: [{ one: 1 }] });
    const { settled } = run({ command: 'SELECT 1 AS one', allowPublicKeyRetrieval: true, serverPublicKey: keyFile }, [
      pool
    ]);
    let options: Record<string, unknown> = {};
    const fake = (mysql as any).createPool;
    (mysql as any).createPool = (given: Record<string, unknown>) => {
      options = given;
      return fake();
    };
    assert.equal(await settled, 'resolved');
    assert.equal(options.allowPublicKeyRetrieval, true);
    assert.match(String(options.serverPublicKey), /BEGIN PUBLIC KEY/);
  });

  test('by default: several statements in a query, and 60 s to connect', async () => {
    const { settled, options } = run({ command: 'SELECT 1' }, [new FakePool({ rows: [] })]);
    assert.equal(await settled, 'resolved');
    assert.equal(options[0].multipleStatements, true);
    assert.equal(options[0].connectTimeout, 60000);
    assert.equal(options[0].flags, undefined);
  });

  // (false and 0 are values: `|| default` replaced them with the default)
  test('multipleStatements can be turned off, connectTimeout can be 0 (no limit), and flags are given', async () => {
    const { settled, options } = run({ command: 'SELECT 1' }, [new FakePool({ rows: [] })], undefined, {
      multipleStatements: false,
      connectTimeout: 0,
      port: 3307,
      flags: '-FOUND_ROWS'
    });
    assert.equal(await settled, 'resolved');
    assert.equal(options[0].multipleStatements, false);
    assert.equal(options[0].connectTimeout, 0);
    assert.equal(options[0].port, 3307);
    assert.equal(options[0].flags, '-FOUND_ROWS');
  });

  test('a key file that cannot be read fails the process, without connecting', async () => {
    const pool = new FakePool({ rows: [] });
    const { state, settled, created } = run({ command: 'SELECT 1', serverPublicKey: '/nonexistent/server.pem' }, [
      pool
    ]);
    assert.equal(await settled, 'rejected');
    assert.equal(created.length, 0);
    assert.deepEqual(state, { ended: 0, errored: 1, retried: 0 });
  });
});

/** What the executor writes to the log with the level `warn`, from now on. */
function warnings(executor: InstanceType<typeof MysqlExecutor>): string[] {
  const logged: string[] = [];
  executor.logger = {
    log: (level: string, ...args: unknown[]) => void (level === 'warn' && logged.push(args.join(' ')))
  } as any;
  return logged;
}

describe('kill', () => {
  // A timeout (action "end", the default) kills the process: when the query answers later, it must not end it again.
  test('a killed process ends once, and what its query does late is ignored', async () => {
    const pool = new FakePool();
    const { executor, state, settled } = run({ command: 'SELECT SLEEP(10)' }, [pool]);
    while (!pool.queryStream) await sleep(5);
    const queryStream = pool.queryStream as EventEmitter;

    await executor.killMain('timeout', { end: 'end' });
    assert.equal(await settled, 'resolved');
    assert.equal(pool.ends, 1);
    assert.equal(pool.destroys, 1);

    queryStream.emit('result', { 'SLEEP(10)': 0 });
    queryStream.emit('end');
    pool.connection?.emit('error', new Error('Connection lost: The server closed the connection.'));
    await sleep(20);
    assert.equal(pool.ends, 1);
    assert.deepEqual(state, { ended: 1, errored: 0, retried: 0 });
  });

  // (a kill discards the file of an export that is not complete: not the one of a process that had ended)
  test('a process killed after it ended keeps the file that it exported', async () => {
    const file = tmpFile('ended.csv');
    const pool = new FakePool({ rows: [{ id: 1 }] });
    const { executor, state, settled } = run({ command: 'SELECT 1 AS id', csvFileExport: file }, [pool]);
    assert.equal(await settled, 'resolved');
    await executor.killMain('chain stopped', { end: 'end' });
    await sleep(20);
    assert.equal(fs.readFileSync(file, 'utf8'), 'id\n1');
    assert.deepEqual(state, { ended: 1, errored: 0, retried: 0 });
    assert.equal(pool.destroys, 0);
  });

  // An isolated executor ends its process as soon as the kill ends: the temporary file of an export that was being
  // opened was made after the kill, and left next to the file.
  test('a process killed while its export file is opened leaves no temporary file when the kill ends', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runnerty-mysql-opening-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'rows.csv');
    fs.writeFileSync(file, 'the last good export');
    // (the temporary file is made, and its owner is given slowly)
    const chown = fs.promises.chown;
    cleanups.push(() => (fs.promises.chown = chown));
    let chowning = false;
    fs.promises.chown = (async (...args: Parameters<typeof chown>) => {
      chowning = true;
      await sleep(150);
      return chown(...args);
    }) as typeof chown;
    const pool = new FakePool({ rows: [{ id: 1 }] });
    const { executor, settled } = run({ command: 'SELECT 1 AS id', csvFileExport: file }, [pool]);
    await until(() => chowning);
    await executor.killMain('timeout', { end: 'error' });
    assert.deepEqual(fs.readdirSync(dir), ['rows.csv']);
    assert.equal(await settled, 'rejected');
    assert.equal(fs.readFileSync(file, 'utf8'), 'the last good export');
  });

  // An isolated executor ends its process as soon as the kill ends: a kill while the export was being written over
  // its file (a file of another user, or one that cannot be replaced: another file system, a file mounted alone in a
  // container) left the file cut, and the temporary file, with the complete one, with nothing naming it.
  test('a kill while the export is written over its file ends the process when the copy has ended', async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'runnerty-mysql-copy-')));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'rows.csv');
    fs.writeFileSync(file, 'the last good export');
    const rename = fs.promises.rename;
    const open = fs.promises.open;
    cleanups.push(() => {
      fs.promises.rename = rename;
      fs.promises.open = open;
    });
    // (the temporary file cannot take its place, and it is copied over it slowly: the kill comes in the middle)
    fs.promises.rename = (async (from: fs.PathLike, to: fs.PathLike) => {
      if (String(to) === file) throw Object.assign(new Error('EXDEV: cross-device link'), { code: 'EXDEV' });
      return rename(from, to);
    }) as typeof rename;
    let killed: Promise<void> | undefined;
    // (the kill of the process, once it is running)
    const kill: { main?: () => Promise<void> } = {};
    fs.promises.open = (async (target: fs.PathLike, flags?: string | number, mode?: fs.Mode) => {
      const handle = await open(target, flags, mode);
      if (String(target) === file && flags !== 'r') {
        const write = handle.write.bind(handle) as any;
        (handle as any).write = async (buffer: Buffer, offset: number, length: number, position: number) => {
          killed ??= kill.main?.();
          await sleep(5);
          return write(buffer, offset, Math.min(length, 100), position);
        };
      }
      return handle;
    }) as typeof open;
    const rows = Array.from({ length: 200 }, (_, id) => ({ id }));
    // (what an isolated executor leaves: the file when the process ends)
    let atTheEnd: string[] = [];
    const ended = async (): Promise<void> => {
      atTheEnd = [fs.readFileSync(file, 'utf8'), ...fs.readdirSync(dir)];
    };
    const ran = run({ command: 'SELECT id FROM t', csvFileExport: file }, [new FakePool({ rows })], {
      end: ended,
      error: ended
    });
    kill.main = () => ran.executor.killMain('timeout', { end: 'error' });
    assert.equal(await ran.settled, 'rejected');
    await killed;
    const csv = fs.readFileSync(file, 'utf8');
    assert.equal(csv.split('\n').length, rows.length + 1);
    assert.deepEqual(atTheEnd, [csv, 'rows.csv']);
  });

  test('killed while the query is prepared, no connection is opened', async () => {
    const pool = new FakePool({ rows: [] });
    const { executor, state, settled, created } = run({ command: 'SELECT 1' }, [pool]);
    // (before exec reaches createPool: the params are still being interpreted)
    await executor.killMain('timeout', { end: 'error' });
    assert.equal(await settled, 'rejected');
    await sleep(40);
    assert.equal(created.length, 0);
    assert.deepEqual(state, { ended: 0, errored: 1, retried: 0 });
  });
});

// The server does not notice that a connection was closed until it writes to it: a query that is not sending
// rows (a long SELECT, an UPDATE that waits for a lock, a SLEEP) went on, with its locks, next to the retry.
describe('kill: the query is stopped in the server', () => {
  test('a kill during the query sends KILL QUERY with its thread, over a connection with the same options', async () => {
    const pool = new FakePool();
    const keyFile = tmpFile('kill-server.pem');
    fs.writeFileSync(keyFile, '-----BEGIN PUBLIC KEY-----\nabc\n-----END PUBLIC KEY-----\n');
    const { executor, state, settled, options, kills } = run({ command: 'SELECT SLEEP(60)' }, [pool], undefined, {
      user: 'u',
      password: 'p',
      port: 3307,
      database: 'd',
      serverPublicKey: keyFile
    });
    while (!pool.queryStream) await sleep(5);

    await executor.killMain('timeout', { end: 'error' });
    assert.equal(await settled, 'rejected');
    assert.deepEqual(state, { ended: 0, errored: 1, retried: 0 });
    // The connection of the query is closed at once, as before, and the server is asked to stop its query:
    assert.equal(pool.destroys, 1);
    assert.equal(kills.length, 1);
    assert.deepEqual(kills[0].queries, ['KILL QUERY 42']);
    assert.equal(kills[0].ended, true);
    // The same options (allowPublicKeyRetrieval as it was: false unless the plan says so), and a short timeout to
    // connect:
    assert.match(String(kills[0].options.serverPublicKey), /BEGIN PUBLIC KEY/);
    assert.equal(kills[0].options.allowPublicKeyRetrieval, undefined);
    assert.deepEqual(kills[0].options, { ...options[0], connectTimeout: 5000 });
  });

  test('a connectTimeout shorter than 5 s is the one of the KILL QUERY too', async () => {
    const pool = new FakePool();
    const { executor, settled, kills } = run({ command: 'SELECT SLEEP(60)' }, [pool], undefined, {
      connectTimeout: 2000
    });
    while (!pool.queryStream) await sleep(5);
    await executor.killMain('timeout', { end: 'error' });
    assert.equal(await settled, 'rejected');
    assert.equal(kills[0].options.connectTimeout, 2000);
  });

  test('nothing is sent when no query runs: before it is sent, or after it ended', async () => {
    const before = run({ command: 'SELECT 1' }, [new FakePool({ rows: [] })]);
    await before.executor.killMain('timeout', { end: 'error' });
    assert.equal(await before.settled, 'rejected');

    const after = run({ command: 'SELECT 1' }, [new FakePool({ rows: [{ one: 1 }] })]);
    assert.equal(await after.settled, 'resolved');
    await after.executor.killMain('chain stopped', { end: 'end' });

    // (a query that failed by itself)
    const failed = new FakePool({ error: Object.assign(new Error("Table 'db.nope' doesn't exist"), { errno: 1146 }) });
    const third = run({ command: 'SELECT * FROM nope' }, [failed]);
    assert.equal(await third.settled, 'rejected');
    await third.executor.killMain('chain stopped', { end: 'end' });

    await sleep(30);
    assert.deepEqual([before.kills, after.kills, third.kills], [[], [], []]);
  });

  test('a KILL QUERY that cannot be sent is a warning, and the kill ends', async () => {
    const pool = new FakePool();
    const { executor, state, settled } = run({ command: 'SELECT SLEEP(60)' }, [pool]);
    while (!pool.queryStream) await sleep(5);
    const logged = warnings(executor);
    (mysql as any).createConnection = () => {
      throw new Error('cannot create it');
    };
    await executor.killMain('timeout', { end: 'error' });
    assert.equal(await within(settled, 500), 'rejected');
    assert.deepEqual(state, { ended: 0, errored: 1, retried: 0 });
    assert.equal(pool.destroys, 1);
    assert.equal(logged.filter(line => /KILL QUERY 42/.test(line) && /cannot create it/.test(line)).length, 1);
  });

  test('a connection that fails to connect, or that never answers, does not hold the kill', async () => {
    for (const how of ['error', 'silence']) {
      const pool = new FakePool();
      const { executor, state, settled } = run({ command: 'SELECT SLEEP(60)' }, [pool]);
      executor.killQueryTimeout = 200;
      while (!pool.queryStream) await sleep(5);
      const logged = warnings(executor);
      let destroyed = 0;
      (mysql as any).createConnection = () => {
        const connection = Object.assign(new EventEmitter(), {
          // (it never answers)
          query: () => {},
          end: () => {},
          destroy: () => destroyed++
        });
        if (how === 'error') {
          setTimeout(() => connection.emit('error', new Error('connect ECONNREFUSED 127.0.0.1:3306')), 20);
        }
        return connection;
      };
      const started = Date.now();
      await executor.killMain('timeout', { end: 'error' });
      const took = Date.now() - started;
      assert.equal(await within(settled, 500), 'rejected');
      assert.ok(took < 1000, `the kill took ${took} ms`);
      assert.deepEqual(state, { ended: 0, errored: 1, retried: 0 });
      assert.equal(destroyed, 1);
      const expected = how === 'error' ? /ECONNREFUSED/ : /no answer in 200 ms/;
      assert.equal(logged.filter(line => /KILL QUERY 42/.test(line) && expected.test(line)).length, 1, how);
    }
  });
});

describe('retries', () => {
  test('a retry runs the query again, and can end well', async () => {
    const failing = new FakePool(undefined, new Error('connect ECONNREFUSED 127.0.0.1:3306'));
    const working = new FakePool({ rows: [{ one: 1 }] });
    const {
      process: proc,
      state,
      settled,
      created
    } = run({ command: 'SELECT 1 AS one' }, [failing, working], { retries: 2, retry_delay: '30ms' });
    assert.equal(await settled, 'resolved');
    assert.deepEqual(state, { ended: 1, errored: 1, retried: 1 });
    assert.equal(created.length, 2);
    assert.deepEqual(JSON.parse(String(proc.data_output)), [{ one: 1 }]);
    // Every attempt released its own connection:
    assert.equal(failing.ends, 1);
    assert.equal(working.ends, 1);
  });

  test('when every attempt fails, the process fails after the last one', async () => {
    const failing = (): FakePool => new FakePool(undefined, new Error('connect ECONNREFUSED 127.0.0.1:3306'));
    const { state, settled, created } = run({ command: 'SELECT 1' }, [failing(), failing(), failing()], {
      retries: 2,
      retry_delay: '20ms'
    });
    assert.equal(await settled, 'rejected');
    assert.equal(created.length, 3);
    assert.equal(state.retried, 2);
    assert.equal(state.ended, 0);
  });

  test('what a previous attempt does late does not end the next one', async () => {
    const hung = new FakePool();
    const working = new FakePool();
    const { state, settled, created } = run({ command: 'SELECT 1' }, [hung, working], {
      retries: 1,
      retry_delay: '20ms'
    });
    while (!hung.queryStream) await sleep(5);
    const first = hung.queryStream as EventEmitter;
    first.emit('error', new Error('Query inactivity timeout'));
    while (created.length < 2 || !working.queryStream) await sleep(5);

    // The first query answers at last: it is not the one that the process is waiting for.
    first.emit('result', { late: true });
    first.emit('end');
    await sleep(30);
    assert.equal(state.ended, 0);

    const second = working.queryStream as EventEmitter;
    second.emit('result', { one: 1 });
    second.emit('end');
    assert.equal(await settled, 'resolved');
    assert.equal(state.ended, 1);
  });
});

describe('exports to a file', () => {
  const rows = [
    { id: 1, name: 'ana' },
    { id: 2, name: 'luis' }
  ];

  test('JSON: the rows are written, counted, and the connection released', async () => {
    const file = tmpFile('rows.json');
    const pool = new FakePool({ rows });
    const { process: proc, settled } = run({ command: 'SELECT * FROM users', fileExport: file }, [pool]);
    assert.equal(await settled, 'resolved');
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), rows);
    assert.equal(proc.extra_output?.PROCESS_EXEC_DB_COUNTROWS, 2);
    assert.equal(pool.ends, 1);
  });

  test('CSV: the rows are written with their header', async () => {
    const file = tmpFile('rows.csv');
    const pool = new FakePool({ rows });
    const { process: proc, settled } = run({ command: 'SELECT * FROM users', csvFileExport: file }, [pool]);
    assert.equal(await settled, 'resolved');
    await sleep(20);
    assert.equal(fs.readFileSync(file, 'utf8'), 'id,name\n1,ana\n2,luis');
    assert.equal(proc.extra_output?.PROCESS_EXEC_DB_COUNTROWS, 2);
    assert.equal(pool.ends, 1);
  });

  test('XLSX: a workbook is written', async () => {
    const file = tmpFile('rows.xlsx');
    const pool = new FakePool({ rows });
    const { process: proc, settled } = run({ command: 'SELECT * FROM users', xlsxFileExport: file }, [pool]);
    assert.equal(await settled, 'resolved');
    // (a zip file: it starts with PK)
    assert.equal(fs.readFileSync(file).subarray(0, 2).toString(), 'PK');
    assert.equal(proc.extra_output?.PROCESS_EXEC_DB_COUNTROWS, 2);
    assert.equal(pool.ends, 1);
  });

  test('a folder that does not exist fails the process', async () => {
    const pool = new FakePool({ rows });
    const {
      process: proc,
      settled,
      created
    } = run({ command: 'SELECT 1', fileExport: path.join(os.tmpdir(), 'runnerty-not-there', 'rows.json') }, [pool]);
    assert.equal(await settled, 'rejected');
    assert.match(String(proc.err_output), /ENOENT/);
    assert.equal(created.length, 0);
  });
});

// With the real client of mysql2 against a fake server: what a fake pool cannot show.
describe('exports to a file, with the client of mysql2', () => {
  const start = async (answer: Parameters<typeof fakeServer>[0]): Promise<FakeServer> => {
    const server = await fakeServer(answer);
    cleanups.push(() => server.close());
    return server;
  };
  const runWith = (server: FakeServer, exec: Record<string, unknown>, over: Partial<ExecutorProcess> = {}) =>
    run(exec, [], over, { host: '127.0.0.1', port: server.port, user: 'u', password: 'p' });
  const tmpDir = (): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runnerty-mysql-test-'));
    cleanups.push(() => {
      fs.chmodSync(dir, 0o755);
      fs.rmSync(dir, { recursive: true, force: true });
    });
    return dir;
  };
  const kinds = [
    ['CSV', 'csvFileExport'],
    ['JSON', 'fileExport'],
    ['XLSX', 'xlsxFileExport']
  ];

  for (const [kind, param] of kinds) {
    test(`${kind}: a query that fails ends the process with its error, once, and leaves no file`, async () => {
      const server = await start(connection => sendError(connection, "Table 'db.nope' doesn't exist"));
      const file = path.join(tmpDir(), 'rows.out');
      const { process: proc, state, settled } = runWith(server, { command: 'SELECT * FROM nope', [param]: file });
      assert.equal(await within(settled), 'rejected');
      await until(() => server.open === 0);
      await sleep(50);
      assert.deepEqual(state, { ended: 0, errored: 1, retried: 0 });
      assert.match(String(proc.err_output), /executeMysql: Error: Table 'db.nope' doesn't exist/);
      assert.equal(fs.existsSync(file), false);
    });

    test(`${kind}: a file that cannot be opened fails the process, and the query is not sent`, async () => {
      const server = await start(connection => sendRows(connection, ['id'], [['1']]));
      const dir = tmpDir();
      // A folder where nothing can be written, and a folder where the file should be.
      const readOnly = path.join(dir, 'read-only');
      fs.mkdirSync(readOnly, { mode: 0o555 });
      for (const [file, error] of [
        [path.join(readOnly, 'rows.out'), /EACCES/],
        [dir, /EISDIR/]
      ] as const) {
        const { process: proc, state, settled } = runWith(server, { command: 'DELETE FROM users', [param]: file });
        assert.equal(await within(settled), 'rejected');
        assert.match(String(proc.err_output), error);
        assert.deepEqual(state, { ended: 0, errored: 1, retried: 0 });
      }
      await until(() => server.open === 0);
      assert.deepEqual(server.queries, []);
      assert.equal(fs.existsSync(dir), true);
    });

    test(`${kind}: a query that fails leaves the file of the last export as it was, and no temporary file`, async () => {
      const server = await start(connection => sendError(connection, "Table 'db.nope' doesn't exist"));
      const dir = tmpDir();
      const file = path.join(dir, 'rows.out');
      fs.writeFileSync(file, 'the last good export');
      const { state, settled } = runWith(server, { command: 'SELECT * FROM nope', [param]: file });
      assert.equal(await within(settled), 'rejected');
      await sleep(50);
      assert.deepEqual(state, { ended: 0, errored: 1, retried: 0 });
      assert.equal(fs.readFileSync(file, 'utf8'), 'the last good export');
      assert.deepEqual(fs.readdirSync(dir), ['rows.out']);
    });

    test(`${kind}: a new export replaces the file, with its permissions, and leaves no temporary file`, async () => {
      const server = await start(connection => sendRows(connection, ['id'], [['1']]));
      const dir = tmpDir();
      const file = path.join(dir, 'rows.out');
      fs.writeFileSync(file, 'the last export, which was longer than the new one');
      fs.chmodSync(file, 0o640);
      const { state, settled } = runWith(server, { command: 'SELECT id FROM t', [param]: file });
      assert.equal(await within(settled), 'resolved');
      assert.deepEqual(state, { ended: 1, errored: 0, retried: 0 });
      assert.doesNotMatch(fs.readFileSync(file, 'latin1'), /the last export/);
      assert.equal(fs.statSync(file).mode & 0o777, 0o640);
      assert.deepEqual(fs.readdirSync(dir), ['rows.out']);
    });

    test(`${kind}: the file is complete when the process ends`, async () => {
      const rows: string[][] = [];
      for (let i = 0; i < 20000; i++) rows.push([String(i), `name-${i}`, 'x'.repeat(40)]);
      const server = await start(connection => sendRows(connection, ['id', 'name', 'pad'], rows));
      const file = path.join(tmpDir(), 'rows.out');
      let sizeAtEnd = -1;
      const { process: proc, settled } = runWith(
        server,
        { command: 'SELECT * FROM big', [param]: file },
        {
          end: async () => {
            sizeAtEnd = fs.statSync(file).size;
          }
        }
      );
      assert.equal(await within(settled, 20000), 'resolved');
      await sleep(100);
      assert.equal(sizeAtEnd, fs.statSync(file).size);
      assert.equal(proc.extra_output?.PROCESS_EXEC_DB_COUNTROWS, 20000);
      if (kind === 'CSV') assert.equal(fs.readFileSync(file, 'utf8').split('\n').length, 20001);
      if (kind === 'JSON') assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).length, 20000);
    });
  }

  test('a folder that does not exist: no connection is opened, and the query is not sent', async () => {
    const server = await start(connection => sendRows(connection, ['id'], [['1']]));
    const { process: proc, settled } = runWith(server, {
      command: 'DELETE FROM users',
      csvFileExport: path.join(os.tmpdir(), 'runnerty-not-there', 'rows.csv')
    });
    assert.equal(await within(settled), 'rejected');
    assert.match(String(proc.err_output), /ENOENT/);
    await sleep(100);
    assert.equal(server.total, 0);
    assert.deepEqual(server.queries, []);
  });
});

// A kill, or the timeout of the query, must stop the query: pool.end() waits for it (mysql2 sends its QUIT after
// the answer), so the connection stayed open and a retry ran next to the query that was still running.
describe('kill and queryTimeout, with the client of mysql2', () => {
  const start = async (answer: Parameters<typeof fakeServer>[0], greetAfter = 0): Promise<FakeServer> => {
    const server = await fakeServer(answer, greetAfter);
    cleanups.push(() => server.close());
    return server;
  };
  const runWith = (server: FakeServer, exec: Record<string, unknown>, over: Partial<ExecutorProcess> = {}) =>
    run(exec, [], over, { host: '127.0.0.1', port: server.port, user: 'u', password: 'p' });

  test('a killed process closes its connection at once, without waiting for its query', async () => {
    // The server answers after 1.5 s.
    const server = await start(connection => setTimeout(() => sendRows(connection, ['id'], [['1']]), 1500));
    const { executor, state, settled } = runWith(server, { command: 'UPDATE slow SET x = x + 1' });
    await until(() => server.queries.length === 1);
    await executor.killMain('timeout', { end: 'error' });
    assert.equal(await within(settled), 'rejected');
    await until(() => server.open === 0, 500);
    await sleep(1600);
    assert.deepEqual(state, { ended: 0, errored: 1, retried: 0 });
  });

  test('a query that times out (queryTimeout) fails the process, closes its connection and is stopped in the server', async () => {
    // The server never answers the query; it answers the KILL QUERY.
    const server = await start((connection, sql) => {
      if (!sql.startsWith('KILL QUERY')) return;
      connection.sequenceId = 1;
      connection.writeOk();
      connection.sequenceId = 0;
    });
    const { executor, process: proc, state, settled } = runWith(server, { command: 'SELECT never', queryTimeout: 200 });
    const logged = warnings(executor);
    assert.equal(await within(settled), 'rejected');
    assert.match(String(proc.err_output), /Query inactivity timeout/);
    // (the connection of the query was the first one of the server: its thread is 1)
    assert.deepEqual(server.queries, ['SELECT never', 'KILL QUERY 1']);
    await until(() => server.open === 0, 500);
    assert.deepEqual(state, { ended: 0, errored: 1, retried: 0 });
    assert.deepEqual(
      logged.filter(line => /KILL QUERY/.test(line)),
      []
    );
  });

  test('a server that does not answer the KILL QUERY of a queryTimeout does not hold the end', async () => {
    // The server answers nothing.
    const server = await start(() => {});
    const { executor, process: proc, state, settled } = runWith(server, { command: 'SELECT never', queryTimeout: 200 });
    executor.killQueryTimeout = 300;
    const logged = warnings(executor);
    const started = Date.now();
    assert.equal(await within(settled), 'rejected');
    const took = Date.now() - started;
    assert.ok(took < 1500, `it ended after ${took} ms`);
    assert.match(String(proc.err_output), /Query inactivity timeout/);
    assert.deepEqual(state, { ended: 0, errored: 1, retried: 0 });
    assert.equal(logged.filter(line => /KILL QUERY 1/.test(line) && /no answer in 300 ms/.test(line)).length, 1);
    await until(() => server.open === 0, 1000);
  });

  test('a process killed while it connects does not send its query', async () => {
    // (the server greets its clients after 300 ms: until then, the process is connecting)
    const server = await start(connection => sendRows(connection, ['id'], [['1']]), 300);
    const { executor, state, settled } = runWith(server, { command: 'DELETE FROM users' });
    await until(() => server.total === 1);
    await executor.killMain('timeout', { end: 'error' });
    assert.equal(await within(settled), 'rejected');
    await until(() => server.open === 0, 1000);
    await sleep(50);
    assert.deepEqual(server.queries, []);
    assert.deepEqual(state, { ended: 0, errored: 1, retried: 0 });
  });

  test('a killed process stops its query in the server: KILL QUERY with the thread of its connection', async () => {
    // The query is never answered; the KILL QUERY is.
    const server = await start((connection, sql) => {
      if (!sql.startsWith('KILL QUERY')) return;
      connection.sequenceId = 1;
      connection.writeOk();
      connection.sequenceId = 0;
    });
    const { executor, state, settled } = runWith(server, { command: 'SELECT SLEEP(60)' });
    const logged = warnings(executor);
    await until(() => server.queries.length === 1);
    await executor.killMain('timeout', { end: 'error' });
    assert.equal(await within(settled), 'rejected');
    // (the connection of the query was the first one of the server: its thread is 1)
    assert.deepEqual(server.queries, ['SELECT SLEEP(60)', 'KILL QUERY 1']);
    assert.equal(server.total, 2);
    await until(() => server.open === 0, 1000);
    assert.deepEqual(state, { ended: 0, errored: 1, retried: 0 });
    assert.deepEqual(
      logged.filter(line => /KILL QUERY/.test(line)),
      []
    );
  });

  test('a process killed after its query ended sends nothing', async () => {
    const server = await start(connection => sendRows(connection, ['id'], [['1']]));
    const { executor, settled } = runWith(server, { command: 'SELECT 1 AS id' });
    assert.equal(await within(settled), 'resolved');
    await executor.killMain('chain stopped', { end: 'end' });
    await sleep(100);
    assert.deepEqual(server.queries, ['SELECT 1 AS id']);
    assert.equal(server.total, 1);
  });

  test('a KILL QUERY that the server refuses is a warning, and the kill ends', async () => {
    const server = await start((connection, sql) => {
      if (sql.startsWith('KILL QUERY')) sendError(connection, 'You are not owner of thread 1', 1095);
    });
    const { executor, state, settled } = runWith(server, { command: 'UPDATE t SET x = 1' });
    const logged = warnings(executor);
    await until(() => server.queries.length === 1);
    await executor.killMain('timeout', { end: 'error' });
    assert.equal(await within(settled), 'rejected');
    assert.deepEqual(state, { ended: 0, errored: 1, retried: 0 });
    assert.equal(logged.filter(line => /KILL QUERY 1/.test(line) && /not owner of thread/.test(line)).length, 1);
    await until(() => server.open === 0, 1000);
  });

  test('a thread that the server has already ended is not a warning', async () => {
    const server = await start((connection, sql) => {
      if (sql.startsWith('KILL QUERY')) sendError(connection, 'Unknown thread id: 1', 1094);
    });
    const { executor, settled } = runWith(server, { command: 'SELECT SLEEP(60)' });
    const logged = warnings(executor);
    await until(() => server.queries.length === 1);
    await executor.killMain('timeout', { end: 'error' });
    assert.equal(await within(settled), 'rejected');
    assert.deepEqual(
      logged.filter(line => /KILL QUERY/.test(line)),
      []
    );
    await until(() => server.open === 0, 1000);
  });

  test('a server that does not answer the KILL QUERY does not hold the kill', async () => {
    const server = await start(() => {});
    const { executor, settled } = runWith(server, { command: 'SELECT SLEEP(60)' });
    executor.killQueryTimeout = 300;
    const logged = warnings(executor);
    await until(() => server.queries.length === 1);
    const started = Date.now();
    await executor.killMain('timeout', { end: 'error' });
    assert.ok(Date.now() - started < 1500);
    assert.equal(await within(settled), 'rejected');
    assert.equal(logged.filter(line => /KILL QUERY 1/.test(line) && /no answer in 300 ms/.test(line)).length, 1);
    // (its connection is closed too)
    await until(() => server.open === 0, 1000);
  });

  test('a killed export leaves the file of the last export as it was, and no temporary file', async () => {
    const server = await start((connection, sql) => {
      if (sql.startsWith('KILL QUERY')) {
        connection.sequenceId = 1;
        connection.writeOk();
        connection.sequenceId = 0;
        return;
      }
      // (some rows, and the rest never comes)
      sendSomeRows(connection, ['id'], [['1'], ['2']]);
    });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runnerty-mysql-test-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'rows.csv');
    fs.writeFileSync(file, 'the last good export');
    const { executor, state, settled } = runWith(server, { command: 'SELECT id FROM t', csvFileExport: file });
    await until(() => fs.readdirSync(dir).length === 2);
    await sleep(100);
    await executor.killMain('timeout', { end: 'error' });
    assert.equal(await within(settled), 'rejected');
    assert.deepEqual(state, { ended: 0, errored: 1, retried: 0 });
    assert.equal(fs.readFileSync(file, 'utf8'), 'the last good export');
    assert.deepEqual(fs.readdirSync(dir), ['rows.csv']);
    await until(() => server.open === 0, 1000);
  });

  test('the export of a killed attempt does not write over the file of its retry', async () => {
    // The first query answers after 800 ms, when its process has been killed (300 ms) and retried.
    let asked = 0;
    const server = await start((connection, sql) => {
      // (the KILL QUERY of the kill, over a connection of its own: the server can only answer it)
      if (sql.startsWith('KILL QUERY')) {
        connection.sequenceId = 1;
        connection.writeOk();
        connection.sequenceId = 0;
        return;
      }
      const late = ++asked === 1;
      const rows = late ? [['1', 'from the killed attempt, which must not be written']] : [['1', 'retry']];
      setTimeout(
        () => {
          // (the connection of the killed attempt may be closed)
          if (!connection.stream.destroyed) sendRows(connection, ['id', 'v'], rows);
        },
        late ? 800 : 50
      );
    });
    const file = tmpFile('killed.csv');
    const { executor, state, settled } = runWith(
      server,
      { command: 'SELECT id, v FROM t', csvFileExport: file },
      { retries: 1, retry_delay: '50ms' }
    );
    await sleep(300);
    await executor.killMain('timeout', { end: 'error' });
    // (killed: its file, which had nothing, is not left)
    assert.equal(fs.existsSync(file), false);
    assert.equal(await within(settled), 'resolved');
    assert.deepEqual(state, { ended: 1, errored: 1, retried: 1 });
    assert.equal(fs.readFileSync(file, 'utf8'), 'id,v\n1,retry');
    await sleep(900);
    assert.equal(fs.readFileSync(file, 'utf8'), 'id,v\n1,retry');
    // The query of the killed attempt was not left running next to the one of the retry: its connection was closed,
    // and the server was asked to stop it (a third connection, for the KILL QUERY).
    assert.equal(server.total, 3);
    assert.deepEqual(server.queries, ['SELECT id, v FROM t', 'KILL QUERY 1', 'SELECT id, v FROM t']);
    await until(() => server.open === 0, 1000);
  });
});

// The server closes or resets the connection while the query runs (a restart, a failover, KILL CONNECTION, the idle
// timeout of a proxy): mysql2 does not tell a query that has no callback, only its connection. The process waited
// for its query for ever, and an export kept its incomplete file open.
describe('a connection lost while the query runs, with the client of mysql2', () => {
  const lost = {
    // The server closes the connection (FIN) before it answers.
    'closed before the answer': (connection: any): void => void setTimeout(() => connection.stream.end(), 50),
    // The server resets the connection (RST) after it sent some rows.
    'reset after some rows': (connection: any): void => {
      sendSomeRows(
        connection,
        ['id', 'name'],
        [
          ['1', 'ana'],
          ['2', 'luis']
        ]
      );
      setTimeout(() => connection.stream.resetAndDestroy(), 50);
    }
  };
  const kinds = [
    ['data', undefined],
    ['CSV', 'csvFileExport'],
    ['JSON', 'fileExport'],
    ['XLSX', 'xlsxFileExport']
  ] as const;

  for (const [how, answer] of Object.entries(lost)) {
    for (const [kind, param] of kinds) {
      test(`${kind}, connection ${how}: the process fails once, and leaves no file open or written`, async () => {
        const server = await fakeServer(answer);
        cleanups.push(() => server.close());
        const file = tmpFile(`lost.${kind}`);
        const exec: Record<string, unknown> = { command: 'SELECT id, name FROM users' };
        if (param) exec[param] = file;
        const {
          executor,
          process: proc,
          state,
          settled
        } = run(exec, [], undefined, {
          host: '127.0.0.1',
          port: server.port,
          user: 'u',
          password: 'p'
        });
        // (the file of the export, to see that it is closed)
        let output: fs.WriteStream | undefined;
        const openExport = executor.openExport.bind(executor);
        executor.openExport = async (...args) => (output = await openExport(...args));

        assert.equal(await within(settled), 'rejected');
        await sleep(50);
        assert.deepEqual(state, { ended: 0, errored: 1, retried: 0 });
        assert.match(String(proc.err_output), /executeMysql: Error: (Connection lost|read ECONNRESET)/);
        assert.equal(fs.existsSync(file), false);
        if (param) assert.equal(output?.closed, true);
        assert.equal(server.open, 0);
      });
    }
  }
});

// What a query that changes rows gives, as mysql2 reads it from the answer of the server.
describe('outputs, with the client of mysql2', () => {
  test('a query that changes rows gives what it changed, and its warnings', async () => {
    const server = await fakeServer(connection => {
      connection.sequenceId = 1;
      connection.writeOk({ affectedRows: 3, insertId: 7, warningCount: 2, message: 'Records: 3  Warnings: 2' });
      connection.sequenceId = 0;
    });
    cleanups.push(() => server.close());
    const { process: proc, settled } = run({ command: 'INSERT INTO users SELECT * FROM old' }, [], undefined, {
      host: '127.0.0.1',
      port: server.port,
      user: 'u',
      password: 'p'
    });
    assert.equal(await within(settled), 'resolved');
    assert.equal(proc.extra_output?.PROCESS_EXEC_DB_AFFECTEDROWS, 3);
    assert.equal(proc.extra_output?.PROCESS_EXEC_DB_INSERTID, 7);
    assert.equal(proc.extra_output?.PROCESS_EXEC_DB_WARNINGCOUNT, 2);
  });
});

describe('the time of a kill', () => {
  test('the cancelGrace that package.json declares covers the KILL QUERY of a kill', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8'));
    const grace = /^(\d+)s$/.exec(pkg.runnerty?.cancelGrace);
    assert.ok(grace, `"runnerty": { "cancelGrace" } is not a number of seconds: ${pkg.runnerty?.cancelGrace}`);
    const executor = new MysqlExecutor({
      logger: { log: () => {} },
      checkExecutorParams: () => {},
      runtime: {},
      process: { exec: {}, loadExecutorConfig: async () => ({}) } as unknown as ExecutorProcess
    });
    // (and a margin, for the end of the process and the message that tells it)
    assert.ok(Number(grace[1]) * 1000 >= executor.killQueryTimeout + 2000);
  });
});

describe('the sample of runnerty add', () => {
  // This module and executor-sqlserver both had ./sql/test.sql, and wrote ./my_excel.xlsx, ./my_csv.csv and ./my_json.json:
  // the second one that was added kept the query of the first (the one of the other engine), and its sample wrote
  // over the files of the other.
  test('its files have the name of the module: the ones of another module are not theirs', () => {
    const scaffold = path.join(__dirname, '..', '..', 'scaffold');
    const plan = JSON.parse(fs.readFileSync(path.join(scaffold, 'plan.json'), 'utf8'));
    const files: string[] = [];
    for (const one of plan.chains[0].processes) {
      for (const key of ['command_file', 'xlsxFileExport', 'csvFileExport', 'fileExport']) {
        if (one.exec[key]) files.push(one.exec[key]);
      }
    }
    assert.equal(files.length, 4);
    for (const file of files) assert.match(path.basename(file), /^mysql_/, file);
    assert.deepEqual(fs.readdirSync(path.join(scaffold, 'assets', 'sql')), ['mysql_test.sql']);
    assert.ok(files.includes('./sql/mysql_test.sql'));
  });
});

'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const MysqlExecutor = require('../index.js');

function createExecutor() {
  const executor = new MysqlExecutor({
    logger: { log: () => {} },
    checkExecutorParams: () => {},
    runtime: {},
    process: { id: 'TEST', name: 'Test', uId: 'test-uid', exec: {}, values: () => ({}) }
  });
  executor.settles = [];
  executor.end = options => executor.settles.push(options.end);
  return executor;
}

// Fake pool whose end() throws on a second call, like mysql2 does
// ("Can't add new command when connection is in closed state").
function createPool() {
  const pool = { queryStream: new EventEmitter(), ends: 0 };
  pool.query = () => pool.queryStream;
  pool.end = () => {
    if (++pool.ends > 1) throw new Error("Can't add new command when connection is in closed state");
  };
  return pool;
}

// After a `queryTimeout` error, mysql2 still delivers the late result and emits
// `end` once the server answers: the pool must be ended only once.
test('late end after a query timeout error ends the pool once and settles once', async () => {
  const executor = createExecutor();
  const pool = createPool();
  await executor.executeQuery(pool, 'SELECT SLEEP(10)', { queryTimeout: 1000 });

  pool.queryStream.emit('error', new Error('Query inactivity timeout'));
  pool.queryStream.emit('result', { 'SLEEP(10)': 0 });
  assert.doesNotThrow(() => pool.queryStream.emit('end'));

  assert.strictEqual(pool.ends, 1);
  assert.deepStrictEqual(executor.settles, ['error']);
});

// Calls exec() with mysql2's createPool stubbed and returns the pool options it got.
async function poolOptionsFor(params) {
  const mysql = require('mysql2');
  const realCreatePool = mysql.createPool;
  let options;
  mysql.createPool = opts => {
    options = opts;
    const pool = createPool();
    pool.on = () => pool;
    return pool;
  };
  try {
    await createExecutor().exec({ command: 'SELECT 1', ...params });
  } finally {
    mysql.createPool = realCreatePool;
  }
  return options;
}

test('allowPublicKeyRetrieval and serverPublicKey reach the pool only when set', async () => {
  const unset = await poolOptionsFor({});
  assert.ok(!('allowPublicKeyRetrieval' in unset));
  assert.ok(!('serverPublicKey' in unset));

  const pem = '-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PUBLIC KEY-----\n';
  const set = await poolOptionsFor({ allowPublicKeyRetrieval: true, serverPublicKey: pem });
  assert.strictEqual(set.allowPublicKeyRetrieval, true);
  assert.strictEqual(set.serverPublicKey, pem);
});

// Fake pool whose query answers on the next turn of the event loop, like a fast
// server, with a `stream()` that behaves like mysql2's.
function createAnsweringPool(rows) {
  const pool = createPool();
  pool.query = () => {
    const query = new EventEmitter();
    query.stream = () => {
      const stream = new Readable({ objectMode: true, read() {} });
      query.on('result', row => stream.push(row));
      query.on('end', () => stream.push(null));
      query.on('error', err => stream.destroy(err));
      return stream;
    };
    setImmediate(() => {
      for (const row of rows) query.emit('result', row);
      query.emit('end');
    });
    return query;
  };
  return pool;
}

// Resolves with the executor's end status, or 'hang' if it never settles.
function settle(params) {
  const executor = createExecutor();
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve('hang'), 1000);
    executor.end = options => {
      clearTimeout(timer);
      resolve(options.end);
    };
    executor.executeQuery(createAnsweringPool([{ id: 1, name: 'uno' }]), 'SELECT 1', params);
  });
}

const exportDir = fs.mkdtempSync(path.join(os.tmpdir(), 'executor-mysql-test-'));
test.after(() => fs.rmSync(exportDir, { recursive: true, force: true }));

// A slow file system resolves the directory check after the query has answered:
// the listeners must already be attached by then, or the process never ends.
for (const exportParam of ['csvFileExport', 'xlsxFileExport', 'fileExport']) {
  test(`${exportParam} ends when the query answers before the directory check resolves`, async () => {
    const access = fs.promises.access;
    fs.promises.access = async (...args) => {
      await new Promise(resolve => setTimeout(resolve, 50));
      return access(...args);
    };
    try {
      const file = path.join(exportDir, `slow-${exportParam}`);
      assert.strictEqual(await settle({ [exportParam]: file }), 'end');
      // Settled once the file is written, not just when the CSV stream ended.
      if (exportParam === 'csvFileExport') assert.strictEqual(fs.readFileSync(file, 'utf8'), 'id,name\n1,uno');
    } finally {
      fs.promises.access = access;
    }
  });
}

// The export path is a directory: the file stream fails to open, and that must
// end the process with an error instead of leaving it hanging.
for (const exportParam of ['csvFileExport', 'xlsxFileExport', 'fileExport']) {
  test(`${exportParam} ends with an error when the export file cannot be written`, async () => {
    assert.strictEqual(await settle({ [exportParam]: exportDir }), 'error');
  });
}

// Runnerty retries a failed process on the same executor instance: the retry
// must be able to end, and with its own result, not the first attempt's error.
test('a retry after an error on the same instance ends with its own result', async () => {
  const mysql = require('mysql2');
  const realCreatePool = mysql.createPool;
  const pools = [createPool(), createAnsweringPool([{ id: 1 }])];
  pools[0].query = () => {
    const query = new EventEmitter();
    setImmediate(() => query.emit('error', new Error('read ECONNRESET')));
    return query;
  };
  mysql.createPool = () => Object.assign(pools.shift(), { on: () => {} });
  const executor = createExecutor();
  const settled = () =>
    new Promise(resolve => {
      const timer = setTimeout(() => resolve('hang'), 1000);
      executor.end = options => {
        clearTimeout(timer);
        resolve(options.end);
      };
    });
  try {
    let result = settled();
    await executor.exec({ command: 'SELECT 1' });
    assert.strictEqual(await result, 'error');

    result = settled();
    await executor.exec({ command: 'SELECT 1' });
    assert.strictEqual(await result, 'end');
  } finally {
    mysql.createPool = realCreatePool;
  }
});

// A process timeout kills the hung attempt: its sockets are destroyed and its
// late events are ignored, so they cannot settle the process a second time.
test('kill destroys the pool connections and ignores late events', async () => {
  const mysql = require('mysql2');
  const realCreatePool = mysql.createPool;
  const pool = createPool();
  const destroyed = [];
  pool._allConnections = { length: 2, get: i => ({ destroy: () => destroyed.push(i) }) };
  pool.on = () => {};
  mysql.createPool = () => pool;
  const executor = createExecutor();
  try {
    await executor.exec({ command: 'SELECT 1' });
    executor.kill({}, 'timeout', { end: 'error' });
    pool.queryStream.emit('error', new Error('Query inactivity timeout'));
  } finally {
    mysql.createPool = realCreatePool;
  }
  assert.deepStrictEqual(destroyed, [0, 1]);
  assert.deepStrictEqual(executor.settles, ['error']);
});

/* A MySQL server on a loopback port, made with the server side of mysql2 (no database): the real client of the
   module connects to it, so the tests see what mysql2 does with a query that fails, that is slow or that is
   never answered, which a fake pool can only imitate. */
import mysql = require('mysql2');
import type { AddressInfo, Socket } from 'node:net';

/** A connection of a client, as the server side of mysql2 gives it. */
export type ServerConnection = any;

export interface FakeServer {
  port: number;
  /** The queries that the server received. */
  queries: string[];
  /** How many connections are open now, and how many there were. */
  open: number;
  total: number;
  close(): Promise<void>;
}

/**
 * `answer` answers each query (with sendRows, sendError, later or never). `greetAfter`: milliseconds that the server
 * waits before it greets a client that connects (meanwhile, the client is connecting).
 */
export async function fakeServer(
  answer: (connection: ServerConnection, sql: string) => void,
  greetAfter = 0
): Promise<FakeServer> {
  const server = (mysql as any).createServer();
  const sockets = new Set<Socket>();
  const state: FakeServer = {
    port: 0,
    queries: [],
    open: 0,
    total: 0,
    close: () => {
      for (const socket of sockets) socket.destroy();
      return new Promise(resolve => server._server.close(() => resolve()));
    }
  };
  let id = 0;
  server.on('connection', (connection: ServerConnection) => {
    state.open++;
    state.total++;
    sockets.add(connection.stream);
    connection.on('error', () => {});
    connection.stream.on('close', () => {
      state.open--;
      sockets.delete(connection.stream);
    });
    const greet = (): void =>
      connection.serverHandshake({
        protocolVersion: 10,
        serverVersion: '8.0.0-fake',
        connectionId: ++id,
        statusFlags: 2,
        characterSet: 8,
        capabilityFlags: 0xffffff,
        authCallback: (_params: unknown, callback: (err: null) => void) => {
          callback(null);
          // (the first command of the client starts with the packet 0)
          connection.sequenceId = 0;
        }
      });
    if (greetAfter) setTimeout(greet, greetAfter);
    else greet();
    connection.on('query', (sql: string) => {
      state.queries.push(sql);
      answer(connection, sql);
    });
    connection.on('quit', () => connection.stream.end());
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  state.port = (server._server.address() as AddressInfo).port;
  return state;
}

/** Answers a query with rows of text columns. */
export function sendRows(connection: ServerConnection, columns: string[], rows: string[][]): void {
  sendSomeRows(connection, columns, rows);
  connection.writeEof();
  // (and the next command of the client starts with the packet 0)
  connection.sequenceId = 0;
}

/** The start of an answer: its columns and some rows, without its end (more rows may follow, or none). */
export function sendSomeRows(connection: ServerConnection, columns: string[], rows: string[][]): void {
  // (the answer to a query starts with the packet 1, also when it is sent later)
  connection.sequenceId = 1;
  connection.writeColumns(
    columns.map(name => ({
      catalog: 'def',
      schema: 't',
      table: 't',
      orgTable: 't',
      name,
      orgName: name,
      characterSet: 33,
      columnLength: 384,
      columnType: 253,
      flags: 0,
      decimals: 0
    }))
  );
  for (const row of rows) connection.writeTextRow(row);
}

/** Answers a query with an error, as a table that does not exist. */
export function sendError(connection: ServerConnection, message: string, code = 1146): void {
  connection.sequenceId = 1;
  connection.writeError({ code, message });
  connection.sequenceId = 0;
}

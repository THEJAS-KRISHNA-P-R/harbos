// Test-only PostgreSQL v3 wire-protocol bridge backed by @electric-sql/pglite (PostgreSQL 16 WASM).
// Enables `go test -race` to run real PostgreSQL 16 SQL, all 20 migrations, triggers, and FORCE RLS
// in environments where a native postgres server binary is not installed.
import net from 'node:net';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { PGlite } = require('@electric-sql/pglite');

const db = new PGlite();
await db.waitReady;

let activeRole = 'postgres';
let txOwner = null;
let lastTxStatus = 0x49; // 'I' idle
const waiters = [];

function parseTxStatus(respBuf) {
  let offset = 0;
  let status = null;
  while (offset + 5 <= respBuf.length) {
    const type = respBuf[offset];
    const len = respBuf.readInt32BE(offset + 1);
    if (len < 4 || offset + 1 + len > respBuf.length) break;
    if (type === 0x5a && len === 5) {
      status = respBuf[offset + 5];
    }
    offset += 1 + len;
  }
  return status;
}

function buildSimpleQuery(sql) {
  const payload = Buffer.from(sql + '\0', 'utf8');
  const buf = Buffer.alloc(1 + 4 + payload.length);
  buf[0] = 0x51; // 'Q'
  buf.writeInt32BE(4 + payload.length, 1);
  payload.copy(buf, 5);
  return buf;
}

function makeParamStatus(key, val) {
  const k = Buffer.from(key + '\0', 'utf8');
  const v = Buffer.from(val + '\0', 'utf8');
  const buf = Buffer.alloc(1 + 4 + k.length + v.length);
  buf[0] = 0x53; // 'S'
  buf.writeInt32BE(4 + k.length + v.length, 1);
  k.copy(buf, 5);
  v.copy(buf, 5 + k.length);
  return buf;
}

function buildStartupResponse() {
  const authOk = Buffer.from([0x52, 0x00, 0x00, 0x00, 0x08, 0x00, 0x00, 0x00, 0x00]); // 'R' AuthOK
  const backendKey = Buffer.from([0x4b, 0x00, 0x00, 0x00, 0x0c, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01]); // 'K'
  const ready = Buffer.from([0x5a, 0x00, 0x00, 0x00, 0x05, 0x49]); // 'Z' 'I'
  return Buffer.concat([
    authOk,
    makeParamStatus('server_version', '16.4'),
    makeParamStatus('client_encoding', 'UTF8'),
    makeParamStatus('server_encoding', 'UTF8'),
    makeParamStatus('DateStyle', 'ISO, MDY'),
    makeParamStatus('TimeZone', 'UTC'),
    makeParamStatus('standard_conforming_strings', 'on'),
    makeParamStatus('integer_datetimes', 'on'),
    backendKey,
    ready,
  ]);
}

async function acquireLock(connId) {
  if (txOwner === connId) return;
  if (txOwner === null) {
    txOwner = connId;
    return;
  }
  await new Promise((resolve) => {
    waiters.push({ connId, resolve });
  });
}

function releaseLockIfIdle(connId) {
  if (txOwner !== connId) return;
  if (lastTxStatus !== 0x49) return; // Still in 'T' or 'E' transaction
  txOwner = null;
  if (waiters.length > 0) {
    const next = waiters.shift();
    txOwner = next.connId;
    next.resolve();
  }
}

async function forceReleaseOnClose(connId) {
  if (txOwner !== connId) return;
  if (lastTxStatus !== 0x49) {
    try {
      const res = await db.execProtocolRaw(buildSimpleQuery('ROLLBACK'));
      const st = parseTxStatus(Buffer.from(res));
      lastTxStatus = st ?? 0x49;
    } catch {
      lastTxStatus = 0x49;
    }
  }
  txOwner = null;
  if (waiters.length > 0) {
    const next = waiters.shift();
    txOwner = next.connId;
    next.resolve();
  }
}

async function ensureRole(targetRole) {
  const safeRole = /^[a-z_][a-z0-9_]*$/.test(targetRole) ? targetRole : 'postgres';
  if (activeRole === safeRole) return;
  if (lastTxStatus !== 0x49) return;
  if (safeRole === 'postgres' || safeRole === 'harbour_platform') {
    await db.execProtocolRaw(buildSimpleQuery('RESET ROLE'));
    activeRole = 'postgres';
  } else {
    // Only switch if role exists (migrations may not have created harbour_app yet)
    try {
      const res = await db.execProtocolRaw(buildSimpleQuery(`SET ROLE ${safeRole}`));
      const buf = Buffer.from(res);
      if (buf[0] !== 0x45) {
        activeRole = safeRole;
      }
    } catch {
      // Role not created yet; keep current
    }
  }
}

let nextConnId = 1;

const server = net.createServer((socket) => {
  const connId = nextConnId++;
  let started = false;
  let requestedUser = 'postgres';
  let buffer = Buffer.alloc(0);
  let processing = false;

  async function processBuffer() {
    if (processing) return;
    processing = true;
    try {
      while (true) {
        if (!started) {
          if (buffer.length < 8) break;
          const len = buffer.readInt32BE(0);
          if (len < 8 || buffer.length < len) break;
          const code = buffer.readInt32BE(4);
          const packet = buffer.subarray(0, len);
          buffer = buffer.subarray(len);

          // SSLRequest (80877103) -> refuse TLS ('N')
          if (code === 80877103) {
            socket.write(Buffer.from([0x4e]));
            continue;
          }
          // CancelRequest (80877102) -> ignore & close
          if (code === 80877102) {
            socket.end();
            return;
          }
          // StartupMessage (protocol 3.0 = 196608)
          const kvParts = packet.subarray(8, len - 1).toString('utf8').split('\0');
          for (let i = 0; i + 1 < kvParts.length; i += 2) {
            if (kvParts[i] === 'user' && kvParts[i + 1]) {
              requestedUser = kvParts[i + 1];
            }
          }
          started = true;
          socket.write(buildStartupResponse());
          continue;
        }

        // Standard message: 1-byte type + 4-byte length (includes length field)
        if (buffer.length < 5) break;
        const msgType = buffer[0];
        const msgLen = buffer.readInt32BE(1);
        const totalLen = 1 + msgLen;
        if (buffer.length < totalLen) break;
        const msg = buffer.subarray(0, totalLen);
        buffer = buffer.subarray(totalLen);

        // Terminate ('X')
        if (msgType === 0x58) {
          await forceReleaseOnClose(connId);
          socket.end();
          return;
        }

        await acquireLock(connId);
        try {
          await ensureRole(requestedUser);
          const resp = await db.execProtocolRaw(new Uint8Array(msg));
          const respBuf = Buffer.from(resp);
          const st = parseTxStatus(respBuf);
          if (st !== null) {
            lastTxStatus = st;
          }
          if (!socket.destroyed) {
            socket.write(respBuf);
          }
        } finally {
          releaseLockIfIdle(connId);
        }
      }
    } catch (err) {
      await forceReleaseOnClose(connId);
      if (!socket.destroyed) {
        socket.destroy(err);
      }
    } finally {
      processing = false;
    }
  }

  socket.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    void processBuffer();
  });

  socket.on('close', () => {
    void forceReleaseOnClose(connId);
  });

  socket.on('error', () => {
    void forceReleaseOnClose(connId);
  });
});

server.listen(0, '127.0.0.1', () => {
  const addr = server.address();
  process.stdout.write(`READY ${addr.port}\n`);
});

process.on('SIGTERM', async () => {
  server.close();
  try {
    await db.close();
  } catch {
    // ignore
  }
  process.exit(0);
});

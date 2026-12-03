// Exercise the real TCP transport without launching a capture process or
// recording audio. Only the child-process boundary is substituted.
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { EventEmitter, once } from 'node:events';
import net from 'node:net';
import { startLoopback } from '../lib/native.mjs';

const originalSpawn = childProcess.spawn;
let peer, kills;
childProcess.spawn = (_exe, args) => {
  const child = new EventEmitter();
  kills = 0;
  child.kill = () => { kills += 1; peer?.destroy(); };
  queueMicrotask(() => {
    peer = net.connect(Number(args[args.indexOf('--port') + 1]), '127.0.0.1', () => {
      peer.write(JSON.stringify({ sampleRate: 48000, channels: 2, format: 'f32' }) + '\n');
    });
    peer.on('error', () => {});
  });
  return child;
};
syncBuiltinESMExports();
try {
  for (const reset of [true, false]) {
    const done = new EventEmitter();
    const abort = new AbortController();
    let errors = 0, closes = 0, received;
    const completion = once(done, 'complete');
    const handle = await startLoopback({ exe: 'mock-child', signal: abort.signal,
      onError(error) { errors += 1; received = error; done.emit('complete'); },
      onClose() { closes += 1; done.emit('complete'); }
    });
    if (reset) peer.resetAndDestroy(); else peer.end();
    const timeout = setTimeout(() => done.emit('complete'), 2000);
    await completion;
    clearTimeout(timeout);
    assert.equal(errors + closes, 1, 'one notification per terminal connection event');
    if (reset) { assert.equal(errors, 1); assert.equal(received.code, 'ECONNRESET'); }
    else assert.equal(closes, 1);
    assert.equal(kills, 1, 'terminated connection cleans up its capture helper');
    abort.abort();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(errors + closes, 1, 'abort listener removed after transport ends');
    // No duplicate cleanup or lingering socket when the owner stops later.
    handle.stop();
    assert.equal(kills, 1);
  }
} finally {
  childProcess.spawn = originalSpawn;
  syncBuiltinESMExports();
  peer?.destroy();
}
console.log('capture-selftest: real TCP reset/close, single terminal notification and abort cleanup passed');

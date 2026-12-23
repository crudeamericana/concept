#!/usr/bin/env node
import { accessSync, constants, existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

const VALID_PERMISSION_STATES = new Set(['granted', 'denied', 'not-determined', 'unsupported']);

const args = process.argv.slice(2);
if (args.length !== 1 || !args[0].trim()) {
  console.error('Usage: node scripts/smoke-test-guide-helper.mjs <path-to-binary>');
  process.exit(1);
}

const binPath = args[0];
if (!existsSync(binPath)) {
  console.error(`FAIL: binary not found: ${binPath}`);
  process.exit(1);
}

if (process.platform !== 'win32') {
  try {
    accessSync(binPath, constants.X_OK);
  } catch {
    console.error(`FAIL: binary is not executable: ${binPath}`);
    process.exit(1);
  }
}

const timeoutMs = process.platform === 'win32' ? 15_000 : 5_000;
const stdoutLines = [];
const stderrChunks = [];

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

async function runSmokeTest() {
  const child = spawn(binPath, [], { stdio: ['pipe', 'pipe', 'pipe'] });
  const rl = createInterface({ input: child.stdout });

  const eventQueue = [];
  let pendingWaiter = null;
  let fatalError = null;
  let closed = false;
  let closeInfo = null;
  let resolveClose = null;
  let rejectClose = null;
  const closePromise = new Promise((resolve, reject) => {
    resolveClose = resolve;
    rejectClose = reject;
  });
  // Prevent unhandled rejection when failAll fires before closePromise is awaited.
  closePromise.catch(() => {});

  function forceKillChild() {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill(process.platform === 'win32' ? undefined : 'SIGKILL');
    }
  }

  function failAll(err) {
    if (!fatalError) {
      fatalError = err;
    }
    if (pendingWaiter) {
      const waiter = pendingWaiter;
      pendingWaiter = null;
      waiter.reject(fatalError);
    }
    rejectClose(fatalError);
  }

  const timer = setTimeout(() => {
    failAll(new Error(`Timed out after ${timeoutMs}ms waiting for guide helper`));
    forceKillChild();
  }, timeoutMs);

  child.on('error', (err) => {
    failAll(new Error(`Failed to spawn binary: ${err.message}`));
  });

  child.stdin.on('error', () => {
    // Ignore EPIPE when the helper exits unexpectedly; close/assertion handling reports the root cause.
  });

  child.stderr.on('data', (chunk) => {
    stderrChunks.push(chunk.toString('utf8'));
  });

  rl.on('line', (rawLine) => {
    const line = rawLine.trim();
    stdoutLines.push(rawLine);
    if (!line) return;

    let evt;
    try {
      evt = JSON.parse(line);
    } catch (err) {
      failAll(new Error(`Invalid JSON line from helper: ${JSON.stringify(line)} (${err.message})`));
      forceKillChild();
      return;
    }

    if (evt === null || typeof evt !== 'object' || Array.isArray(evt)) {
      failAll(new Error(`Expected JSON object event from helper, got: ${JSON.stringify(line)}`));
      forceKillChild();
      return;
    }

    if (pendingWaiter) {
      const waiter = pendingWaiter;
      pendingWaiter = null;
      waiter.resolve(evt);
    } else {
      eventQueue.push(evt);
    }
  });

  child.on('close', (code, signal) => {
    closed = true;
    closeInfo = { code, signal };
    if (pendingWaiter) {
      const waiter = pendingWaiter;
      pendingWaiter = null;
      waiter.reject(
        fatalError ?? new Error(`Helper exited prematurely (code=${code}, signal=${signal})`)
      );
    }
    resolveClose(closeInfo);
  });

  async function nextEvent(label) {
    while (true) {
      let evt;
      if (fatalError) throw fatalError;
      if (eventQueue.length > 0) {
        evt = eventQueue.shift();
      } else if (closed) {
        throw new Error(
          `Helper closed before emitting ${label} (code=${closeInfo?.code}, signal=${closeInfo?.signal})`
        );
      } else {
        evt = await new Promise((resolve, reject) => {
          pendingWaiter = { resolve, reject };
        });
      }
      if (evt.type === 'warning' && label !== 'warning') {
        console.log(`[smoke] skipping warning: ${JSON.stringify(evt)}`);
        continue;
      }
      return evt;
    }
  }

  function send(cmd) {
    if (fatalError) throw fatalError;
    if (closed) {
      throw new Error(`Cannot send ${cmd.type}: helper already closed`);
    }
    child.stdin.write(`${JSON.stringify(cmd)}\n`);
  }

  try {
    // 1. Startup ready event
    const ready = await nextEvent('ready');
    assert(ready.type === 'ready', `Expected ready event, got ${JSON.stringify(ready)}`);
    assert(
      ready.protocolVersion === 1,
      `Expected protocolVersion === 1, got ${JSON.stringify(ready.protocolVersion)}`
    );
    assert(
      typeof ready.platform === 'string' && ready.platform.length > 0,
      `Expected non-empty platform string, got ${JSON.stringify(ready.platform)}`
    );
    assert(
      typeof ready.ocrAvailable === 'boolean',
      `Expected boolean ocrAvailable, got ${JSON.stringify(ready.ocrAvailable)}`
    );

    // 2. permissions.check -> permissions.status
    send({ type: 'permissions.check' });
    const perms = await nextEvent('permissions.status');
    assert(
      perms.type === 'permissions.status',
      `Expected permissions.status event, got ${JSON.stringify(perms)}`
    );
    for (const key of ['screen', 'accessibility', 'inputMonitoring']) {
      assert(
        VALID_PERMISSION_STATES.has(perms[key]),
        `Expected valid permission state for ${key}, got ${JSON.stringify(perms[key])}`
      );
    }
    assert(
      typeof perms.elevatedWarning === 'boolean',
      `Expected boolean elevatedWarning, got ${JSON.stringify(perms.elevatedWarning)}`
    );

    // 3. capture.start + 4. capture.addManualStep -> step.captured
    send({
      type: 'capture.start',
      sessionId: 'smoke_1',
      mode: 'window',
      excludedApps: ['app.yarn.desktop'],
      redactPatterns: true,
    });
    send({ type: 'capture.addManualStep' });
    const step = await nextEvent('step.captured');
    assert(step.type === 'step.captured', `Expected step.captured event, got ${JSON.stringify(step)}`);
    assert(step.sessionId === 'smoke_1', `Expected sessionId === "smoke_1", got ${JSON.stringify(step.sessionId)}`);
    assert(step.seq === 1, `Expected seq === 1, got ${JSON.stringify(step.seq)}`);
    assert(
      typeof step.timestampMs === 'number' && step.timestampMs >= 0,
      `Expected non-negative numeric timestampMs, got ${JSON.stringify(step.timestampMs)}`
    );
    assert(
      step.isSecureField === undefined || typeof step.isSecureField === 'boolean',
      `Expected boolean or undefined isSecureField, got ${JSON.stringify(step.isSecureField)}`
    );

    // 5. capture.stop -> stopped
    send({ type: 'capture.stop' });
    const stopped = await nextEvent('stopped');
    assert(stopped.type === 'stopped', `Expected stopped event, got ${JSON.stringify(stopped)}`);
    assert(
      stopped.sessionId === 'smoke_1',
      `Expected sessionId === "smoke_1", got ${JSON.stringify(stopped.sessionId)}`
    );
    assert(
      stopped.totalEvents === 1,
      `Expected totalEvents === 1, got ${JSON.stringify(stopped.totalEvents)}`
    );

    // 6. EOF clean exit
    child.stdin.end();
    const exitResult = await closePromise;
    if (fatalError) throw fatalError;
    assert(
      exitResult.code === 0 && exitResult.signal === null,
      `Expected clean exit (code=0, signal=null), got code=${exitResult.code}, signal=${exitResult.signal}`
    );

    console.log(
      `PASS: ${binPath} (${ready.platform}, protocolVersion=${ready.protocolVersion}, ocrAvailable=${ready.ocrAvailable})`
    );
  } finally {
    clearTimeout(timer);
    rl.close();
    if (!closed) {
      forceKillChild();
    }
  }
}

try {
  await runSmokeTest();
} catch (err) {
  console.error(`FAIL: ${err instanceof Error ? err.message : String(err)}`);
  if (stdoutLines.length > 0) {
    console.error('--- captured stdout ---');
    console.error(stdoutLines.join('\n'));
  }
  const stderr = stderrChunks.join('');
  if (stderr.length > 0) {
    console.error('--- captured stderr ---');
    console.error(stderr);
  }
  process.exit(1);
}

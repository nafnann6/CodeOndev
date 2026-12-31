// Narrow independently implemented adaptation of BB da86624 capability probing.
// Scope is one worker process. It does not serialize chat or model discovery.
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { diagnosticEvent } from './acp-caller.mjs';

export async function preflight(request, env, deadline) {
  const check = () => {
    if (request.signal?.aborted) throw new Error('ACP probe cancelled');
    if (Date.now() >= deadline) throw new Error('ACP probe preflight deadline exceeded');
  };
  check();
  try {
    if (!(await fs.stat(request.cwd)).isDirectory()) throw new Error();
    await fs.access(request.cwd, constants.X_OK);
  } catch { throw new Error('ACP probe invalid or inaccessible cwd'); }
  const candidates = request.command.includes('/') ? [path.resolve(request.cwd, request.command)] :
    (env.PATH || '/usr/bin:/bin').split(path.delimiter).map(p => path.resolve(request.cwd, p, request.command));
  let inaccessible = false;
  for (const candidate of candidates) {
    check();
    try {
      if (!(await fs.stat(candidate)).isFile()) { inaccessible = true; continue; }
      await fs.access(candidate, constants.X_OK); check(); return candidate;
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes(error.code)) inaccessible = true;
    }
  }
  check();
  if (inaccessible) throw new Error('ACP probe command inaccessible or setup failed');
  return null; // Optional missing executable, unlike invalid cwd/permissions.
}

export function createProbeRunner({ log = diagnosticEvent, check = preflight,
  localEnv = () => process.env, clock = () => Date.now() } = {}) {
  const inFlight = new Map(); let queue = Promise.resolve(), blocked = false;
  return function probe(request, { connect, initialize, sanitize }) {
    const daemon = localEnv();
    const env = sanitize({ ...daemon, ...request.env });
    delete env.BB_ACP_PROBE_TIMEOUT_MS;
    const timeout = request.timeoutMs ?? Number(daemon.BB_ACP_PROBE_TIMEOUT_MS ?? 10000);
    if (!Number.isInteger(timeout) || timeout < 1 || timeout > 20000) return Promise.reject(new Error('Invalid ACP probe timeout'));
    const key = crypto.createHash('sha256').update(JSON.stringify([
      request.command, request.args, request.cwd, Object.entries(env).sort(), timeout
    ])).digest('hex'); // key stays in memory, no env values logged
    if (inFlight.has(key)) { log('probe-coalesced'); return inFlight.get(key); }
    const run = queue.then(async () => {
      if (blocked) throw new Error('ACP probe cleanup unconfirmed; worker queue blocked');
      const deadline = clock() + timeout;
      log('probe-preflight', { timeoutMs: timeout });
      const executable = await check(request, env, deadline);
      if (!executable) { log('probe-optional-missing'); return { reachable: false, reason: 'ACP probe executable absent (ENOENT)' }; }
      let connection;
      try {
        connection = connect({ command: executable, args: [...request.args], cwd: request.cwd, env,
          ondevCaller: 'host:capability-probe', recordThreadId: null,
          onNotification() {}, onRequest(_method, _params, responder) { responder.error(-32601, 'Capability probe'); }, onExit() {} });
      } catch { throw new Error('ACP probe launch setup failed'); }
      let abort;
      const cancelled = new Promise((_, reject) => {
        abort = () => reject(new Error('ACP probe cancelled'));
        request.signal?.addEventListener('abort', abort, { once: true });
        if (request.signal?.aborted) abort();
      });
      try {
        const result = await Promise.race([initialize(connection, { parameterizedModelPicker: false,
          fsAccess: true, ondevTimeoutMs: Math.max(1, deadline - clock()) }), cancelled]);
        log('probe-initialized'); return { reachable: true, fork: result.session.fork };
      } catch {
        log('probe-initialize-failed'); return { reachable: false, reason: 'ACP probe initialize failed or cancelled' };
      } finally {
        request.signal?.removeEventListener('abort', abort);
        log('probe-cleanup-start');
        try {
          await connection.kill();
          // 0.49 kill() alone can resolve while reporting unverified tree cleanup.
          await connection.ondevConfirmCleanup();
          log('probe-cleanup-confirmed');
        } catch {
          blocked = true; log('probe-cleanup-blocked');
          throw new Error('ACP probe cleanup unconfirmed; worker queue blocked');
        }
      }
    });
    inFlight.set(key, run);
    queue = run.then(() => undefined, () => undefined);
    void run.finally(() => inFlight.delete(key)).catch(() => {});
    return run;
  };
}
export const runCapabilityProbe = createProbeRunner();

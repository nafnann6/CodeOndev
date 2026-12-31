// Project-owned observer for newline-delimited ACP. Never logs frame bodies.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { Transform } from 'node:stream';

const METHODS = new Set(['initialize', 'authenticate', 'session/new', 'session/load',
  'session/list', 'session/fork', 'session/resume', 'session/prompt', 'session/cancel',
  'session/update', 'session/set_mode', 'session/set_model', 'session/set_config_option',
  'session/request_permission', 'fs/read_text_file', 'fs/write_text_file',
  'terminal/create', 'terminal/output', 'terminal/release', 'terminal/wait_for_exit',
  'terminal/kill', '$/cancelRequest']);
export const LIMIT = 32768;
export const KEEP = 32;
const MAX_FRAME = 1024 * 1024;
const MAX_PENDING = 256;
const unknown = 'unknown';
const safePath = value => typeof value === 'string' ? value.slice(0, 512) : unknown;
const read = file => { try { return fs.readFileSync(file, 'utf8').trim(); } catch { return unknown; } };
const link = file => { try { return safePath(fs.readlinkSync(file)); } catch { return unknown; } };

export function identity(pid) {
  const stat = read(`/proc/${pid}/stat`);
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  return { pid, ppid: stat === unknown ? unknown : Number(fields[1]),
    startTicks: stat === unknown ? unknown : fields[19],
    namespace: link(`/proc/${pid}/ns/pid`),
    nsPids: read(`/proc/${pid}/status`).match(/^NSpid:\s*(.*)$/m)?.[1] || unknown };
}

export function makeLog(dir, peer) {
  let bytes = 0, suppressed = false;
  let file;
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    // Fixed append-only slots: preserve existing evidence, never prune/overwrite.
    const names = fs.readdirSync(dir).filter(n => /^peer-[a-f0-9-]+\.jsonl$/.test(n));
    const legacy = names.filter(n => !/^peer-[a-f0-9]{8}\.jsonl$/.test(n)).length;
    for (let slot = 0; slot < Math.max(0, KEEP - legacy); slot++) {
      const candidate = path.join(dir, `peer-${slot.toString(16).padStart(8, '0')}.jsonl`);
      try {
        const fd = fs.openSync(candidate, 'wx', 0o600); fs.closeSync(fd);
        file = candidate; break;
      } catch (error) { if (error.code !== 'EEXIST') break; }
    }
  } catch { /* observation never prevents ACP startup */ }
  return (event, data = {}, terminal = false) => {
    if (!file) return;
    if (!terminal && bytes > LIMIT - 4096) {
      if (suppressed) return;
      suppressed = true; event = 'metadata-limit'; data = { subsequentFrames: 'omitted' };
    }
    const line = JSON.stringify({ v: 1, peer, utc: new Date().toISOString(),
      monoNs: process.hrtime.bigint().toString(), event, ...data }) + '\n';
    if (bytes + Buffer.byteLength(line) > LIMIT) return;
    try {
      // r+ never creates or overwrites another peer slot. Each peer is its sole writer.
      const fd = fs.openSync(file, 'r+');
      try { fs.writeSync(fd, line, bytes); bytes += Buffer.byteLength(line); }
      finally { fs.closeSync(fd); }
    } catch { file = null; }
  };
}

export function wireObserver(log, now = () => performance.now()) {
  const pending = new Map();
  let sequence = 0;
  function frame(direction, bytes) {
    let value;
    try { value = JSON.parse(bytes); } catch { log('unparsed-frame', { direction }); return; }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      log('unparsed-frame', { direction }); return;
    }
    const method = typeof value.method === 'string' ? (METHODS.has(value.method) ? value.method : unknown) : null;
    const hasId = typeof value.id === 'string' || typeof value.id === 'number';
    const key = hasId ? crypto.createHash('sha256').update(JSON.stringify(value.id)).digest('hex') : null;
    const isResponse = !method && hasId && ('result' in value || 'error' in value);
    const requestKey = `${isResponse ? (direction === 'to-agent' ? 'from-agent' : 'to-agent') : direction}:${key}`;
    const metadata = { direction, method: method || unknown, kind: isResponse ? 'response' : hasId ? 'request' : 'notification' };
    if (isResponse) {
      const request = pending.get(requestKey);
      pending.delete(requestKey);
      Object.assign(metadata, { request: request?.id || unknown, method: request?.method || unknown,
        elapsedMs: request ? Math.max(0, now() - request.time) : unknown,
        outcome: 'error' in value ? 'error' : 'result',
        errorCode: typeof value.error?.code === 'number' ? value.error.code : undefined });
    } else if (hasId) {
      const id = ++sequence;
      if (pending.size >= MAX_PENDING) { pending.delete(pending.keys().next().value); log('correlation-limit'); }
      pending.set(requestKey, { id, method, time: now() }); metadata.request = id;
    }
    if (method === '$/cancelRequest') {
      const cancelId = value.params?.requestId ?? value.params?.id;
      const cancelKey = typeof cancelId === 'string' || typeof cancelId === 'number'
        ? crypto.createHash('sha256').update(JSON.stringify(cancelId)).digest('hex') : null;
      const canceled = pending.get(`${direction}:${cancelKey}`);
      metadata.cancelsRequest = canceled?.id || unknown;
    }
    // No session IDs, original RPC IDs, params, results, error messages or stderr.
    log(method === 'session/cancel' || method === '$/cancelRequest' ? 'cancel-frame' : 'frame', metadata);
  }
  return direction => {
    let buffer = Buffer.alloc(0), skipping = false;
    return new Transform({
      transform(chunk, encoding, done) {
        // Forward original bytes, including malformed/oversize frames, unchanged.
        this.push(chunk);
        let offset = 0;
        while (offset < chunk.length) {
          const end = chunk.indexOf(10, offset);
          const part = chunk.subarray(offset, end < 0 ? chunk.length : end);
          if (!skipping) {
            if (buffer.length + part.length > MAX_FRAME) {
              buffer = Buffer.alloc(0); skipping = true; log('oversize-frame', { direction });
            } else buffer = Buffer.concat([buffer, part]);
          }
          if (end < 0) break;
          if (!skipping && buffer.length) frame(direction, buffer);
          buffer = Buffer.alloc(0); skipping = false; offset = end + 1;
        }
        done();
      },
      flush(done) {
        if (buffer.length || skipping) log('incomplete-frame', { direction });
        log('eof', { direction }, true); done();
      }
    });
  };
}

export function observePaths(pid) {
  const observedDb = [];
  try {
    for (const fd of fs.readdirSync(`/proc/${pid}/fd`).slice(0, 512)) {
      const target = link(`/proc/${pid}/fd/${fd}`);
      if (!/\.(db|sqlite|sqlite3)(-(wal|shm))?$/.test(target)) continue;
      try {
        const st = fs.statSync(`/proc/${pid}/fd/${fd}`);
        observedDb.push({ path: target, device: st.dev, inode: st.ino });
      } catch {}
      if (observedDb.length === 8) break;
    }
  } catch {}
  return { procCwd: link(`/proc/${pid}/cwd`), observedDb: observedDb.length ? observedDb : unknown,
    effectiveData: unknown, effectiveConfig: unknown, effectiveCache: unknown,
    effectiveState: unknown, effectiveDb: unknown };
}

export function runPeer(command, args, { dir = '/tmp/ondev-acp' } = {}) {
  const peer = crypto.randomUUID();
  const log = makeLog(dir, peer);
  const self = identity(process.pid);
  const caller = readCaller(process.env.ONDEV_ACP_CALLER);
  log('spawn-request', { role: caller?.role || unknown, caller: caller || unknown, wrapper: self, parent: identity(process.ppid),
    bootId: read('/proc/sys/kernel/random/boot_id'), guestSpawnCwd: safePath(process.cwd()),
    directoryInputs: Object.fromEntries(['HOME', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME']
      .map(key => [key, safePath(process.env[key])])) });
  const agentEnv = { ...process.env };
  delete agentEnv.ONDEV_ACP_CALLER; delete agentEnv.BB_ACP_PROBE_TIMEOUT_MS;
  const child = spawn(command, args, { env: agentEnv, stdio: ['pipe', 'pipe', 'inherit'] });
  const observer = wireObserver(log);
  const input = observer('to-agent'), output = observer('from-agent');
  let timer;
  child.once('spawn', () => {
    log('spawn', { child: identity(child.pid), paths: observePaths(child.pid), runtimePeers: countRuntimePeers() });
    let count = 0;
    timer = setInterval(() => {
      log('paths-observed', { child: identity(child.pid), paths: observePaths(child.pid), runtimePeers: countRuntimePeers() });
      if (++count === 30) clearInterval(timer);
    }, 2000);
    timer.unref();
  });
  const ioError = stream => () => {
    log('io-error', { stream }, true);
    process.stdin.unpipe(input); process.stdin.pause();
    child.kill('SIGTERM');
  };
  for (const [name, stream] of [['parent-input', process.stdin], ['parent-output', process.stdout],
    ['agent-input', child.stdin], ['agent-output', child.stdout], ['input-observer', input], ['output-observer', output]]) {
    stream.on('error', ioError(name));
  }
  process.stdin.pipe(input).pipe(child.stdin);
  child.stdout.pipe(output).pipe(process.stdout, { end: false });
  const signals = ['SIGTERM', 'SIGINT', 'SIGHUP'];
  const handlers = signals.map(signal => {
    const handler = () => { log('signal-forward', { signal }, true); child.kill(signal); };
    process.on(signal, handler); return handler;
  });
  child.once('error', () => log('spawn-error', {}, true));
  child.once('close', (code, signal) => {
    clearInterval(timer);
    log('exit', { code, signal }, true);
    process.stdin.unpipe(input); process.stdin.pause();
    signals.forEach((s, i) => process.removeListener(s, handlers[i]));
    if (signal) {
      // Drain any already-forwarded bytes before preserving the child's signal status.
      if (process.stdout.destroyed) process.kill(process.pid, signal);
      else process.stdout.write('', () => process.kill(process.pid, signal));
    }
    else process.exitCode = code ?? 1;
  });
  return child;
}

export function readCaller(raw, parent = identity(process.ppid)) {
  try {
    const c = JSON.parse(raw);
    if (!/^(host:(capability-probe|model-discovery|option-discovery|session-construction|session-rebuild)|server:(model-discovery|option-discovery|session-construction|session-rebuild))$/.test(c.tag)) return null;
    if (!/^[a-f0-9]{64}$/.test(c.bundle) || !/^[a-f0-9]{64}$/.test(c.stackSHA256) ||
      !/^[a-f0-9-]{36}$/.test(c.callId)) return null;
    if (parent.startTicks === unknown || c.parent?.pid !== parent.pid || c.parent?.startTicks !== parent.startTicks) return null;
    return { tag:c.tag, role:/session-(construction|rebuild)$/.test(c.tag) ? 'chat' : 'discovery',
      operation:['start','resume','fork'].includes(c.operation)?c.operation:unknown,
      bundle:c.bundle, stackSHA256:c.stackSHA256, callId:c.callId, parent };
  } catch { return null; }
}

// Read-only census; names alone are not ownership proof and are never kill targets.
// A nonzero shared tracer narrows the count to this proot runtime. External Tester
// census is still required because proc restrictions and sampling can hide peers.
export function countRuntimePeers(proc = '/proc', selfPid = process.pid) {
  const readStatus = pid => { try { return fs.readFileSync(`${proc}/${pid}/status`,'utf8'); } catch { return null; } };
  const mine = readStatus(selfPid);
  const uid = mine?.match(/^Uid:\s*(\d+)/m)?.[1], tracer = mine?.match(/^TracerPid:\s*(\d+)/m)?.[1];
  if (!uid || !tracer || tracer === '0') return { observedCount: unknown, complete:false };
  let names;
  try { names = fs.readdirSync(proc).filter(n=>/^\d+$/.test(n)); } catch { return {observedCount:unknown,complete:false}; }
  let complete = names.length <= 8192; const peers=[];
  for (const pid of names.slice(0,8192)) {
    const status = readStatus(pid);
    if (!status) { complete=false; continue; }
    if (status.match(/^Uid:\s*(\d+)/m)?.[1] !== uid || status.match(/^TracerPid:\s*(\d+)/m)?.[1] !== tracer) continue;
    try {
      const args = fs.readFileSync(`${proc}/${pid}/cmdline`,'utf8').split('\0');
      if (!/(^|\/)opencode$/.test(args[0]) || !args.slice(1).includes('acp')) continue;
      const stat = fs.readFileSync(`${proc}/${pid}/stat`,'utf8');
      peers.push({pid:Number(pid),startTicks:stat.slice(stat.lastIndexOf(')')+2).split(' ')[19] || unknown});
    } catch { complete=false; }
  }
  return {tracerPid:Number(tracer),observedCount:peers.length,complete,peers};
}

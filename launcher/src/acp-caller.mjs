// RN diagnostic instrumentation; call-site labels come only from the hash-gated
// pinned provider-acp patch. No request payload or argument values are logged.
import fs from 'node:fs';
import crypto from 'node:crypto';
import { identity, makeLog } from './acp-metadata.mjs';
const ARMS = new Set(['trace', 'single-peer', 'probe-fix', 'probe-fix-15']);
export function readArm(file = '/opt/ondev/acp-diagnostic.json') {
  try {
    const config = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (config.schema !== 1 || !ARMS.has(config.arm)) throw new Error('Invalid ACP diagnostic arm');
    return config.arm;
  } catch (error) {
    if (error.code === 'ENOENT') return 'trace';
    throw error;
  }
}
export const arm = readArm();
export const probeFixEnabled = () => arm === 'probe-fix' || arm === 'probe-fix-15';
let writer;
export function diagnosticEvent(event, data = {}) {
  writer ??= makeLog('/tmp/ondev-acp', crypto.randomUUID());
  writer(event, { arm, callerProcess: identity(process.pid), ...data }, true);
}
const tags = new Set(['host:capability-probe', 'host:model-discovery', 'host:option-discovery',
  'host:session-construction', 'server:model-discovery', 'server:option-discovery', 'server:session-construction', 'host:session-rebuild', 'server:session-rebuild']);
export function callerEnv(env, tag, bundle, log = diagnosticEvent, operation = 'unknown') {
  const known = tags.has(tag);
  const caller = { tag: known ? tag : 'unknown', role: !known ? 'unknown' :
    /session-(construction|rebuild)$/.test(tag) ? 'chat' : 'discovery',
    operation: ['start','resume','fork'].includes(operation) ? operation : 'unknown',
    bundle, callId: crypto.randomUUID(), parent: identity(process.pid),
    // Hash only; raw stacks/paths from errors are never written.
    stackSHA256: crypto.createHash('sha256').update(new Error().stack || '').digest('hex') };
  log('caller-spawn', { caller });
  const result = { ...env, ONDEV_ACP_CALLER: JSON.stringify(caller) };
  // The timeout is worker-local, never an agent or contributed-shell setting.
  delete result.BB_ACP_PROBE_TIMEOUT_MS;
  return result;
}
export function skipDiagnosticSpawn(tag, agent, selectedArm = arm, log = diagnosticEvent) {
  const openCode = /(^|\/)opencode$/.test(agent?.command || '') && agent?.args?.includes('acp');
  if (selectedArm !== 'single-peer' || !openCode) return false;
  log('spawn-suppressed', { tag });
  return true;
}
export function daemonWorkerEnv(env, pluginId) {
  const result = stripProbeSetting(env);
  if (pluginId === 'provider-acp' && process.env.BB_ACP_PROBE_TIMEOUT_MS !== undefined) {
    result.BB_ACP_PROBE_TIMEOUT_MS = process.env.BB_ACP_PROBE_TIMEOUT_MS;
  }
  return result;
}
export function stripProbeSetting(env) {
  const result = { ...env }; delete result.BB_ACP_PROBE_TIMEOUT_MS; return result;
}

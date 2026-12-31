import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { gunzipSync } from 'node:zlib';

const ids = ['login-kit', 'play-review'];
const configUrl = 'https://raw.githubusercontent.com/nafnann6/CodeOndev/main/config.json';
const json = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const version = /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/;
function newer(a, b) {
  return version.test(a) && a.localeCompare(b, 'en', { numeric: true }) > 0;
}

export function compatible(id, entry, current) {
  return entry?.autoUpdate === true && typeof entry.version === 'string' &&
    newer(entry.version, current.version) && entry.bbVersion === current.bbVersion &&
    entry.pluginSdkVersion === current.pluginSdkVersion && /^[a-f0-9]{64}$/.test(entry.sha256) &&
    entry.url === 'https://github.com/nafnann6/CodeOndev/releases/download/bb-plugin-' +
      id + '-v' + entry.version + '/bb-plugin-' + id + '-' + entry.version + '.tgz';
}

export function unpack(id, entry, bytes, dir) {
  if (createHash('sha256').update(bytes).digest('hex') !== entry.sha256) throw Error('checksum mismatch');
  const tar = gunzipSync(bytes, { maxOutputLength: 16 * 1024 * 1024 });
  const run = (...args) => {
    const r = spawnSync('tar', args, { input: tar, encoding: 'utf8', timeout: 15000 });
    if (r.status !== 0) throw Error('invalid plugin archive');
    return r.stdout;
  };
  const files = run('-tvf', '-').trim().split('\n');
  if (!files.every(line => /^[-d].* package\/[\w./-]*$/.test(line) && !line.includes('..')))
    throw Error('unexpected archive entry');
  run('-xf', '-', '-C', dir, '--strip-components=1');
  const pkg = json(path.join(dir, 'package.json'));
  if (pkg.name !== 'bb-plugin-' + id || pkg.version !== entry.version) throw Error('wrong package');
  for (const side of ['app', 'server']) {
    const meta = json(path.join(dir, 'dist', side + '.meta.json'));
    if (meta.pluginId !== id || meta.pluginVersion !== entry.version ||
        meta.sdkVersion !== entry.pluginSdkVersion || meta.artifactFormatVersion !== 1 ||
        meta.builtWith.bbVersion !== entry.bbVersion || pkg.bb[side] !== './dist/' + side + '.js' ||
        !fs.statSync(path.join(dir, pkg.bb[side])).size) throw Error('incompatible bundle');
  }
  if (id === 'login-kit' && !fs.statSync(path.join(dir, 'skills/gh-oauth-login/scripts/openai-oauth-login.mjs')).size)
    throw Error('missing login CLI');
}

// BB installs local paths in place. Keep the previous directory through the live reload.
export async function activate(root, id, entry, bytes, reload) {
  const active = path.join(root, 'vendor', id);
  const staging = fs.mkdtempSync(active + '.stage-');
  const previous = staging + '.previous';
  try {
    unpack(id, entry, bytes, staging);
    fs.renameSync(active, previous);
    try {
      fs.renameSync(staging, active);
      await reload(id, entry.version);
    } catch (error) {
      if (fs.existsSync(active)) fs.renameSync(active, staging);
      fs.renameSync(previous, active);
      await reload(id, json(path.join(active, 'package.json')).version);
      throw error;
    }
    fs.rmSync(previous, { recursive: true });
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

function pluginManifest(config, debug) {
  const record = value => value && typeof value === 'object' && !Array.isArray(value);
  if (!debug || !record(config?.debug)) return config;
  const overrides = config.debug;
  const result = { ...config, ...overrides };
  if (record(overrides.plugins)) {
    result.plugins = { ...config.plugins };
    for (const id of ids) {
      if (!Object.hasOwn(overrides.plugins, id)) continue;
      const entry = overrides.plugins[id];
      result.plugins[id] = record(entry) ? { ...config.plugins?.[id], ...entry } : entry;
    }
  }
  return result;
}

export async function startPlugins({ root, cache, cli, log, request = fetch }) {
  const debug = process.env.ONDEV_DEBUG_BUILD === '1';
  cache = path.join(cache, debug ? 'debug' : 'release');
  const defaults = json(path.join(root, 'defaults.json')).plugins;
  const list = async () => JSON.parse(await cli('list', '--json')).plugins;
  const installed = await list();
  const verify = async (id, expected) => {
    const plugin = (await list()).find(p => p.id === id);
    if (plugin?.status !== 'running' || plugin.version !== expected || !plugin.app?.bundle?.jsUrl)
      throw Error(id + ' failed to load ' + expected);
  };
  const reload = async (id, expected) => {
    await cli('reload', id);
    await verify(id, expected);
  };
  for (const id of ids) {
    const plugin = installed.find(p => p.id === id);
    const dir = path.join(root, 'vendor', id);
    if (!plugin || plugin.rootDir !== dir) await cli('install', 'path:' + dir, '--yes');
    if (!plugin?.enabled || plugin.rootDir !== dir) await cli('enable', id);
    // An adopted BB may already have a working downloaded version on disk.
    const local = json(path.join(dir, 'package.json')).version;
    if (plugin?.status === 'running' && plugin.version !== local) await cli('reload', id);
    if (plugin?.status === 'error') await cli('reload', id);
    await verify(id, local);
    const file = path.join(cache, id + '.json');
    if (!fs.existsSync(file)) continue;
    try {
      const { entry, data } = json(file);
      if (compatible(id, entry, defaults[id])) {
        if (local !== entry.version) await activate(root, id, entry, Buffer.from(data, 'base64'), reload);
        defaults[id] = entry;
      }
    } catch (e) {
      log(id + ' cache rejected: ' + e.message);
      await verify(id, defaults[id].version);
    }
  }
  log('Login Kit and Play Review running');
  return async () => {
    const get = async url => {
      const r = await request(url, { signal: AbortSignal.timeout(15000), cache: 'no-store' });
      if (!r.ok) throw Error('HTTP ' + r.status);
      return r;
    };
    const manifest = pluginManifest(await (await get(configUrl + '?plugins=' + Date.now())).json(), debug);
    if (manifest?.pluginManifestVersion !== 1) return;
    for (const id of ids) {
      const entry = manifest.plugins?.[id];
      if (!compatible(id, entry, defaults[id])) continue;
      try {
        const bytes = Buffer.from(await (await get(entry.url)).arrayBuffer());
        fs.mkdirSync(cache, { recursive: true });
        const file = path.join(cache, id + '.json');
        fs.writeFileSync(file + '.new', JSON.stringify({ entry, data: bytes.toString('base64') }));
        await activate(root, id, entry, bytes, reload);
        fs.renameSync(file + '.new', file);
        defaults[id] = entry;
        log(id + ' updated to ' + entry.version);
      } catch (e) { log(id + ' update rejected: ' + e.message); }
    }
  };
}

import { startPlugins } from './plugins.js';
import fs from 'node:fs';
import net from 'node:net';
import http from 'node:http';
import readline from 'node:readline';
import { spawn, spawnSync } from 'node:child_process';
import { config, defaultPath, bbUrl, nowIso } from './config.js';
import { clearOpenAiAuth } from './setup.js';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function portOccupied(port, timeoutMs) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs || 400);
    socket.once('connect', () => finish(true));
    // Unknown socket state cannot establish that it is safe to bind.
    socket.once('timeout', () => finish(true));
    socket.once('error', (error) => finish(error.code !== 'ECONNREFUSED'));
  });
}

// A listening socket can belong to a frozen process. Require a complete
// API response within one wall-clock deadline, including a stalled body.
function probeHttp(port, path, validate, expectedStatus = 200, timeoutMs = 2000) {
  return new Promise((resolve) => {
    const finish = (ok) => {
      clearTimeout(timer);
      resolve(ok);
      request.destroy();
    };
    const request = http.get({ host: '127.0.0.1', port, path, agent: false }, (response) => {
      if (response.statusCode !== expectedStatus) return finish(false);
      let body = '';
      response.on('error', () => finish(false));
      response.on('data', (chunk) => {
        if (!validate) return;
        body += chunk;
        if (body.length > 16384) finish(false);
      });
      response.on('end', () => {
        try { finish(response.complete && (!validate || validate(JSON.parse(body)))); }
        catch { finish(false); }
      });
    });
    const timer = setTimeout(() => finish(false), timeoutMs);
    request.on('error', () => finish(false));
  });
}

function live(child) {
  return child?.pid && child.exitCode === null && child.signalCode === null;
}

function waitForExit(child, ms) {
  if (!live(child)) return true;
  return new Promise((resolve) => {
    const exited = () => { clearTimeout(timer); resolve(true); };
    const timer = setTimeout(() => {
      child.off('exit', exited);
      resolve(!live(child));
    }, ms);
    child.once('exit', exited);
  });
}

function truncateLine(line) {
  const clean = String(line).replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '').trimEnd();
  return clean.length > 400 ? clean.slice(0, 400) + '...' : clean;
}

function describeCli(result) {
  if (result.ok) return 'ok';
  const text = (result.stderr || result.stdout || 'failed').split('\n').filter(Boolean)[0] || 'failed';
  return (result.timedOut ? 'timed out: ' : 'failed: ') + text.slice(0, 300);
}

class Supervisor {
  constructor() {
    this.children = new Map();
    this.logs = { opencode: [], bb: [], configure: [] };
    this.opencode = { state: 'stopped', pid: null, port: config.opencodePort, error: '' };
    this.bb = { state: 'stopped', pid: null, port: config.bbPort, error: '' };
    this.ready = false;
    this.phase = 'Starting';
    this.error = '';
    this.configured = false;
    this.starting = false;
    this.stopping = false;
    this.failures = { bb: 0, opencode: 0 };
    this.attempts = { bb: [], opencode: [] };
    this.generation = 0;
    this.configuration = null;
    this.restartingOpencode = false;
    this.healthTimer = null;
    this.checkingHealth = false;
    this.startedAt = '';
  }

  snapshot() {
    return {
      ready: this.ready,
      phase: this.phase,
      error: this.error,
      configured: this.configured,
      startedAt: this.startedAt,
      bbUrl: bbUrl(),
      opencode: { ...this.opencode },
      bb: { ...this.bb },
      logs: {
        opencode: this.logs.opencode.slice(-40),
        bb: this.logs.bb.slice(-40),
        configure: this.logs.configure.slice(-20)
      }
    };
  }

  log(channel, line) {
    if (!line) return;
    const target = this.logs[channel] || this.logs.bb;
    target.push(truncateLine(line));
    if (target.length > config.logLimit) target.splice(0, target.length - config.logLimit);
    this.writeLogFile(channel, line);
  }

  writeLogFile(channel, line) {
    try {
      fs.appendFileSync('/tmp/ondev-' + channel + '.log', truncateLine(line) + '\n');
    } catch { /* logging must never break boot */ }
  }

  childEnv() {
    return {
      ...process.env,
      HOME: config.home,
      PATH: defaultPath,
      LANG: 'C.UTF-8',
      LC_ALL: 'C.UTF-8',
      TERM: 'xterm-256color',
      BB_TELEMETRY: 'false',
      BB_DATA_DIR: config.bbDataDir,
      BB_LOGIN_KIT_TARGETS: 'codex,opencode',
      CODEX_HOME: '/root/.codex',
      BB_SERVER_URL: 'http://127.0.0.1:' + config.bbPort,
      NODE_OPTIONS: '--max-old-space-size=768'
    };
  }

  spawnChild(name, command, args) {
    const env = this.childEnv();
    // BB stamps missing onboarding state before serving the first system config.
    // A later settings write races the WebView and depends on provider discovery.
    if (name === 'bb') env.BB_SKIP_ONBOARDING = '1';
    this.log(name, '=== ' + nowIso() + ' starting ' + command + ' ' + args.join(' ') + ' ===');
    const child = spawn(command, args, {
      env,
      cwd: env.HOME,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    this.children.set(name, child);
    const state = name === 'bb' ? this.bb : this.opencode;
    state.pid = child.pid || null;
    state.state = 'starting';
    state.error = '';

    for (const stream of [child.stdout, child.stderr]) {
      if (!stream) continue;
      const reader = readline.createInterface({ input: stream });
      reader.on('line', (line) => {
        if (name === 'opencode' && /server password/i.test(line)) return;
        this.log(name, line);
      });
    }

    const departed = (detail) => {
      this.log(name, detail);
      if (this.children.get(name) !== child) return;
      this.children.delete(name);
      state.pid = null;
      state.state = 'stopped';
      state.error = detail;
      this.ready = false;
      if (!this.stopping) this.phase = 'Waiting for ' + name;
    };
    child.on('error', (error) => {
      if (!child.pid) departed('spawn error: ' + error.message);
      else this.log(name, error.message);
    });
    child.once('exit', (code, signal) => departed('exited code=' + code + ' signal=' + signal));

    return child;
  }

  async healthy(name) {
    // 2.2.7 serves the HTML shell at /global/health. Its actual API
    // challenges anonymous requests. Verify that specific response without
    // supplying credentials. This tests liveness, not a provider round trip.
    if (name === 'opencode') {
      return probeHttp(config.opencodePort, '/api/', body => body?._tag === 'UnauthorizedError', 401);
    }
    const [api, page] = await Promise.all([
      probeHttp(config.bbPort, '/health', body => body?.ok === true), probeHttp(config.bbPort, '/')
    ]);
    return api && page;
  }

  running(name) {
    const child = this.children.get(name);
    Object.assign(this[name], { state: 'running', pid: live(child) ? child.pid : null, error: '' });
    this.failures[name] = 0;
  }

  async stopChild(name, child) {
    if (this.children.get(name) !== child) throw new Error(name + ' ownership changed');
    if (live(child)) {
      child.kill('SIGTERM');
      // BB 0.49 gives its nested server/daemon 5 s before forcing exit.
      // Keep the detached group anchored by the live child until escalation.
      if (!(await waitForExit(child, name === 'bb' ? 6500 : 2000))) {
        if (live(child) && this.children.get(name) === child) {
          try { process.kill(-child.pid, 'SIGKILL'); }
          catch { child.kill('SIGKILL'); }
        }
        if (!(await waitForExit(child, 3000))) throw new Error(name + ' shutdown not confirmed');
      }
    }
    this.log(name, 'confirmed child exit pid=' + child.pid);
  }

  async startService(name) {
    const generation = this.generation;
    const state = this[name];
    const bb = name === 'bb';
    if (await this.healthy(name)) {
      if (generation === this.generation) this.running(name);
      return;
    }
    if (this.stopping || generation !== this.generation) return;
    // A replacement supervisor may have no handle for an adopted listener.
    // Never signal it by port/PID or launch a competing child.
    if (!(await portOccupied(state.port)) && !live(this.children.get(name))) {
      if (this.stopping || generation !== this.generation) return;
      if (bb) this.clearStaleLock();
      this.spawnChild(name, bb ? 'bb-app' : 'opencode', bb ? [
        '--data-dir', config.bbDataDir, '--server-bind-host', '127.0.0.1',
        '--server-port', String(state.port), '--no-in-app-updates'
      ] : ['serve', '--hostname', '127.0.0.1', '--port', String(state.port)]);
    }
    const deadline = Date.now() + (bb ? config.readyTimeoutMs : 40000);
    while (!this.stopping && generation === this.generation && Date.now() < deadline) {
      if (await this.healthy(name)) {
        if (generation === this.generation) this.running(name);
        return;
      }
      if (!live(this.children.get(name)) && !(await portOccupied(state.port))) break;
      await sleep(400);
    }
    throw new Error(name + ' did not answer on ' + state.port);
  }

  startBb() { return this.startService('bb'); }
  startOpencode() { return this.startService('opencode'); }

  clearStaleLock() {
    const lock = '/root/.bb/daemon.lock';
    try {
      if (!fs.existsSync(lock)) return;
      const holders = spawnSync('pgrep', ['-f', 'bb-app'], { encoding: 'utf8' });
      if ((holders.stdout || '').trim() !== '') return;
      fs.unlinkSync(lock);
      this.log('configure', 'cleared stale daemon.lock');
    } catch (error) {
      this.log('configure', 'lock check failed: ' + error.message);
    }
  }

  runCli(command, args, timeoutMs) {
    return new Promise((resolve) => {
      const limit = timeoutMs || 30000;
      let settled = false;
      const child = spawn(command, args, {
        env: this.childEnv(),
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true
      });
      let stdout = '';
      let stderr = '';
      const finish = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };
      const killGroup = () => {
        try { process.kill(-child.pid, 'SIGKILL'); } catch {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
        }
      };
      const timer = setTimeout(() => {
        killGroup();
        finish({
          ok: false,
          timedOut: true,
          stdout: stdout.trim(),
          stderr: (stderr.trim() + ' timed out after ' + limit + 'ms').trim(),
        });
      }, limit);
      child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
      child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
      child.once('error', (error) => {
        finish({ ok: false, stdout: stdout.trim(), stderr: error.message });
      });
      child.once('exit', (code) => {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* group already gone */ }
        finish({ ok: code === 0, stdout: stdout.trim(), stderr: stderr.trim() });
      });
    });
  }

  configureBb() {
    if (!this.configuration) {
      this.configuration = this.applyConfiguration().finally(() => { this.configuration = null; });
    }
    return this.configuration;
  }

  async applyConfiguration() {
    this.log('configure', 'configure start codex=' + fs.existsSync('/root/.codex/auth.json'));
    await this.disableGithubStar();
    this.phase = 'Configuring OpenCode provider';
    const enable = await this.runCli('bb', ['plugin', 'enable', 'provider-acp'], 30000);
    this.log('configure', 'plugin enable provider-acp: ' + describeCli(enable));

    let providerReady = false;
    let lastList = '';
    for (let attempt = 1; attempt <= 4 && !providerReady; attempt += 1) {
      const list = await this.runCli('bb', ['provider', 'list'], 15000);
      lastList = describeCli(list);
      this.log('configure', 'provider list #' + attempt + ': ' + lastList);
      providerReady = list.ok && list.stdout.includes('acp-opencode');
      if (!providerReady) await sleep(1500);
    }
    if (!providerReady) {
      throw new Error('acp-opencode provider did not register (provider list: ' + lastList + ')');
    }
    this.log('configure', 'acp-opencode registered');

    const codexSignedIn = fs.existsSync('/root/.codex/auth.json');
    const providerOrder = codexSignedIn
      ? '["codex","acp-opencode"]'
      : '["acp-opencode"]';
    const defaultProvider = 'acp-opencode';
    this.log('configure', 'codex auth.json present=' + codexSignedIn + ' default=' + defaultProvider);

    const defaults = [
      ['providerOrder', providerOrder],
      ['defaultProviderId', defaultProvider],
      ['telemetryEnabled', 'false']
    ];
    for (const [key, value] of defaults) {
      const result = await this.runCli('bb', ['settings', 'general', key, value], 20000);
      this.log('configure', 'settings ' + key + ': ' + describeCli(result));
    }

    await this.configurePush();

    const projects = await this.runCli('bb', ['project', 'list', '--json'], 20000);
    this.log('configure', 'project list: ' + describeCli(projects));
    if (projects.ok && projects.stdout.trim() === '[]') {
      const created = await this.runCli('bb', ['project', 'create', '--name', 'Workspace', '--root', config.workspace], 30000);
      this.log('configure', 'project create: ' + describeCli(created));
    }
    this.configured = true;
    this.error = '';
    if (this.ready) this.phase = 'Ready';
    this.log('configure', 'configure done');
  }

  async disableGithubStar() {
    const disabled = await this.runCli(
      'bb',
      ['plugin', 'disable', 'bb--github-star'],
      30000,
    );
    const detail = describeCli(disabled);
    if (disabled.ok || detail.includes('unknown plugin')) return;
    this.log('configure', 'github-star plugin disable: ' + detail);
  }

  async configurePlugins() {
    const log = line => this.log('configure', line);
    this.checkPluginUpdates = await startPlugins({
      root: config.projectRoot,
      cache: config.bbDataDir + '/ondev-plugins',
      cli: async (...args) => {
        const result = await this.runCli('bb', ['plugin', ...args], 120000);
        if (!result.ok) throw Error('Plugin ' + args[0] + ': ' + describeCli(result));
        return result.stdout;
      },
      log
    });
  }

  async configurePush() {
    const port = Number.parseInt(process.env.ONDEV_PUSH_PORT ?? '', 10);
    if (!Number.isFinite(port) || port <= 0) {
      this.log('configure', 'push endpoint: no local port');
      return;
    }
    const enable = await this.runCli('bb', ['plugin', 'enable', 'push-notifications'], 30000);
    this.log('configure', 'push plugin enable: ' + (enable.ok ? 'ok' : enable.stderr || 'failed'));
    const settings = [
      ['expoPushUrl', 'http://127.0.0.1:' + port],
      ['mobileEnabled', 'true']
    ];
    for (const [key, value] of settings) {
      const result = await this.runCli(
        'bb',
        ['plugin', 'config', 'push-notifications', 'set', key, value],
        20000,
      );
      this.log('configure', 'push ' + key + ': ' + (result.ok ? 'ok' : result.stderr || 'failed'));
    }
    const device = await this.runCli(
      'bb',
      ['push-notifications', 'add', '--token', 'ExponentPushToken[codex-ondev-local]', '--platform', 'android', '--label', 'Codex ondev', '--json'],
      20000,
    );
    this.log('configure', 'push device: ' + (device.ok ? 'ok' : device.stderr || 'failed'));
  }

  async start() {
    if (this.starting || this.stopping) return;
    const generation = this.generation;
    this.starting = true;
    this.needsConfiguration = true;
    this.configured = false;
    this.startedAt = nowIso();
    this.startHealthWatch();
    this.error = '';
    this.ready = false;
    try {
      this.phase = 'Starting OpenCode';
      await this.startOpencode();
      if (generation !== this.generation) return;
      this.phase = 'Starting bb web UI';
      await this.startBb();
      if (generation !== this.generation) return;
      this.phase = 'Loading plugins';
      await this.configurePlugins();
      if (generation !== this.generation) return;
      this.ready = true;
      this.phase = 'Configuring bb';
      this.configureAfterStart();
    } catch (error) {
      this.error = error.message;
      this.phase = 'Failed';
      this.log('configure', 'start failed: ' + error.message);
    } finally {
      this.starting = false;
    }
  }

  configureAfterStart() {
    this.needsConfiguration = false;
    this.configured = false;
    this.configureBb().catch((error) => {
      this.error = 'Setup did not finish: ' + error.message;
      this.phase = 'bb ready, setup incomplete';
      this.log('configure', this.error);
    });
  }

  async stop() {
    this.stopping = true;
    this.generation++;
    clearInterval(this.healthTimer);
    this.healthTimer = null;
    this.ready = false;
    try {
      await Promise.all([...this.children].map(([name, child]) => this.stopChild(name, child)));
    } finally {
      this.stopping = false;
    }
  }

  async restart() {
    await this.stop();
    await sleep(700);
    await this.start();
  }

  /**
   * The supervisor may have adopted bb and OpenCode that another launcher
   * spawned, so nothing would notice their death. Probe both ports and restart
   * whatever stopped answering.
   */
  startHealthWatch() {
    if (this.healthTimer) return;
    this.healthTimer = setInterval(() => {
      this.checkHealth().catch((error) => {
        this.log('configure', 'health check failed: ' + error.message);
      });
    }, 5000);
    if (this.healthTimer.unref) this.healthTimer.unref();
  }

  async checkHealth() {
    if (this.checkingHealth || this.stopping || this.starting || this.restartingOpencode) return;
    this.checkingHealth = true;
    const generation = this.generation;
    try {
      const names = ['opencode', 'bb'];
      const samples = await Promise.all(names.map((name) => this.healthy(name)));
      if (generation !== this.generation) return;
      for (const [i, name] of names.entries()) {
        if (samples[i]) this.running(name);
        else {
          this.failures[name]++;
          this[name].state = 'unresponsive';
          this[name].error = 'Health check failed';
        }
      }
      if (samples.every(Boolean) && this.needsConfiguration && !this.checkPluginUpdates) {
        await this.configurePlugins();
      }
      this.ready = samples.every(Boolean);
      if (this.ready) {
        if (this.needsConfiguration) this.configureAfterStart();
        if (this.configured) {
          this.phase = 'Ready';
          this.error = '';
        }
        return;
      }
      for (const name of names) {
        if (this.failures[name] < 3 || generation !== this.generation) continue;
        if (await this.healthy(name)) {
          if (generation !== this.generation) return;
          this.running(name);
          continue;
        }
        if (generation !== this.generation) return;
        const attempts = this.attempts[name] = this.attempts[name].filter(t => Date.now() - t < 120000);
        if (attempts.length >= 2) {
          this.error = name + ' recovery limit reached. Tap Retry.';
          this.phase = 'Recovery failed';
          continue;
        }
        attempts.push(Date.now());
        this.failures[name] = 0;
        this.phase = 'Recovering ' + name;
        this.log(name, this.phase + ' after consecutive health failures');
        try {
          const child = this.children.get(name);
          if (live(child)) await this.stopChild(name, child);
          if (generation !== this.generation) return;
          if (await portOccupied(this[name].port)) throw new Error(name + ' listener still occupied');
          if (generation !== this.generation) return;
          await this.startService(name);
          if (name === 'bb' && generation === this.generation) this.configureAfterStart();
        } catch (error) {
          this.error = error.message;
          this.log(name, this.error);
        }
      }
      if (generation === this.generation && names.every(n => this[n].state === 'running')) {
        this.ready = true;
        if (this.configured) { this.phase = 'Ready'; this.error = ''; }
      }
    } finally {
      this.checkingHealth = false;
    }
  }

  /** Clears the ChatGPT/OpenAI login and returns to the free DeepSeek chain. */
  async logout() {
    const detail = await clearOpenAiAuth();
    const child = this.children.get('opencode');
    this.restartingOpencode = true;
    this.generation++;
    try {
      if (child) await this.stopChild('opencode', child);
      this.opencode.state = 'stopped';
      this.opencode.pid = null;
      await sleep(1200);
      await this.startOpencode();
      await this.startBb();
      await this.configureBb();
    } finally {
      this.restartingOpencode = false;
    }
    this.log(
      'configure',
      'signed out; codex=' + detail.codex + ' opencode=' + detail.opencode + ' model=' + detail.model,
    );
    return detail;
  }
}

export const supervisor = new Supervisor();

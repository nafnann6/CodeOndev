#!/usr/bin/env node
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const root = process.argv[2] || '.';
const outDir = path.join(root, 'screenshots');
const width = Number.parseInt(process.env.ONDEV_SHOT_WIDTH || '390', 10);
const height = Number.parseInt(process.env.ONDEV_SHOT_HEIGHT || '844', 10);

function findBrowser() {
  for (const candidate of ['chromium', 'chromium-browser', 'google-chrome', 'chrome']) {
    const which = spawnSync('sh', ['-c', 'command -v ' + candidate], { encoding: 'utf8' });
    if (which.status === 0 && which.stdout.trim()) return which.stdout.trim();
  }
  return '';
}

function serve(dir) {
  return new Promise((resolve) => {
    const server = http.createServer((request, response) => {
      const url = new URL(request.url, 'http://127.0.0.1');
      const file = path.join(dir, url.pathname === '/' ? 'index.html' : url.pathname);
      if (!file.startsWith(dir) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
        response.writeHead(404).end('not found');
        return;
      }
      response.writeHead(200, { 'content-type': contentType(file) }).end(fs.readFileSync(file));
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function contentType(file) {
  if (file.endsWith('.html')) return 'text/html; charset=utf-8';
  if (file.endsWith('.css')) return 'text/css';
  if (file.endsWith('.js') || file.endsWith('.mjs')) return 'text/javascript';
  if (file.endsWith('.png')) return 'image/png';
  if (file.endsWith('.jpg') || file.endsWith('.jpeg')) return 'image/jpeg';
  if (file.endsWith('.svg')) return 'image/svg+xml';
  if (file.endsWith('.json')) return 'application/json';
  return 'application/octet-stream';
}

function chromiumShot(browser, url, target) {
  const result = spawnSync(browser, [
    '--headless=new',
    '--disable-gpu',
    '--no-sandbox',
    '--hide-scrollbars',
    '--window-size=' + width + ',' + height,
    '--screenshot=' + target,
    url,
  ], { encoding: 'utf8', timeout: 60000 });
  return result.status === 0 && fs.existsSync(target) && fs.statSync(target).size > 0;
}

function shizuku(command) {
  const result = spawnSync('sh', ['-c', 'shizuku ' + JSON.stringify(command)], { encoding: 'utf8', timeout: 60000 });
  return result.status === 0 ? result.stdout : null;
}

function androidShot(url, target) {
  const status = spawnSync('sh', ['-c', 'shizuku status'], { encoding: 'utf8', timeout: 20000 });
  if (status.status !== 0) return false;
  spawnSync('sh', ['-c', 'shizuku ' + JSON.stringify('am start -a android.intent.action.VIEW -d ' + url)], { timeout: 30000 });
  spawnSync('sh', ['-c', 'sleep 5']);
  const capture = shizuku('screencap -p /data/local/tmp/ondev-shot.png');
  if (capture === null) return false;
  const bytes = shizuku('cat /data/local/tmp/ondev-shot.png');
  if (!bytes) return false;
  fs.writeFileSync(target, Buffer.from(bytes, 'binary'));
  shizuku('rm -f /data/local/tmp/ondev-shot.png');
  return fs.existsSync(target) && fs.statSync(target).size > 0;
}

async function main() {
  fs.mkdirSync(outDir, { recursive: true });
  const server = await serve(root);
  const port = server.address().port;
  const url = 'http://127.0.0.1:' + port + '/';
  const browser = findBrowser();
  const targets = ['screenshot-home.png', 'screenshot-1.png', 'screenshot-2.png'];
  let made = 0;
  for (const name of targets.slice(0, 2)) {
    const target = path.join(outDir, name);
    let ok = false;
    if (browser) ok = chromiumShot(browser, url, target);
    if (!ok) ok = androidShot(url, target);
    if (ok) {
      made += 1;
      console.log('saved ' + path.relative(root, target));
    }
  }
  server.close();
  if (made === 0) {
    console.error('No screenshot tool worked: install chromium or connect Shizuku, then rerun.');
    process.exitCode = 1;
    return;
  }
  console.log(made + ' screenshot(s) ready in ' + path.relative(root, outDir));
  console.log('Add them to README right after the intro paragraph, e.g.:');
  console.log('  ![gameplay screenshot](screenshots/screenshot-home.png)');
}

main();

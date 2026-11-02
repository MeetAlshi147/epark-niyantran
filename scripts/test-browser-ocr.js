const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

function getJson(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          resolve(JSON.parse(data));
        } catch (e) {
          reject(e);
        }
      });
    }).on('error', reject);
  });
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 1;
    this.callbacks = new Map();
  }

  async connect() {
    return new Promise((resolve, reject) => {
      this.ws.onopen = resolve;
      this.ws.onerror = reject;
      this.ws.onmessage = (event) => {
        const msg = JSON.parse(event.data);
        if (msg.id && this.callbacks.has(msg.id)) {
          const cb = this.callbacks.get(msg.id);
          this.callbacks.delete(msg.id);
          if (msg.error) cb.reject(new Error(msg.error.message));
          else cb.resolve(msg.result);
        }
      };
    });
  }

  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = this.id++;
      this.callbacks.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true
    });
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.text || res.exceptionDetails.exception.description);
    }
    return res.result ? res.result.value : undefined;
  }
}

async function run() {
  const targetUrl = process.env.TEST_URL || 'https://canary---epark-niyantran-iywg7jkdqa-el.a.run.app/#entry';
  console.log('1. Launching Google Chrome headless targeting:', targetUrl);
  const chrome = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', [
    '--headless=new',
    '--window-size=1280,900',
    '--remote-debugging-port=9222',
    '--user-data-dir=/tmp/chrome-profile-' + Date.now(),
    '--disable-gpu',
    '--no-sandbox',
    targetUrl
  ]);

  let targets = null;
  for (let i = 0; i < 20; i++) {
    await sleep(500);
    try {
      targets = await getJson('http://127.0.0.1:9222/json/list');
      if (targets && targets.length > 0) break;
    } catch (_) {}
  }

  if (!targets || targets.length === 0) {
    console.error('Failed to connect to Chrome CDP.');
    chrome.kill();
    process.exit(1);
  }

  const wsUrl = targets[0].webSocketDebuggerUrl;
  const client = new CdpClient(wsUrl);
  await client.connect();
  await client.send('Runtime.enable');
  await client.send('Page.enable');

  console.log('2. Navigating to', targetUrl);
  await client.send('Page.navigate', { url: targetUrl });
  await sleep(3500);

  // Switch to entry view
  await client.eval(`navigateTo('entry')`);
  await sleep(1000);

  console.log('3. Triggering OCR failure simulation on vehicle image...');
  const blankImage = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  await client.eval(`(async () => {
    navigateTo('entry');
    await processVehicleImage("${blankImage}");
    const el = document.getElementById('ocrEditForm');
    if (el) el.scrollIntoView({ behavior: 'instant', block: 'center' });
  })()`);
  await sleep(1500);

  console.log('4. Inspecting rendered HTML of OCR section...');
  const inspection = await client.eval(`(() => {
    const form = document.getElementById('ocrEditForm');
    const badge = document.getElementById('ocrConfidenceBadge');
    const plate = document.getElementById('plateNumberDisplay');
    const rect = form ? form.getBoundingClientRect() : null;
    return {
      formOuterHtml: form ? form.outerHTML : null,
      badgeText: badge ? badge.textContent : null,
      plateText: plate ? plate.textContent : null,
      rect
    };
  })()`);
  console.log('INSPECTION RESULT:', JSON.stringify(inspection, null, 2));

  chrome.kill();
  console.log('Done!');
}

run().catch(err => {
  console.error('Test execution failed:', err);
  process.exit(1);
});

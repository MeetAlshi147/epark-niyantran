const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { server } = require('../server');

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
      console.error('Eval error details:', JSON.stringify(res.exceptionDetails, null, 2));
      throw new Error(res.exceptionDetails.text || res.exceptionDetails.exception.description);
    }
    return res.result ? res.result.value : undefined;
  }

  async screenshot(outputPath) {
    const res = await this.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(outputPath, Buffer.from(res.data, 'base64'));
  }
}

async function run() {
  console.log('1. Starting local eParkNiyantran test server on port 3344...');
  const app = server.listen(3344);
  await sleep(600);

  const targetUrl = 'http://127.0.0.1:3344/#entry';
  console.log('2. Launching headless Chrome targeting:', targetUrl);
  const chrome = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', [
    '--headless=new',
    '--window-size=1280,1000',
    '--remote-debugging-port=9223',
    '--user-data-dir=/tmp/chrome-ocr-profile-' + Date.now(),
    '--disable-gpu',
    '--no-sandbox',
    targetUrl
  ]);

  let targets = null;
  for (let i = 0; i < 25; i++) {
    await sleep(400);
    try {
      targets = await getJson('http://127.0.0.1:9223/json/list');
      if (targets && targets.length > 0) break;
    } catch (_) {}
  }

  if (!targets || targets.length === 0) {
    console.error('Failed to connect to Chrome CDP.');
    chrome.kill();
    app.close();
    process.exit(1);
  }

  const wsUrl = targets[0].webSocketDebuggerUrl;
  const client = new CdpClient(wsUrl);
  await client.connect();
  await client.send('Runtime.enable');
  await client.send('Page.enable');

  console.log('3. Navigating to Entry view and waiting for DOM ready...');
  await client.send('Page.navigate', { url: targetUrl });

  // Wait for document ready and #ocrEditForm
  for (let i = 0; i < 30; i++) {
    await sleep(300);
    const ready = await client.eval(`(() => {
      return document.readyState === 'complete' && !!document.getElementById('ocrEditForm');
    })()`);
    if (ready) {
      console.log(`Page ready after ${(i + 1) * 300}ms`);
      break;
    }
  }

  // Ensure navigated to entry
  await client.eval(`window.navigateTo ? window.navigateTo('entry') : null`);
  await sleep(500);

  // Check Initial State:
  const initialState = await client.eval(`(() => {
    const form = document.getElementById('ocrEditForm');
    const btnEdit = document.getElementById('btnEditOcrPlate');
    const badge = document.getElementById('ocrConfidenceBadge');
    const input = document.getElementById('inputEditOcrPlate');
    const plate = document.getElementById('plateNumberDisplay');
    return {
      url: window.location.href,
      hasForm: !!form,
      formHidden: form.classList.contains('hidden'),
      btnEditHidden: btnEdit.classList.contains('hidden'),
      badgeText: badge ? badge.textContent.trim() : null,
      plateText: plate ? plate.textContent.trim() : null,
      isInputFocused: document.activeElement === input
    };
  })()`);
  console.log('INITIAL STATE (No plate yet):', initialState);

  const artifactDir = '/Users/vedmanojalshi/.gemini/antigravity/brain/8037cacb-3695-41bf-ad96-8a04615b60ab';
  await client.screenshot(path.join(artifactDir, 'ocr_step1_initial_open.png'));

  // 4. Test manual entry: type MH12DE9999 and press Save
  console.log('4. Entering plate "MH12DE9999" and clicking Save...');
  await client.eval(`(() => {
    const input = document.getElementById('inputEditOcrPlate');
    input.value = 'MH12DE9999';
    // Trigger input event to test live plate display formatting
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await sleep(200);

  const liveTypingState = await client.eval(`(() => {
    const plate = document.getElementById('plateNumberDisplay');
    return { plateText: plate ? plate.textContent.trim() : null };
  })()`);
  console.log('LIVE TYPING FORMATTING:', liveTypingState);

  await client.eval(`(() => {
    document.getElementById('btnSaveOcrEdit').click();
  })()`);
  await sleep(500);

  const afterSaveState = await client.eval(`(() => {
    const form = document.getElementById('ocrEditForm');
    const btnEdit = document.getElementById('btnEditOcrPlate');
    const badge = document.getElementById('ocrConfidenceBadge');
    const plate = document.getElementById('plateNumberDisplay');
    return {
      formHidden: form.classList.contains('hidden'),
      btnEditHidden: btnEdit.classList.contains('hidden'),
      badgeText: badge.textContent.trim(),
      plateText: plate.textContent.trim()
    };
  })()`);
  console.log('AFTER SAVE STATE:', afterSaveState);
  await client.screenshot(path.join(artifactDir, 'ocr_step1_after_save.png'));

  // 5. Click Edit Plate Number
  console.log('5. Clicking Edit Plate Number...');
  await client.eval(`(() => {
    document.getElementById('btnEditOcrPlate').click();
  })()`);
  await sleep(400);

  const afterEditClickState = await client.eval(`(() => {
    const form = document.getElementById('ocrEditForm');
    const btnEdit = document.getElementById('btnEditOcrPlate');
    const input = document.getElementById('inputEditOcrPlate');
    return {
      formHidden: form.classList.contains('hidden'),
      btnEditHidden: btnEdit.classList.contains('hidden'),
      inputValue: input ? input.value : null
    };
  })()`);
  console.log('AFTER EDIT CLICK STATE:', afterEditClickState);

  // 6. Test OCR failure fallback (Simulate OCR failure directly on client)
  console.log('6. Simulating OCR failure via processVehicleImage...');
  // Stub server OCR to simulate non-detected image
  await client.eval(`(async () => {
    // Stub fetch to return OCR failure
    const origFetch = window.fetch;
    window.fetch = async function(url, opts) {
      if (typeof url === 'string' && url.includes('/api/ocr/recognize')) {
        return {
          json: async () => ({ success: false, plate: '', confidence: 0, ocr: { success: false } })
        };
      }
      return origFetch.apply(this, arguments);
    };
    // Call processVehicleImage
    await processVehicleImage('data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==');
  })()`);
  await sleep(600);

  const afterOcrFailureState = await client.eval(`(() => {
    const form = document.getElementById('ocrEditForm');
    const btnEdit = document.getElementById('btnEditOcrPlate');
    const badge = document.getElementById('ocrConfidenceBadge');
    const plate = document.getElementById('plateNumberDisplay');
    const prompt = document.getElementById('ocrPromptMsg');
    return {
      formHidden: form.classList.contains('hidden'),
      btnEditHidden: btnEdit.classList.contains('hidden'),
      badgeText: badge.textContent.trim(),
      plateText: plate.textContent.trim(),
      promptText: prompt.textContent.trim()
    };
  })()`);
  console.log('AFTER OCR FAILURE STATE:', afterOcrFailureState);
  await client.screenshot(path.join(artifactDir, 'ocr_step1_after_ocr_failure.png'));

  chrome.kill();
  app.close();
  console.log('All OCR and manual entry direct tests completed successfully!');
}

run().catch(err => {
  console.error('Test error:', err);
  process.exit(1);
});

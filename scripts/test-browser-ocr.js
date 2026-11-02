const http = require('http');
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
  console.log('1. Launching Google Chrome headless with remote debugging...');
  const chrome = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', [
    '--headless=new',
    '--remote-debugging-port=9222',
    '--user-data-dir=/tmp/chrome-profile-' + Date.now(),
    '--disable-gpu',
    '--no-sandbox',
    'http://localhost:3000/#entry'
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
  console.log('2. Connected to Chrome CDP! WebSocket:', wsUrl);
  const client = new CdpClient(wsUrl);
  await client.connect();
  await client.send('Runtime.enable');
  await client.send('Page.enable');

  console.log('Navigating explicitly to http://localhost:3000/#entry...');
  await client.send('Page.navigate', { url: 'http://localhost:3000/#entry' });
  await sleep(3000);

  const currentUrl = await client.eval('window.location.href');
  console.log('Current URL in Chrome:', currentUrl);
  const docTitle = await client.eval('document.title');
  console.log('Document Title:', docTitle);
  const scriptsLoaded = await client.eval('Array.from(document.querySelectorAll("script")).map(s => s.src)');
  console.log('Loaded scripts:', scriptsLoaded);

  console.log('3. Checking initial page state on #entry...');
  const initialCheck = await client.eval(`({
    activeView: document.querySelector('.view-panel:not(.hidden)')?.id,
    plateDisplay: document.getElementById('plateNumberDisplay')?.textContent,
    badgeText: document.getElementById('ocrConfidenceBadge')?.textContent,
    ocrEditFormHidden: document.getElementById('ocrEditForm')?.classList.contains('hidden')
  })`);
  console.log('Initial State:', initialCheck);

  console.log('4. Testing OCR Failure: calling processVehicleImage with non-plate blank image...');
  // 1x1 blank image where OCR cannot detect any plate
  const blankImage = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

  const testResult = await client.eval(`(async () => {
    await processVehicleImage("${blankImage}");
    
    // Check DOM state after OCR failure
    const editForm = document.getElementById('ocrEditForm');
    const inputEdit = document.getElementById('inputEditOcrPlate');
    const promptMsg = document.getElementById('ocrPromptMsg');
    const badge = document.getElementById('ocrConfidenceBadge');
    const plateDisplay = document.getElementById('plateNumberDisplay');
    const isFocused = document.activeElement === inputEdit;

    return {
      editFormHidden: editForm ? editForm.classList.contains('hidden') : null,
      inputPlaceholder: inputEdit ? inputEdit.placeholder : null,
      inputValue: inputEdit ? inputEdit.value : null,
      promptText: promptMsg ? promptMsg.textContent.trim() : null,
      badgeText: badge ? badge.textContent.trim() : null,
      plateDisplayText: plateDisplay ? plateDisplay.textContent.trim() : null,
      isInputFocused: isFocused,
      wizardPlate: state.entryWizard.plate
    };
  })()`);

  console.log('Result after OCR failure:', testResult);

  console.log('5. Testing typing into input and live update...');
  const liveTypeResult = await client.eval(`(() => {
    const input = document.getElementById('inputEditOcrPlate');
    input.value = 'DL01AB9999';
    input.dispatchEvent(new Event('input'));
    return {
      inputValue: input.value,
      plateDisplay: document.getElementById('plateNumberDisplay')?.textContent
    };
  })()`);
  console.log('Result after live typing:', liveTypeResult);

  console.log('6. Testing saving plate via Enter key...');
  const enterSaveResult = await client.eval(`(() => {
    const input = document.getElementById('inputEditOcrPlate');
    const enterEvt = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true });
    input.dispatchEvent(enterEvt);
    return {
      wizardPlate: state.entryWizard.plate,
      editFormHidden: document.getElementById('ocrEditForm')?.classList.contains('hidden'),
      badgeText: document.getElementById('ocrConfidenceBadge')?.textContent
    };
  })()`);
  console.log('Result after Enter save:', enterSaveResult);

  chrome.kill();
  console.log('All automated browser tests completed successfully!');
}

run().catch(err => {
  console.error('Test execution failed:', err);
  process.exit(1);
});

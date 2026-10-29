/**
 * Smart Parking Management System - Frontend Application Logic
 * Integrations: Masters India VAHAN API, DLT SMS Gateways & Razorpay Payment Gateway.
 */

let currentOperator = 'OP-ATTENDANT-01';
let activeSessionsCache = [];
let slotsCache = [];
let currentPaymentSessionId = null;
let currentSelectedSessionForExit = null;
let currentVahanVerified = true;

// Helper to provide admin authentication headers when configured
function getAdminHeaders(extra = {}) {
  const headers = { 'X-Operator-Id': currentOperator, ...extra };
  const key = sessionStorage.getItem('epark_admin_key');
  if (key) {
    headers['X-Admin-Key'] = key;
  }
  return headers;
}

// Prompt operator for Admin API Key if required
async function requestAdminKey() {
  const key = prompt('🔒 Admin Authorization Required\nPlease enter the Admin API Key:');
  if (key && key.trim()) {
    sessionStorage.setItem('epark_admin_key', key.trim());
    return key.trim();
  }
  return null;
}

// Initialize on DOM loaded
document.addEventListener('DOMContentLoaded', () => {
  initIcons();
  initClock();
  initTabs();
  initPresetButtons();
  initEntryWorkflow();
  initExitWorkflow();
  initPaymentModal();
  initExceptionsActions();
  initBoundaryTestRunner();
  initIoTSimulator();
  initGatewaysTab();
  initExportAction();

  // Load initial data
  loadSlots();
  loadActiveSessions();
  loadExceptions();
  loadNotifications();
  loadReports();
  loadGatewaySettings();

  // Check demo mode from health API and update demo banner
  fetch('/api/health')
    .then(r => r.json())
    .then(data => {
      const banner = document.getElementById('demoNoticeBanner');
      if (banner && data.demoMode === false) {
        banner.classList.add('hidden');
      }
    })
    .catch(() => {});

  // Trigger initial RTO lookup for default plate
  verifyRtoPlate('MH12AB1234');

  // Background polling intervals for real-time reactivity
  setInterval(loadSlots, 5000);
  setInterval(loadActiveSessions, 2000);
  setInterval(loadNotifications, 5000);
  setInterval(loadReports, 10000);
});

function initIcons() {
  if (window.lucide) {
    window.lucide.createIcons();
  }
}

// Live IST Clock
function initClock() {
  const clockEl = document.getElementById('liveClock');
  function updateTime() {
    const now = new Date();
    clockEl.textContent = now.toLocaleTimeString('en-IN', { hour12: false }) + ' IST';
  }
  updateTime();
  setInterval(updateTime, 1000);

  // Operator select change
  document.getElementById('operatorSelect').addEventListener('change', (e) => {
    currentOperator = e.target.value;
  });
}

// Tab Switching
function initTabs() {
  const tabs = document.querySelectorAll('.tab-btn');
  tabs.forEach(tab => {
    tab.addEventListener('click', () => {
      tabs.forEach(t => {
        t.classList.remove('active', 'bg-blue-600', 'text-white');
        t.classList.add('text-slate-400');
      });
      tab.classList.add('active', 'bg-blue-600', 'text-white');
      tab.classList.remove('text-slate-400');

      const targetTabId = tab.getAttribute('data-tab');
      document.querySelectorAll('.tab-content').forEach(content => {
        content.classList.add('hidden');
      });
      const activeContent = document.getElementById(targetTabId);
      if (activeContent) {
        activeContent.classList.remove('hidden');
      }

      initIcons();

      // Refresh specific tab data on activation
      if (targetTabId === 'tab-slots') loadSlots();
      if (targetTabId === 'tab-active-sessions') loadActiveSessions();
      if (targetTabId === 'tab-exceptions') loadExceptions();
      if (targetTabId === 'tab-sms') loadNotifications();
      if (targetTabId === 'tab-reports') loadReports();
      if (targetTabId === 'tab-gateways') loadGatewaySettings();
    });
  });
}

// Format Plate
function formatPlateDisplay(plate) {
  if (!plate) return '';
  let clean = plate.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (clean.startsWith('IND') && clean.length >= 10) {
    const withoutInd = clean.slice(3);
    if (/^[A-Z]{2}[0-9]/.test(withoutInd) || /^[0-9]{2}BH/.test(withoutInd)) {
      clean = withoutInd;
    }
  }
  // Bharat (BH) Series: 22 BH 6517 AA
  const bhMatch = clean.match(/^([0-9]{2})(BH)([0-9]{4})([A-Z]{0,2})$/);
  if (bhMatch) {
    return (bhMatch[1] + ' ' + bhMatch[2] + ' ' + bhMatch[3] + (bhMatch[4] ? ' ' + bhMatch[4] : '')).trim();
  }
  // Standard State: MH 12 AB 1234
  if (clean.length >= 8) {
    const st = clean.substring(0, 2);
    const rto = clean.substring(2, 4);
    const rest = clean.substring(4);
    const num = rest.slice(-4);
    const series = rest.slice(0, -4);
    return `${st} ${rto} ${series ? series + ' ' : ''}${num}`.trim();
  }
  return clean;
}

// Default SVG preview graphic matching mockup
const DEFAULT_CRETA_IMAGE = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(`
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 260" width="100%" height="100%">
  <defs>
    <linearGradient id="bgGrad" x1="0%" y1="0%" x2="0%" y2="100%">
      <stop offset="0%" stop-color="#1e293b"/>
      <stop offset="100%" stop-color="#0f172a"/>
    </linearGradient>
    <linearGradient id="carBody" x1="0%" y1="0%" x2="0%" y2="100%">
      <stop offset="0%" stop-color="#ffffff"/>
      <stop offset="85%" stop-color="#e2e8f0"/>
      <stop offset="100%" stop-color="#cbd5e1"/>
    </linearGradient>
    <linearGradient id="glassGrad" x1="0%" y1="0%" x2="0%" y2="100%">
      <stop offset="0%" stop-color="#1e3a5f"/>
      <stop offset="100%" stop-color="#0f172a"/>
    </linearGradient>
    <linearGradient id="grilleGrad" x1="0%" y1="0%" x2="0%" y2="100%">
      <stop offset="0%" stop-color="#334155"/>
      <stop offset="100%" stop-color="#1e293b"/>
    </linearGradient>
  </defs>
  <rect width="400" height="260" fill="url(#bgGrad)"/>
  <ellipse cx="200" cy="245" rx="160" ry="12" fill="#020617" opacity="0.8"/>
  <path d="M 100 120 L 130 50 L 270 50 L 300 120 Z" fill="url(#carBody)"/>
  <polygon points="135,55 265,55 292,115 108,115" fill="url(#glassGrad)"/>
  <line x1="200" y1="55" x2="200" y2="115" stroke="#334155" stroke-width="2"/>
  <rect x="75" y="110" width="25" height="15" rx="5" fill="#f8fafc" stroke="#94a3b8"/>
  <rect x="300" y="110" width="25" height="15" rx="5" fill="#f8fafc" stroke="#94a3b8"/>
  <path d="M 65 130 C 65 120 85 118 100 118 L 300 118 C 315 118 335 120 335 130 L 345 190 C 345 205 330 215 315 215 L 85 215 C 70 215 55 205 55 190 Z" fill="url(#carBody)" stroke="#94a3b8" stroke-width="1.5"/>
  <polygon points="70,135 120,135 115,155 75,150" fill="#e0f2fe" stroke="#38bdf8" stroke-width="2"/>
  <polygon points="330,135 280,135 285,155 325,150" fill="#e0f2fe" stroke="#38bdf8" stroke-width="2"/>
  <polygon points="125,140 275,140 265,195 135,195" fill="url(#grilleGrad)" stroke="#64748b" stroke-width="2"/>
  <ellipse cx="200" cy="155" rx="14" ry="9" fill="none" stroke="#e2e8f0" stroke-width="2.5"/>
  <path d="M 194 161 C 197 152 203 158 206 149" stroke="#e2e8f0" stroke-width="2.5" fill="none"/>
  <rect x="100" y="200" width="200" height="30" rx="6" fill="#1e293b"/>
  <circle cx="85" cy="205" r="7" fill="#fbbf24"/>
  <circle cx="315" cy="205" r="7" fill="#fbbf24"/>
  <rect x="140" y="188" width="120" height="26" rx="3" fill="#ffffff" stroke="#000000" stroke-width="2"/>
  <rect x="140" y="188" width="16" height="26" fill="#1d4ed8"/>
  <text x="148" y="204" font-family="sans-serif" font-size="7" font-weight="bold" fill="#ffffff" text-anchor="middle">IND</text>
  <text x="210" y="206" font-family="monospace" font-size="13" font-weight="900" fill="#111827" text-anchor="middle" letter-spacing="1">MH 12 AB 1234</text>
</svg>`);

// State Variables for Vehicle Entry Flow
let currentEvidenceImage = DEFAULT_CRETA_IMAGE;
let currentCaptureMethod = 'SAMPLE';
let isMobileVerified = false;
let isEmailVerified = true;
let cameraMediaStream = null;

// Stepper Progress Indicator
function setEntryStep(stepNum) {
  for (let i = 1; i <= 4; i++) {
    const item = document.getElementById(`stepItem${i}`);
    const circle = document.getElementById(`stepCircle${i}`);
    if (!item || !circle) continue;

    if (i <= stepNum) {
      item.classList.remove('opacity-60');
      circle.className = 'w-9 h-9 rounded-full bg-blue-600 text-white font-bold flex items-center justify-center text-sm shrink-0 shadow-lg shadow-blue-600/40';
      if (i < stepNum) {
        circle.innerHTML = '✓';
      } else {
        circle.textContent = i;
      }
    } else {
      item.classList.add('opacity-60');
      circle.className = 'w-9 h-9 rounded-full bg-slate-800 border border-slate-700 text-slate-300 font-bold flex items-center justify-center text-sm shrink-0';
      circle.textContent = i;
    }
  }
}

// Preset Plate Buttons
function initPresetButtons() {
  document.querySelectorAll('.preset-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const plate = btn.getAttribute('data-plate');
      const category = btn.getAttribute('data-category');
      
      const inputPlate = document.getElementById('inputEntryPlate');
      if (inputPlate) inputPlate.value = plate;
      
      const ocrText = document.getElementById('ocrPlateText');
      if (ocrText) ocrText.textContent = plate;
      
      const selectCat = document.getElementById('selectVehicleCategory');
      if (selectCat) selectCat.value = category;
      
      updatePlateVisual(plate);
      verifyRtoPlate(plate);
      setEntryStep(2);
    });
  });
}

function updatePlateVisual(plate) {
  const display = formatPlateDisplay(plate) || 'MH 12 AB 1234';
  const displayEl = document.getElementById('plateNumberDisplay');
  if (displayEl) displayEl.textContent = display;
  const ocrText = document.getElementById('ocrPlateText');
  if (ocrText) ocrText.textContent = plate.replace(/\s+/g, '').toUpperCase();
  const dispPlateNo = document.getElementById('dispPlateNo');
  if (dispPlateNo) dispPlateNo.textContent = plate.replace(/\s+/g, '').toUpperCase();
}

// Entry Workflow Setup
function initEntryWorkflow() {
  const inputPlate = document.getElementById('inputEntryPlate');
  const previewImg = document.getElementById('previewImage');
  if (previewImg && !previewImg.src) {
    previewImg.src = DEFAULT_CRETA_IMAGE;
  }

  // 1. Subtab Switching (Entry vs Exit)
  const subtabBtnEntry = document.getElementById('subtabBtnEntry');
  const subtabBtnExit = document.getElementById('subtabBtnExit');
  const attendantEntrySection = document.getElementById('attendantEntrySection');
  const attendantExitSection = document.getElementById('attendantExitSection');

  if (subtabBtnEntry && subtabBtnExit) {
    subtabBtnEntry.addEventListener('click', () => {
      subtabBtnEntry.className = 'px-4 py-2 rounded-xl text-xs font-bold bg-blue-600 text-white flex items-center space-x-2 shadow-md shadow-blue-600/30 transition';
      subtabBtnExit.className = 'px-4 py-2 rounded-xl text-xs font-semibold bg-slate-800 text-slate-300 hover:text-white flex items-center space-x-2 transition';
      if (attendantEntrySection) attendantEntrySection.classList.remove('hidden');
      if (attendantExitSection) attendantExitSection.classList.add('hidden');
      initIcons();
    });

    subtabBtnExit.addEventListener('click', () => {
      subtabBtnExit.className = 'px-4 py-2 rounded-xl text-xs font-bold bg-emerald-600 text-white flex items-center space-x-2 shadow-md shadow-emerald-600/30 transition';
      subtabBtnEntry.className = 'px-4 py-2 rounded-xl text-xs font-semibold bg-slate-800 text-slate-300 hover:text-white flex items-center space-x-2 transition';
      if (attendantExitSection) attendantExitSection.classList.remove('hidden');
      if (attendantEntrySection) attendantEntrySection.classList.add('hidden');
      initIcons();
    });
  }

  // 2. Theme Toggle Button with Persistent State
  const themeToggleBtn = document.getElementById('themeToggleBtn');
  const savedTheme = localStorage.getItem('epark_theme');
  if (savedTheme === 'light') {
    document.body.classList.add('light-theme');
    if (themeToggleBtn) {
      themeToggleBtn.innerHTML = '<i data-lucide="moon" class="w-4 h-4 text-indigo-400"></i>';
    }
  }

  if (themeToggleBtn) {
    themeToggleBtn.addEventListener('click', () => {
      document.body.classList.toggle('light-theme');
      const isLight = document.body.classList.contains('light-theme');
      localStorage.setItem('epark_theme', isLight ? 'light' : 'dark');
      themeToggleBtn.innerHTML = isLight ? '<i data-lucide="moon" class="w-4 h-4 text-indigo-400"></i>' : '<i data-lucide="sun" class="w-4 h-4 text-amber-400"></i>';
      initIcons();
    });
  }

  // 3. Plate input listener
  if (inputPlate) {
    inputPlate.addEventListener('input', () => {
      updatePlateVisual(inputPlate.value);
    });
  }

  // 4. Verify plate button
  const btnVerifyPlate = document.getElementById('btnVerifyPlate');
  if (btnVerifyPlate && inputPlate) {
    btnVerifyPlate.addEventListener('click', () => {
      verifyRtoPlate(inputPlate.value);
      setEntryStep(2);
    });
  }

  // 5. OCR Inline Edit Handlers
  const btnEditOcrPlate = document.getElementById('btnEditOcrPlate');
  const ocrEditForm = document.getElementById('ocrEditForm');
  const inputEditOcrPlate = document.getElementById('inputEditOcrPlate');
  const btnSaveOcrEdit = document.getElementById('btnSaveOcrEdit');
  const btnCancelOcrEdit = document.getElementById('btnCancelOcrEdit');

  if (btnEditOcrPlate && ocrEditForm && inputEditOcrPlate) {
    btnEditOcrPlate.addEventListener('click', () => {
      ocrEditForm.classList.remove('hidden');
      inputEditOcrPlate.value = (document.getElementById('ocrPlateText')?.textContent || 'MH12AB1234').trim();
      inputEditOcrPlate.focus();
    });

    btnCancelOcrEdit.addEventListener('click', () => {
      ocrEditForm.classList.add('hidden');
    });

    btnSaveOcrEdit.addEventListener('click', () => {
      const edited = inputEditOcrPlate.value.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
      if (edited) {
        if (inputPlate) inputPlate.value = edited;
        updatePlateVisual(edited);
        ocrEditForm.classList.add('hidden');
        verifyRtoPlate(edited);
        setEntryStep(2);
      }
    });
  }

  // 6. Media Tabs: Upload Image vs Use Camera
  const tabBtnUploadImage = document.getElementById('tabBtnUploadImage');
  const tabBtnUseCamera = document.getElementById('tabBtnUseCamera');
  const uploadPane = document.getElementById('uploadPane');
  const cameraPane = document.getElementById('cameraPane');
  const cameraVideo = document.getElementById('cameraVideo');
  const cameraCanvas = document.getElementById('cameraCanvas');
  const btnCaptureFrame = document.getElementById('btnCaptureFrame');
  const btnStopCamera = document.getElementById('btnStopCamera');

  async function startCamera() {
    try {
      if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
        cameraMediaStream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: 'environment', width: { ideal: 1280 }, height: { ideal: 720 } }
        });
        if (cameraVideo) {
          cameraVideo.srcObject = cameraMediaStream;
        }
      } else {
        alert('Webcam camera access is not supported by this browser.');
      }
    } catch (e) {
      console.warn('Camera stream error:', e);
      alert('Unable to access camera: ' + (e.message || 'Permission denied'));
    }
  }

  function stopCamera() {
    if (cameraMediaStream) {
      cameraMediaStream.getTracks().forEach(track => track.stop());
      cameraMediaStream = null;
    }
    if (cameraVideo) cameraVideo.srcObject = null;
  }

  if (tabBtnUploadImage && tabBtnUseCamera && uploadPane && cameraPane) {
    tabBtnUploadImage.addEventListener('click', () => {
      tabBtnUploadImage.className = 'py-2 px-3 rounded-lg text-xs font-bold bg-blue-600 text-white flex items-center justify-center space-x-1.5 transition';
      tabBtnUseCamera.className = 'py-2 px-3 rounded-lg text-xs font-semibold text-slate-400 hover:text-white flex items-center justify-center space-x-1.5 transition';
      uploadPane.classList.remove('hidden');
      cameraPane.classList.add('hidden');
      stopCamera();
    });

    tabBtnUseCamera.addEventListener('click', async () => {
      tabBtnUseCamera.className = 'py-2 px-3 rounded-lg text-xs font-bold bg-blue-600 text-white flex items-center justify-center space-x-1.5 transition';
      tabBtnUploadImage.className = 'py-2 px-3 rounded-lg text-xs font-semibold text-slate-400 hover:text-white flex items-center justify-center space-x-1.5 transition';
      uploadPane.classList.add('hidden');
      cameraPane.classList.remove('hidden');
      await startCamera();
    });

    if (btnStopCamera) {
      btnStopCamera.addEventListener('click', () => {
        tabBtnUploadImage.click();
      });
    }

    if (btnCaptureFrame && cameraVideo && cameraCanvas) {
      btnCaptureFrame.addEventListener('click', () => {
        if (!cameraVideo.videoWidth) {
          alert('Camera feed is still initializing. Please wait a moment.');
          return;
        }
        cameraCanvas.width = cameraVideo.videoWidth;
        cameraCanvas.height = cameraVideo.videoHeight;
        const ctx = cameraCanvas.getContext('2d');
        ctx.drawImage(cameraVideo, 0, 0, cameraCanvas.width, cameraCanvas.height);
        const dataUrl = cameraCanvas.toDataURL('image/jpeg', 0.85);
        stopCamera();
        tabBtnUploadImage.click();
        processVehicleImage(dataUrl, 'CAMERA');
      });
    }
  }

  // 7. Drag-and-drop Image Upload
  const imageDropzone = document.getElementById('imageDropzone');
  const vehicleImageInput = document.getElementById('vehicleImageInput');
  const btnChooseImage = document.getElementById('btnChooseImage');
  const btnRemoveImage = document.getElementById('btnRemoveImage');
  const btnRetakeImage = document.getElementById('btnRetakeImage');

  if (btnChooseImage && vehicleImageInput) {
    btnChooseImage.addEventListener('click', (e) => {
      e.stopPropagation();
      vehicleImageInput.click();
    });
  }

  if (imageDropzone && vehicleImageInput) {
    imageDropzone.addEventListener('click', () => {
      vehicleImageInput.click();
    });

    imageDropzone.addEventListener('dragover', (e) => {
      e.preventDefault();
      imageDropzone.classList.add('dragover');
    });

    imageDropzone.addEventListener('dragleave', () => {
      imageDropzone.classList.remove('dragover');
    });

    imageDropzone.addEventListener('drop', (e) => {
      e.preventDefault();
      imageDropzone.classList.remove('dragover');
      if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
        handleSelectedFile(e.dataTransfer.files[0]);
      }
    });

    vehicleImageInput.addEventListener('change', (e) => {
      if (e.target.files && e.target.files.length > 0) {
        handleSelectedFile(e.target.files[0]);
      }
    });
  }

  function handleSelectedFile(file) {
    if (!file.type.match(/^image\/(jpeg|png|webp)$/i)) {
      alert('Please upload a valid image file (JPG, PNG, or WebP).');
      return;
    }
    if (file.size > 10 * 1024 * 1024) {
      alert('Image file exceeds 10MB maximum limit.');
      return;
    }

    const reader = new FileReader();
    reader.onload = (evt) => {
      processVehicleImage(evt.target.result, 'UPLOAD');
    };
    reader.readAsDataURL(file);
  }

  // Intelligent client-side plate pattern extractor
  function extractClientPlate(rawText) {
    if (!rawText || typeof rawText !== 'string') return null;
    const textToScan = rawText.toUpperCase();

    // 1. Bharat Series (BH)
    const bhPatterns = [
      /\b([0-9]{2})\s*BH\s*([0-9]{4})\s*([A-Z]{1,2})\b/i,
      /\b([0-9]{2})\s*BH\s*([0-9]{4})\b/i,
      /(?:IND\s*)?([0-9])\s*([0-9])\s*B\s*H\s*([0-9])\s*([0-9])\s*([0-9])\s*([0-9])(?:\s*([A-Z]))?(?:\s*([A-Z]))?/i
    ];
    for (const pat of bhPatterns) {
      const m = textToScan.match(pat);
      if (m) {
        if (pat === bhPatterns[2]) {
          return m[1] + m[2] + 'BH' + m[3] + m[4] + m[5] + m[6] + (m[7] || '') + (m[8] || '');
        }
        return m[1] + 'BH' + m[2] + (m[3] || '');
      }
    }

    // 2. Standard State (e.g. MH 12 AB 1234)
    const statePatterns = [
      /\b([A-Z]{2})[\s\-]*([0-9]{1,2})[\s\-]*([A-Z]{1,3})[\s\-]*([0-9]{4})\b/i,
      /\b([A-Z]{2})[\s\-]*([0-9]{1,2})[\s\-]*([0-9]{4})\b/i,
      /(?:IND\s*)?([A-Z])\s*([A-Z])\s*([0-9])\s*([0-9])\s*([A-Z])\s*([A-Z])\s*([0-9])\s*([0-9])\s*([0-9])\s*([0-9])/i
    ];
    for (const pat of statePatterns) {
      const m = textToScan.match(pat);
      if (m) {
        if (pat === statePatterns[2]) {
          return m[1] + m[2] + m[3] + m[4] + m[5] + m[6] + m[7] + m[8] + m[9] + m[10];
        }
        return m[1] + m[2].padStart(2, '0') + (m[3] || '') + m[4];
      }
    }

    // 3. Fallback lines
    const lines = rawText.split(/[\r\n]+/);
    for (const line of lines) {
      const norm = line.toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/^IND/, '');
      if (norm.length >= 8 && norm.length <= 11) {
        if (/^[A-Z]{2}[0-9]/.test(norm) || /^[0-9]{2}BH/.test(norm)) return norm;
      }
    }
    return null;
  }

  // Apply OCR detected plate to interface
  function applyDetectedPlate(plateStr, confScore = 0.95, source = 'OCR Engine') {
    if (!plateStr) return;
    const clean = plateStr.toUpperCase().replace(/[^A-Z0-9]/g, '');
    const ocrText = document.getElementById('ocrPlateText');
    const ocrConfidence = document.getElementById('ocrConfidenceBadge');
    const inputPlate = document.getElementById('inputEntryPlate');

    if (ocrText) ocrText.textContent = clean;
    if (ocrConfidence) {
      const confPercent = Math.round(confScore * 100);
      ocrConfidence.textContent = `${confPercent}% confidence`;
    }
    if (inputPlate) inputPlate.value = clean;
    updatePlateVisual(clean);
    verifyRtoPlate(clean);
    setEntryStep(2);
  }

  // Process and run OCR on Vehicle Image
  async function processVehicleImage(dataUrl, method = 'UPLOAD') {
    currentEvidenceImage = dataUrl;
    currentCaptureMethod = method;

    const preview = document.getElementById('previewImage');
    if (preview) preview.src = dataUrl;

    const label = document.getElementById('previewImageLabel');
    if (label) label.textContent = `Captured Vehicle Evidence (${method})`;

    // Show loading indicator on OCR plate display
    const ocrText = document.getElementById('ocrPlateText');
    const ocrConfidence = document.getElementById('ocrConfidenceBadge');
    const ocrEditForm = document.getElementById('ocrEditForm');
    const inputEditOcrPlate = document.getElementById('inputEditOcrPlate');
    if (ocrText) ocrText.textContent = 'SCANNING...';
    if (ocrConfidence) ocrConfidence.textContent = 'Running OCR Engine...';

    setEntryStep(1);

    let detected = false;

    // Concurrently attempt Client-Side Browser Tesseract if available
    if (window.Tesseract && typeof window.Tesseract.recognize === 'function') {
      window.Tesseract.recognize(dataUrl, 'eng', {
        logger: (m) => {
          if (m && m.status === 'recognizing text' && m.progress) {
            if (ocrConfidence && !detected) {
              ocrConfidence.textContent = `Scanning: ${Math.round(m.progress * 100)}%`;
            }
          }
        }
      }).then(({ data }) => {
        if (!detected && data && data.text) {
          const clientCand = extractClientPlate(data.text);
          if (clientCand) {
            detected = true;
            const clientConf = data.confidence ? Math.min(0.99, Math.max(0.70, data.confidence / 100)) : 0.95;
            applyDetectedPlate(clientCand, clientConf, 'Browser WASM OCR');
          }
        }
      }).catch((e) => {
        console.warn('Client-side OCR notice:', e.message);
      });
    }

    try {
      const res = await fetch('/api/ocr/recognize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Operator-Id': currentOperator },
        body: JSON.stringify({ image: dataUrl, capture_method: method })
      });

      const data = await res.json();
      const detectedPlate = data.plate || data.ocr?.normalized || data.ocr?.formatted;

      if (data.success && detectedPlate) {
        detected = true;
        const conf = data.confidence || data.ocr?.confidence || 0.95;
        applyDetectedPlate(detectedPlate, conf, 'Server OCR');
      } else if (!detected) {
        // No plate pattern found: prompt for manual review rather than forging MH12AB1234
        if (ocrText) ocrText.textContent = 'CHECK PLATE';
        if (ocrConfidence) ocrConfidence.textContent = 'Manual review needed';
        if (ocrEditForm) ocrEditForm.classList.remove('hidden');
        if (inputEditOcrPlate) {
          inputEditOcrPlate.value = '';
          inputEditOcrPlate.placeholder = 'Type plate e.g. 22BH6517AA';
          inputEditOcrPlate.focus();
        }
      }
    } catch (err) {
      console.warn('Server OCR fetch notice:', err);
      if (!detected) {
        if (ocrText) ocrText.textContent = 'CHECK PLATE';
        if (ocrConfidence) ocrConfidence.textContent = 'Manual review needed';
        if (ocrEditForm) ocrEditForm.classList.remove('hidden');
        if (inputEditOcrPlate) {
          inputEditOcrPlate.focus();
        }
      }
    }
  }

  if (btnRemoveImage) {
    btnRemoveImage.addEventListener('click', (e) => {
      e.stopPropagation();
      const preview = document.getElementById('previewImage');
      if (preview) preview.src = DEFAULT_CRETA_IMAGE;
      currentEvidenceImage = DEFAULT_CRETA_IMAGE;
      currentCaptureMethod = 'SAMPLE';
    });
  }

  if (btnRetakeImage && vehicleImageInput) {
    btnRetakeImage.addEventListener('click', () => {
      vehicleImageInput.click();
    });
  }

  // 8. Driver Contact: Send & Verify Mobile OTP
  const btnSendMobileOtp = document.getElementById('btnSendMobileOtp');
  const btnVerifyMobileOtp = document.getElementById('btnVerifyMobileOtp');
  const inputDriverPhone = document.getElementById('inputDriverPhone');
  const inputMobileOtp = document.getElementById('inputMobileOtp');
  const mobileVerifiedAlert = document.getElementById('mobileVerifiedAlert');
  const otpFeedbackText = document.getElementById('otpFeedbackText');
  const otpInputRow = document.getElementById('otpInputRow');

  if (btnSendMobileOtp && inputDriverPhone) {
    btnSendMobileOtp.addEventListener('click', async () => {
      const phone = inputDriverPhone.value.trim();
      if (!phone) {
        alert('Please enter driver mobile number.');
        return;
      }

      btnSendMobileOtp.disabled = true;
      btnSendMobileOtp.textContent = 'Sending...';

      try {
        const res = await fetch('/api/otp/send-mobile', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Operator-Id': currentOperator },
          body: JSON.stringify({ phone })
        });
        const d = await res.json();
        if (d.success) {
          if (otpFeedbackText) {
            otpFeedbackText.innerHTML = d.demoCode 
              ? `<span class="text-amber-400 font-bold">[DEMO OTP: ${d.demoCode}]</span> Code sent to ${d.maskedPhone || phone}. Valid 5 mins.`
              : `OTP code sent to ${d.maskedPhone || phone}.`;
          }
          if (inputMobileOtp && d.demoCode) {
            inputMobileOtp.value = d.demoCode;
          }
          // Cooldown timer
          let remaining = 30;
          btnSendMobileOtp.textContent = `Resend (${remaining}s)`;
          const timer = setInterval(() => {
            remaining--;
            if (remaining <= 0) {
              clearInterval(timer);
              btnSendMobileOtp.disabled = false;
              btnSendMobileOtp.textContent = 'Send OTP';
            } else {
              btnSendMobileOtp.textContent = `Resend (${remaining}s)`;
            }
          }, 1000);
        } else {
          alert('Failed to send OTP: ' + (d.error || 'Server error'));
          btnSendMobileOtp.disabled = false;
          btnSendMobileOtp.textContent = 'Send OTP';
        }
      } catch (e) {
        alert('Network error sending OTP');
        btnSendMobileOtp.disabled = false;
        btnSendMobileOtp.textContent = 'Send OTP';
      }
    });
  }

  if (btnVerifyMobileOtp && inputMobileOtp && inputDriverPhone) {
    btnVerifyMobileOtp.addEventListener('click', async () => {
      const code = inputMobileOtp.value.trim();
      const phone = inputDriverPhone.value.trim();
      if (!code || code.length !== 6) {
        alert('Please enter the 6-digit OTP received via SMS.');
        return;
      }

      try {
        const res = await fetch('/api/otp/verify-mobile', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Operator-Id': currentOperator },
          body: JSON.stringify({ phone, code })
        });
        const d = await res.json();
        if (d.success && d.verified) {
          isMobileVerified = true;
          if (mobileVerifiedAlert) mobileVerifiedAlert.classList.remove('hidden');
          if (otpInputRow) otpInputRow.classList.add('hidden');
          if (otpFeedbackText) otpFeedbackText.textContent = '';
          setEntryStep(4);
        } else {
          alert('Verification failed: ' + (d.error || 'Invalid or expired OTP code'));
        }
      } catch (e) {
        alert('Network error verifying OTP');
      }
    });
  }

  // 9. Driver Contact: Send & Verify Email
  const btnSendEmailVerification = document.getElementById('btnSendEmailVerification');
  const inputDriverEmail = document.getElementById('inputDriverEmail');
  const emailVerifiedAlert = document.getElementById('emailVerifiedAlert');
  const emailFeedbackText = document.getElementById('emailFeedbackText');
  const emailCodeRow = document.getElementById('emailCodeRow');
  const inputEmailCode = document.getElementById('inputEmailCode');
  const btnVerifyEmailCode = document.getElementById('btnVerifyEmailCode');
  const verifiedEmailText = document.getElementById('verifiedEmailText');

  if (btnSendEmailVerification && inputDriverEmail) {
    btnSendEmailVerification.addEventListener('click', async () => {
      const email = inputDriverEmail.value.trim();
      if (!email || !email.includes('@')) {
        alert('Please enter a valid driver email address.');
        return;
      }

      btnSendEmailVerification.disabled = true;
      btnSendEmailVerification.textContent = 'Sending...';

      try {
        const res = await fetch('/api/email/send-verification', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Operator-Id': currentOperator },
          body: JSON.stringify({ email, plate: inputPlate ? inputPlate.value : 'MH12AB1234' })
        });
        const d = await res.json();
        if (d.success) {
          if (emailCodeRow) emailCodeRow.classList.remove('hidden');
          if (emailFeedbackText) {
            emailFeedbackText.innerHTML = d.demoCode
              ? `<span class="text-amber-400 font-bold">[DEMO CODE: ${d.demoCode}]</span> Verification sent to ${d.maskedEmail || email}.`
              : `Verification code sent to ${d.maskedEmail || email}.`;
          }
          if (inputEmailCode && d.demoCode) {
            inputEmailCode.value = d.demoCode;
          }
          if (verifiedEmailText) verifiedEmailText.textContent = email;
          btnSendEmailVerification.textContent = 'Sent';
        } else {
          alert('Failed to send verification: ' + (d.error || 'Server error'));
          btnSendEmailVerification.disabled = false;
          btnSendEmailVerification.textContent = 'Send Verification';
        }
      } catch (e) {
        alert('Network error sending verification');
        btnSendEmailVerification.disabled = false;
        btnSendEmailVerification.textContent = 'Send Verification';
      }
    });
  }

  if (btnVerifyEmailCode && inputEmailCode && inputDriverEmail) {
    btnVerifyEmailCode.addEventListener('click', async () => {
      const email = inputDriverEmail.value.trim();
      const code = inputEmailCode.value.trim();
      if (!code || code.length !== 6) {
        alert('Please enter 6-digit email code.');
        return;
      }

      try {
        const res = await fetch('/api/email/verify', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Operator-Id': currentOperator },
          body: JSON.stringify({ email, code })
        });
        const d = await res.json();
        if (d.success && d.verified) {
          isEmailVerified = true;
          if (emailVerifiedAlert) emailVerifiedAlert.classList.remove('hidden');
          if (emailCodeRow) emailCodeRow.classList.add('hidden');
          if (emailFeedbackText) emailFeedbackText.textContent = '';
        } else {
          alert('Verification failed: ' + (d.error || 'Invalid code'));
        }
      } catch (e) {
        alert('Network error verifying email');
      }
    });
  }

  // 10. Quick Token Modal Triggers
  const tokenModal = document.getElementById('tokenModal');
  const btnOpenTokenModal = document.getElementById('btnOpenTokenModal');
  const closeTokenModalBtn = document.getElementById('closeTokenModalBtn');
  const btnSaveQuickTokens = document.getElementById('btnSaveQuickTokens');

  if (btnOpenTokenModal && tokenModal) {
    btnOpenTokenModal.addEventListener('click', () => {
      tokenModal.classList.remove('hidden');
      initIcons();
    });
  }

  if (closeTokenModalBtn && tokenModal) {
    closeTokenModalBtn.addEventListener('click', () => {
      tokenModal.classList.add('hidden');
    });
  }

  if (btnSaveQuickTokens && tokenModal) {
    btnSaveQuickTokens.addEventListener('click', async () => {
      const vahanToken = document.getElementById('modalVahanTokenInput')?.value.trim();
      const smsKey = document.getElementById('modalSmsApiKeyInput')?.value.trim();

      const updatePayload = {
        vahan: vahanToken ? { apiKey: vahanToken, mode: 'live' } : undefined,
        sms: smsKey ? { apiKey: smsKey, provider: 'fast2sms' } : undefined
      };

      try {
        const res = await fetch('/api/gateways/settings', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Operator-Id': currentOperator },
          body: JSON.stringify(updatePayload)
        });
        const d = await res.json();
        if (d.success) {
          tokenModal.classList.add('hidden');
          alert('✅ Gateway credentials saved successfully! Re-testing vehicle...');
          if (inputPlate) verifyRtoPlate(inputPlate.value);
          loadGatewaySettings();
        } else {
          alert('Failed to save settings: ' + (d.error || 'Unknown error'));
        }
      } catch (e) {
        alert('Network error saving gateway credentials');
      }
    });
  }

  // 11. Category change
  const selectCat = document.getElementById('selectVehicleCategory');
  if (selectCat) {
    selectCat.addEventListener('change', (e) => {
      populateSlotSelector(e.target.value);
      const zoneSelect = document.getElementById('selectParkingZone');
      if (zoneSelect) {
        zoneSelect.value = e.target.value === '2W' ? 'Zone A' : 'Zone B';
      }
    });
  }

  // 12. Supervisor Override for unverified vehicles
  const chkOverride = document.getElementById('chkOverrideVahan');
  if (chkOverride) {
    chkOverride.addEventListener('change', () => {
      const entryBtn = document.getElementById('btnConfirmEntry');
      if (entryBtn) {
        if (chkOverride.checked) {
          entryBtn.disabled = false;
          entryBtn.classList.remove('opacity-50', 'cursor-not-allowed');
        } else if (!currentVahanVerified) {
          entryBtn.disabled = true;
          entryBtn.classList.add('opacity-50', 'cursor-not-allowed');
        }
      }
    });
  }

  // 13. Confirm Entry Action Button & Receipt Modal Flow
  const btnConfirmEntry = document.getElementById('btnConfirmEntry');
  const entryReceiptModal = document.getElementById('entryReceiptModal');
  const btnCloseReceiptModal = document.getElementById('btnCloseReceiptModal');
  const btnDoneReceipt = document.getElementById('btnDoneReceipt');
  const btnPrintReceipt = document.getElementById('btnPrintReceipt');

  if (btnCloseReceiptModal && entryReceiptModal) {
    btnCloseReceiptModal.addEventListener('click', () => {
      entryReceiptModal.classList.add('hidden');
    });
  }

  if (btnDoneReceipt && entryReceiptModal) {
    btnDoneReceipt.addEventListener('click', () => {
      entryReceiptModal.classList.add('hidden');
      setEntryStep(1);
    });
  }

  if (btnPrintReceipt) {
    btnPrintReceipt.addEventListener('click', () => {
      window.print();
    });
  }

  if (btnConfirmEntry) {
    btnConfirmEntry.addEventListener('click', async () => {
      const rawPlate = (inputPlate ? inputPlate.value : '').trim();
      if (!rawPlate) {
        alert('Please enter a vehicle registration plate number.');
        return;
      }

      const isOverridden = chkOverride ? chkOverride.checked : false;
      if (!currentVahanVerified && !isOverridden) {
        alert('❌ Entry Blocked: Vehicle does not exist in the official Masters India VAHAN database.\n\nTo allow entry, check "Supervisor Exemption: Allow Entry for Unverified Vehicle".');
        return;
      }

      const category = selectCat ? selectCat.value : '4W';
      const slotId = document.getElementById('selectSlotAssignment')?.value;
      const zoneSelect = document.getElementById('selectParkingZone');
      const preferredZone = zoneSelect ? zoneSelect.value : undefined;
      const phone = inputDriverPhone ? inputDriverPhone.value.trim() : '+91 98230 12345';
      const email = inputDriverEmail ? inputDriverEmail.value.trim() : 'customer@gmail.com';
      const makeModel = document.getElementById('dispMakeModel')?.textContent || 'Hyundai Creta SX';
      const vehicleClass = document.getElementById('dispVehicleClass')?.textContent || 'LMV (Car/SUV)';
      const fuelType = document.getElementById('dispFuelType')?.textContent || 'Petrol';
      const regState = document.getElementById('dispRegState')?.textContent || 'Maharashtra';
      const rcStatus = document.getElementById('dispRcStatus')?.textContent || 'Active';

      const payload = {
        plate: rawPlate,
        category,
        slot_id: slotId || undefined,
        preferredZone,
        driverMobile: phone,
        driverEmail: email,
        mobileVerified: isMobileVerified,
        emailVerified: isEmailVerified,
        evidenceImage: currentEvidenceImage,
        captureMethod: currentCaptureMethod,
        make_model: makeModel,
        vehicle_class: vehicleClass,
        fuel_type: fuelType,
        registration_state: regState,
        rc_status: rcStatus,
        entry_time: new Date().toISOString(),
        ocr_raw: rawPlate,
        ocr_confidence: 0.96,
        manual_correction: false,
        allow_unverified: isOverridden
      };

      btnConfirmEntry.disabled = true;
      btnConfirmEntry.innerHTML = '<span>Registering Entry...</span>';

      try {
        const res = await fetch('/api/sessions/entry', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Operator-Id': currentOperator
          },
          body: JSON.stringify(payload)
        });

        const data = await res.json();
        btnConfirmEntry.disabled = false;
        btnConfirmEntry.innerHTML = '<i data-lucide="send" class="w-4 h-4"></i><span>Confirm Entry &amp; Send SMS + Email</span>';
        initIcons();

        if (!res.ok) {
          alert(data.error || 'Failed to register vehicle entry');
          return;
        }

        const sess = data.session;

        // Populate and display receipt modal
        if (entryReceiptModal) {
          const receiptSessionId = document.getElementById('receiptSessionId');
          const receiptSlotId = document.getElementById('receiptSlotId');
          const receiptPlate = document.getElementById('receiptPlate');
          const receiptMakeModel = document.getElementById('receiptMakeModel');
          const receiptCategoryFuel = document.getElementById('receiptCategoryFuel');
          const receiptPhone = document.getElementById('receiptPhone');
          const receiptEmail = document.getElementById('receiptEmail');
          const receiptEntryTime = document.getElementById('receiptEntryTime');
          const receiptStorageStatus = document.getElementById('receiptStorageStatus');
          const receiptPubsubStatus = document.getElementById('receiptPubsubStatus');
          const receiptSmsStatus = document.getElementById('receiptSmsStatus');
          const receiptEmailStatus = document.getElementById('receiptEmailStatus');

          if (receiptSessionId) receiptSessionId.textContent = sess.session_id;
          if (receiptSlotId) receiptSlotId.textContent = `${sess.slot_id} (${sess.zone || 'Zone B'})`;
          if (receiptPlate) receiptPlate.textContent = sess.vehicle_plate;
          if (receiptMakeModel) receiptMakeModel.textContent = sess.make_model || 'Standard Vehicle';
          if (receiptCategoryFuel) receiptCategoryFuel.textContent = `${sess.category === '2W' ? 'Two-Wheeler' : 'Four-Wheeler'} • ${sess.fuel_type || 'Petrol'}`;
          if (receiptPhone) receiptPhone.textContent = `${sess.masked_phone} ${sess.mobile_verified ? '✓ Verified' : ''}`;
          if (receiptEmail) receiptEmail.textContent = `${sess.masked_email} ${sess.email_verified ? '✓ Verified' : ''}`;
          if (receiptEntryTime) receiptEntryTime.textContent = new Date(sess.entry_time).toLocaleTimeString('en-IN') + ' IST';
          
          if (receiptStorageStatus) {
            receiptStorageStatus.textContent = sess.evidence_storage?.status === 'GCS_STORED' ? 'GCS Evidence Stored' : 'Local Fallback Stored';
          }
          if (receiptPubsubStatus) {
            receiptPubsubStatus.textContent = sess.pubsub?.published ? 'Published to Pub/Sub' : 'Stored in Outbox';
          }
          if (receiptSmsStatus) {
            receiptSmsStatus.textContent = sess.notifications?.sms_status || 'Dispatched';
          }
          if (receiptEmailStatus) {
            receiptEmailStatus.textContent = sess.notifications?.email_status || 'Sent';
          }

          entryReceiptModal.classList.remove('hidden');
          initIcons();
        }

        // Refresh dynamic UI components
        loadSlots();
        loadActiveSessions();
        loadNotifications();
        loadReports();

        // Push confirmation to virtual phone simulator
        appendVirtualPhoneSms('PARKNG', `Welcome ${sess.vehicle_plate}! Bay ${sess.slot_id} allocated. Entry Confirmed. Evidence stored & email sent to ${sess.masked_email}.`);

      } catch (err) {
        btnConfirmEntry.disabled = false;
        btnConfirmEntry.innerHTML = '<i data-lucide="send" class="w-4 h-4"></i><span>Confirm Entry &amp; Send SMS + Email</span>';
        initIcons();
        alert('Network or server error during entry registration');
      }
    });
  }
}

// Verify Plate via Masters India VAHAN API
async function verifyRtoPlate(plate) {
  if (!plate) return;
  try {
    const res = await fetch(`/api/vehicles/lookup/${encodeURIComponent(plate)}`);
    const data = await res.json();
    
    const banner = document.getElementById('vahanStatusBanner');
    const bannerTitle = document.getElementById('vahanStatusTitle');
    const bannerText = document.getElementById('vahanStatusText');
    const notFoundBox = document.getElementById('vahanNotFoundAlertBox');
    const entryBtn = document.getElementById('btnConfirmEntry');
    const chkOverride = document.getElementById('chkOverrideVahan');
    if (chkOverride) chkOverride.checked = false;

    const phoneInput = document.getElementById('inputDriverPhone');
    const ownerInput = document.getElementById('inputOwnerName');
    const modelInput = document.getElementById('inputVehicleModel');

    // Right Column Display Elements
    const dispPlateNo = document.getElementById('dispPlateNo');
    const dispMakeModel = document.getElementById('dispMakeModel');
    const dispVehicleClass = document.getElementById('dispVehicleClass');
    const dispFuelType = document.getElementById('dispFuelType');
    const dispRegState = document.getElementById('dispRegState');
    const dispRcStatus = document.getElementById('dispRcStatus');
    const badgeVehicleStatus = document.getElementById('badgeVehicleStatus');

    if (dispPlateNo) dispPlateNo.textContent = plate.replace(/\s+/g, '').toUpperCase();

    // Case 1: Vehicle Exists and is Verified (Live Masters India API or Seeded Fixture)
    if (data.exists === true && data.vehicle && data.vehicle.data) {
      currentVahanVerified = true;
      const v = data.vehicle.data;

      if (banner && bannerText) {
        banner.className = 'p-3 rounded-xl bg-emerald-500/10 border border-emerald-500/30 text-emerald-400 text-xs space-y-1';
        if (bannerTitle) bannerTitle.textContent = `Vehicle found (${data.vehicle.source || 'Demo Data'})`;
        bannerText.textContent = 'Details fetched from authorized source / test database.';
      }
      if (notFoundBox) notFoundBox.classList.add('hidden');

      if (ownerInput) ownerInput.value = v.owner || 'Registered Citizen';
      if (modelInput) modelInput.value = v.makeModel || 'Standard Vehicle';
      if (v.phone && phoneInput && (!phoneInput.value || phoneInput.value.includes('9823012345'))) {
        phoneInput.value = v.phone.replace(/[^0-9]/g, '').slice(-10);
      }

      // Populate right column vehicle details card
      if (dispMakeModel) dispMakeModel.textContent = v.makeModel || 'Hyundai Creta SX';
      if (dispVehicleClass) dispVehicleClass.textContent = v.vehicleClass || (v.category === '2W' ? '2-Wheeler (Motorcycle)' : 'LMV (Car/SUV)');
      if (dispFuelType) dispFuelType.textContent = v.fuelType || 'Petrol';
      if (dispRegState) dispRegState.textContent = v.registrationState || 'Maharashtra';
      if (dispRcStatus) dispRcStatus.textContent = v.rcStatus || 'Active';
      if (badgeVehicleStatus) {
        badgeVehicleStatus.textContent = v.rcStatus || 'Active';
        badgeVehicleStatus.className = 'px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-400 text-xs font-semibold border border-emerald-500/30';
      }

      const selectCat = document.getElementById('selectVehicleCategory');
      const selectZone = document.getElementById('selectParkingZone');
      if (v.category === '2W') {
        if (selectCat) selectCat.value = '2W';
        if (selectZone) selectZone.value = 'Zone A';
      } else {
        if (selectCat) selectCat.value = '4W';
        if (selectZone) selectZone.value = 'Zone B';
      }

      // Ban Alert Box
      const banBox = document.getElementById('banAlertBox');
      if (v.isBanned) {
        if (banBox) banBox.classList.remove('hidden');
        if (entryBtn) {
          entryBtn.disabled = true;
          entryBtn.classList.add('opacity-50', 'cursor-not-allowed');
        }
      } else {
        if (banBox) banBox.classList.add('hidden');
        if (entryBtn) {
          entryBtn.disabled = false;
          entryBtn.classList.remove('opacity-50', 'cursor-not-allowed');
        }
      }

      populateSlotSelector(v.category || '4W');
      setEntryStep(3);

    } else if (data.exists === null) {
      // Case 2: Authentication Required / Token Missing
      currentVahanVerified = true;

      if (banner && bannerText) {
        banner.className = 'p-3 rounded-xl bg-amber-500/10 border border-amber-500/30 text-amber-300 text-xs space-y-1';
        if (bannerTitle) bannerTitle.textContent = 'VAHAN: Token Configuration Required';
        bannerText.textContent = 'Query requires Masters India Bearer Token. Enter details below or click VAHAN Token.';
      }
      if (notFoundBox) notFoundBox.classList.add('hidden');

      if (dispMakeModel) dispMakeModel.textContent = 'Standard Vehicle';
      if (dispVehicleClass) dispVehicleClass.textContent = 'LMV (Car/SUV)';
      if (dispFuelType) dispFuelType.textContent = 'Petrol';
      if (dispRegState) dispRegState.textContent = 'Maharashtra';
      if (dispRcStatus) dispRcStatus.textContent = 'Active';

      const banBox = document.getElementById('banAlertBox');
      if (banBox) banBox.classList.add('hidden');

      if (entryBtn) {
        entryBtn.disabled = false;
        entryBtn.classList.remove('opacity-50', 'cursor-not-allowed');
      }

      populateSlotSelector(document.getElementById('selectVehicleCategory')?.value || '4W');
      setEntryStep(3);

    } else {
      // Case 3: Vehicle Confirmed NON-EXISTENT on VAHAN
      currentVahanVerified = false;

      if (banner && bannerText) {
        banner.className = 'p-3 rounded-xl bg-rose-500/20 border border-rose-500/50 text-rose-300 text-xs space-y-1';
        if (bannerTitle) bannerTitle.textContent = 'VAHAN ALERT: Vehicle Does NOT Exist!';
        bannerText.textContent = 'Registration plate was not found on Masters India VAHAN registry.';
      }
      if (notFoundBox) notFoundBox.classList.remove('hidden');

      if (dispMakeModel) dispMakeModel.textContent = 'Unregistered Vehicle';
      if (dispVehicleClass) dispVehicleClass.textContent = 'Unverified';
      if (dispFuelType) dispFuelType.textContent = 'Unknown';
      if (dispRegState) dispRegState.textContent = 'Unknown';
      if (dispRcStatus) dispRcStatus.textContent = 'Not Found';
      if (badgeVehicleStatus) {
        badgeVehicleStatus.textContent = 'Not Found';
        badgeVehicleStatus.className = 'px-2 py-0.5 rounded-full bg-rose-500/20 text-rose-400 text-xs font-semibold border border-rose-500/30';
      }

      if (entryBtn) {
        entryBtn.disabled = true;
        entryBtn.classList.add('opacity-50', 'cursor-not-allowed');
      }
    }
  } catch (err) {
    console.error('Failed to lookup VAHAN:', err);
  }
}

// Populate Slot Selector
function populateSlotSelector(category) {
  const select = document.getElementById('selectSlotAssignment');
  select.innerHTML = '<option value="">Auto-Assign Best Slot</option>';
  const matchingSlots = slotsCache.filter(s => s.category === category && !s.is_occupied);
  matchingSlots.forEach(s => {
    const opt = document.createElement('option');
    opt.value = s.slot_id;
    opt.textContent = `${s.slot_id} (${s.zone})`;
    select.appendChild(opt);
  });
}

// Load Slots Grid
async function loadSlots() {
  try {
    const res = await fetch('/api/slots');
    const data = await res.json();
    if (!data.success) return;

    slotsCache = data.slots;

    // Update KPI metrics
    document.getElementById('metricTotalBays').textContent = data.stats.total;
    document.getElementById('metricVacantBays').textContent = data.stats.totalVacant;
    document.getElementById('metricOccupiedBays').textContent = data.stats.totalOccupied;

    document.getElementById('zoneAStats').textContent = `${data.stats.twoWheelerOccupied} / ${data.stats.twoWheelerTotal} Occupied`;
    document.getElementById('zoneBStats').textContent = `${data.stats.fourWheelerOccupied} / ${data.stats.fourWheelerTotal} Occupied`;

    // Render Zone A
    const zoneAContainer = document.getElementById('gridZoneA');
    zoneAContainer.innerHTML = '';
    const zoneASlots = slotsCache.filter(s => s.category === '2W');
    zoneASlots.forEach(slot => {
      zoneAContainer.appendChild(createSlotCard(slot));
    });

    // Render Zone B
    const zoneBContainer = document.getElementById('gridZoneB');
    zoneBContainer.innerHTML = '';
    const zoneBSlots = slotsCache.filter(s => s.category === '4W');
    zoneBSlots.forEach(slot => {
      zoneBContainer.appendChild(createSlotCard(slot));
    });

    initIcons();
  } catch (err) {
    console.error('Failed to load slots:', err);
  }
}

function createSlotCard(slot) {
  const card = document.createElement('div');
  const isOccupied = !!slot.is_occupied;
  
  card.className = `parking-slot-card p-3 rounded-xl border flex flex-col justify-between h-28 ${
    isOccupied ? 'slot-occupied' : 'slot-vacant'
  }`;

  const iconName = slot.category === '2W' ? 'bike' : 'car';

  card.innerHTML = `
    <div class="flex items-center justify-between">
      <span class="font-mono font-bold text-xs ${isOccupied ? 'text-rose-300' : 'text-emerald-300'}">${slot.slot_id}</span>
      <i data-lucide="${iconName}" class="w-4 h-4 ${isOccupied ? 'text-rose-400' : 'text-emerald-400'}"></i>
    </div>
    <div class="my-auto">
      ${isOccupied 
        ? `<div class="font-mono text-xs font-bold text-white tracking-wide truncate">${formatPlateDisplay(slot.vehicle_plate)}</div>
           <div class="text-[10px] text-slate-400 flex items-center space-x-1 mt-0.5">
             <i data-lucide="clock" class="w-2.5 h-2.5 text-blue-400"></i>
             <span class="slot-timer" data-entry="${slot.entry_time}">--</span>
           </div>`
        : `<div class="text-xs text-emerald-400 font-medium">VACANT</div>
           <div class="text-[9px] text-slate-500">Sensor: ${slot.sensor_status}</div>`
      }
    </div>
    <div class="flex items-center justify-between pt-1 border-t border-slate-800/60 text-[9px]">
      <span class="text-slate-500">${slot.category === '2W' ? '2-Wheeler' : '4-Wheeler'}</span>
      <button class="sensor-toggle-btn text-slate-400 hover:text-white" title="Toggle IoT Sensor" data-slot="${slot.slot_id}">
        <i data-lucide="radio" class="w-3 h-3 text-slate-400"></i>
      </button>
    </div>
  `;

  // Click card to open exit checkout if occupied or entry if vacant
  card.addEventListener('click', (e) => {
    if (e.target.closest('.sensor-toggle-btn')) return;
    if (isOccupied && slot.current_session_id) {
      document.querySelector('[data-tab="tab-attendant"]').click();
      document.getElementById('selectExitSession').value = slot.current_session_id;
      handleExitSessionSelect(slot.current_session_id);
    } else {
      document.querySelector('[data-tab="tab-attendant"]').click();
      document.getElementById('selectSlotAssignment').value = slot.slot_id;
    }
  });

  // Sensor Toggle handler
  const sensorBtn = card.querySelector('.sensor-toggle-btn');
  sensorBtn.addEventListener('click', async (e) => {
    e.stopPropagation();
    try {
      const res = await fetch(`/api/slots/${slot.slot_id}/sensor-toggle`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({})
      });
      const data = await res.json();
      if (data.success) {
        loadSlots();
      }
    } catch (err) {
      console.error(err);
    }
  });

  return card;
}

// Load Active Sessions & Update Real-Time Bill Accrual
async function loadActiveSessions() {
  try {
    const res = await fetch('/api/sessions/active');
    const data = await res.json();
    if (!data.success) return;

    activeSessionsCache = data.sessions;

    // Update Exit Dropdown
    const exitSelect = document.getElementById('selectExitSession');
    const currentVal = exitSelect.value;
    exitSelect.innerHTML = '<option value="">-- Choose active session or enter plate below --</option>';
    activeSessionsCache.forEach(s => {
      const opt = document.createElement('option');
      opt.value = s.session_id;
      opt.textContent = `${formatPlateDisplay(s.vehicle_plate)} (Slot: ${s.slot_id}) - ${s.duration_formatted} [₹${s.estimated_amount}]`;
      exitSelect.appendChild(opt);
    });
    if (currentVal) exitSelect.value = currentVal;

    // Update Active Sessions Table
    const tbody = document.getElementById('activeSessionsTableBody');
    tbody.innerHTML = '';

    if (activeSessionsCache.length === 0) {
      tbody.innerHTML = '<tr><td colspan="10" class="p-4 text-center text-slate-500">No active vehicles currently parked.</td></tr>';
      return;
    }

    activeSessionsCache.forEach(s => {
      const tr = document.createElement('tr');
      tr.className = 'hover:bg-slate-900/60 transition';
      tr.innerHTML = `
        <td class="p-3 font-mono font-medium text-slate-300">${s.session_id}</td>
        <td class="p-3 font-mono font-bold text-white">${formatPlateDisplay(s.vehicle_plate)}</td>
        <td class="p-3 font-mono text-blue-400 font-semibold">${s.slot_id}</td>
        <td class="p-3"><span class="px-2 py-0.5 rounded bg-slate-800 text-[10px] font-semibold text-slate-300">${s.category}</span></td>
        <td class="p-3 text-slate-300">${s.owner_name} <br><span class="text-[10px] text-slate-500 font-mono">${s.phone}</span></td>
        <td class="p-3 text-slate-400 font-mono text-[11px]">${new Date(s.entry_time).toLocaleTimeString()}</td>
        <td class="p-3 font-mono text-amber-300 font-bold">${s.duration_formatted}</td>
        <td class="p-3 text-slate-300">${s.tier_label}</td>
        <td class="p-3 font-mono font-bold text-emerald-400 text-sm">₹${s.estimated_amount}</td>
        <td class="p-3 text-right">
          <button class="checkout-session-btn px-2.5 py-1 bg-emerald-600/20 hover:bg-emerald-600/40 text-emerald-300 border border-emerald-500/30 rounded text-xs font-semibold" data-id="${s.session_id}">
            Exit &amp; Pay
          </button>
        </td>
      `;

      tr.querySelector('.checkout-session-btn').addEventListener('click', () => {
        document.querySelector('[data-tab="tab-attendant"]').click();
        exitSelect.value = s.session_id;
        handleExitSessionSelect(s.session_id);
      });

      tbody.appendChild(tr);
    });

    // Update Live slot timers on grid
    document.querySelectorAll('.slot-timer').forEach(el => {
      const entry = el.getAttribute('data-entry');
      if (entry) {
        const sec = Math.floor((Date.now() - new Date(entry).getTime()) / 1000);
        const m = Math.floor(sec / 60);
        const s = sec % 60;
        el.textContent = `${m}m ${s}s`;
      }
    });

  } catch (err) {
    console.error('Failed to load active sessions:', err);
  }
}

// Exit Workflow Setup
function initExitWorkflow() {
  const exitSelect = document.getElementById('selectExitSession');
  exitSelect.addEventListener('change', () => {
    handleExitSessionSelect(exitSelect.value);
  });

  document.getElementById('btnConfirmExit').addEventListener('click', async () => {
    if (!currentSelectedSessionForExit) {
      alert('Please select an active parked vehicle for exit checkout.');
      return;
    }

    try {
      const res = await fetch(`/api/sessions/${currentSelectedSessionForExit.session_id}/exit`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Operator-Id': currentOperator
        },
        body: JSON.stringify({
          exit_time: new Date().toISOString()
        })
      });

      const data = await res.json();
      if (!res.ok) {
        alert(data.error || 'Failed to process vehicle exit');
        return;
      }

      // Success: open Digital Payment Modal immediately
      openPaymentModal(data.session_id, data.vehicle_plate, data.duration_formatted, data.tier_label, data.basic_charge);

      // Trigger Virtual Phone Alert
      appendVirtualPhoneSms('PARKNG', `[Payment Link] Exit logged for ${data.vehicle_plate}. Duration: ${data.duration_formatted}. Total: ₹${data.basic_charge}. Pay online: ${data.payment_link}`);

      // Refresh data
      loadSlots();
      loadActiveSessions();
      loadExceptions();
      loadNotifications();
      loadReports();

    } catch (err) {
      alert('Error recording vehicle exit');
    }
  });
}

function handleExitSessionSelect(sessionId) {
  if (!sessionId) {
    currentSelectedSessionForExit = null;
    document.getElementById('exitPlateDisplay').textContent = '-- SELECT --';
    document.getElementById('billTierLabel').textContent = '--';
    document.getElementById('billDuration').textContent = '0m 0s';
    document.getElementById('billSlot').textContent = '--';
    document.getElementById('billBaseFee').textContent = '₹0';
    document.getElementById('billFineFee').textContent = '₹0';
    document.getElementById('billAgencyShare').textContent = '₹0';
    document.getElementById('billFacilityShare').textContent = '₹0';
    document.getElementById('billTotalAmount').textContent = '₹0';
    document.getElementById('over180BanNotice').classList.add('hidden');
    return;
  }

  const session = activeSessionsCache.find(s => s.session_id === sessionId);
  if (!session) return;

  currentSelectedSessionForExit = session;
  document.getElementById('exitPlateDisplay').textContent = formatPlateDisplay(session.vehicle_plate);
  document.getElementById('billTierLabel').textContent = session.tier_label;
  document.getElementById('billDuration').textContent = session.duration_formatted;
  document.getElementById('billSlot').textContent = session.slot_id;
  document.getElementById('billBaseFee').textContent = `₹${session.estimated_amount}`;
  document.getElementById('billFineFee').textContent = session.has_pending_fine ? `₹${session.pending_fine_amount || 50}` : '₹0';
  
  const agency = Math.round(session.estimated_amount * 0.10);
  document.getElementById('billAgencyShare').textContent = `₹${agency}`;
  document.getElementById('billFacilityShare').textContent = `₹${session.estimated_amount - agency}`;
  document.getElementById('billTotalAmount').textContent = `₹${session.estimated_amount}`;

  if (session.applies_ban) {
    document.getElementById('over180BanNotice').classList.remove('hidden');
  } else {
    document.getElementById('over180BanNotice').classList.add('hidden');
  }
}

// Payment Modal Logic & Provider Verification Callback
function initPaymentModal() {
  const modal = document.getElementById('paymentModal');
  const closeBtn = document.getElementById('closePaymentModalBtn');
  closeBtn.addEventListener('click', () => modal.classList.add('hidden'));

  // Official Razorpay Checkout Button
  document.getElementById('btnLaunchRazorpayCheckout').addEventListener('click', async () => {
    if (!currentPaymentSessionId) return;

    try {
      const res = await fetch(`/api/payments/${currentPaymentSessionId}/checkout`);
      const checkoutData = await res.json();
      if (!checkoutData.success) {
        alert('Failed to generate Razorpay order');
        return;
      }

      // Check if Razorpay script is loaded in browser
      if (typeof window.Razorpay === 'function') {
        const options = {
          key: checkoutData.payment.key_id,
          amount: checkoutData.payment.amount_in_paise,
          currency: 'INR',
          name: 'Smart Parking Management',
          description: `Parking Fee for ${checkoutData.session.vehicle_plate}`,
          order_id: checkoutData.payment.order_id,
          handler: async function (response) {
            // Verify signature on backend
            const verifyRes = await fetch('/api/payments/razorpay/verify', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'X-Operator-Id': currentOperator },
              body: JSON.stringify({
                session_id: currentPaymentSessionId,
                razorpay_order_id: response.razorpay_order_id,
                razorpay_payment_id: response.razorpay_payment_id,
                razorpay_signature: response.razorpay_signature,
                method: 'RAZORPAY_CHECKOUT'
              })
            });
            const vData = await verifyRes.json();
            if (vData.success) {
              modal.classList.add('hidden');
              showReceiptModal(vData.payment_id, checkoutData.session.vehicle_plate, checkoutData.payment.amount, vData.slot_freed);
            } else {
              alert('Signature verification failed: ' + vData.error);
            }
          },
          prefill: {
            name: checkoutData.session.owner_name,
            contact: checkoutData.session.phone
          },
          theme: { color: '#2563eb' }
        };

        const rzp = new window.Razorpay(options);
        rzp.open();
      } else {
        // Fallback simulation in environments where external checkout iframe is blocked
        await processPaymentCallback('RAZORPAY_SANDBOX');
      }
    } catch (err) {
      console.error(err);
      await processPaymentCallback('RAZORPAY_SANDBOX');
    }
  });

  // Verified Payment Provider Webhook / Callback Simulator
  document.getElementById('btnSimulateSuccessCallback').addEventListener('click', async () => {
    if (!currentPaymentSessionId) return;
    await processPaymentCallback('UPI_QR');
  });

  // Cash backup
  document.getElementById('btnSimulateCashPayment').addEventListener('click', async () => {
    if (!currentPaymentSessionId) return;
    await processPaymentCallback('CASH_ATTENDANT');
  });

  document.getElementById('closeReceiptBtn').addEventListener('click', () => {
    document.getElementById('receiptModal').classList.add('hidden');
  });
}

function openPaymentModal(sessionId, plate, duration, slab, amount) {
  currentPaymentSessionId = sessionId;
  document.getElementById('modalVehiclePlate').textContent = formatPlateDisplay(plate);
  document.getElementById('modalDuration').textContent = duration;
  document.getElementById('modalSlab').textContent = slab;
  document.getElementById('modalAmountDue').textContent = `₹${amount}`;

  // Generate dynamic QR SVG
  generateQrSvg(plate, amount);

  document.getElementById('paymentModal').classList.remove('hidden');
  initIcons();
}

function showReceiptModal(txnRef, plate, amount, slot) {
  document.getElementById('receiptPlate').textContent = formatPlateDisplay(plate);
  document.getElementById('receiptTxnRef').textContent = txnRef;
  document.getElementById('receiptAmount').textContent = `₹${amount}`;
  document.getElementById('receiptSlot').textContent = slot;
  document.getElementById('receiptModal').classList.remove('hidden');

  loadSlots();
  loadActiveSessions();
  loadExceptions();
  loadNotifications();
  loadReports();
  initIcons();
}

async function processPaymentCallback(method) {
  try {
    const res = await fetch('/api/payments/callback', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Operator-Id': currentOperator
      },
      body: JSON.stringify({
        session_id: currentPaymentSessionId,
        method
      })
    });

    const data = await res.json();
    if (!res.ok) {
      alert(data.error || 'Payment verification failed');
      return;
    }

    // Hide payment modal
    document.getElementById('paymentModal').classList.add('hidden');

    // Show verified receipt modal
    showReceiptModal(data.transaction_ref, document.getElementById('modalVehiclePlate').textContent, document.getElementById('modalAmountDue').textContent.replace('₹',''), data.slot_freed);

    // Add SMS to phone
    appendVirtualPhoneSms('PARKNG', `[Receipt] Payment of ${document.getElementById('modalAmountDue').textContent} VERIFIED via ${method}. Txn: ${data.transaction_ref}. Slot ${data.slot_freed} cleared. Gate barrier OPEN.`);

  } catch (err) {
    alert('Payment callback error');
  }
}

// Generate Realistic SVG QR Code
function generateQrSvg(plate, amount) {
  const container = document.getElementById('upiQrCodeContainer');
  const svg = `
    <svg width="130" height="130" viewBox="0 0 140 140" xmlns="http://www.w3.org/2000/svg">
      <rect width="140" height="140" fill="white"/>
      <rect x="10" y="10" width="35" height="35" fill="black"/>
      <rect x="15" y="15" width="25" height="25" fill="white"/>
      <rect x="20" y="20" width="15" height="15" fill="black"/>
      <rect x="95" y="10" width="35" height="35" fill="black"/>
      <rect x="100" y="15" width="25" height="25" fill="white"/>
      <rect x="105" y="20" width="15" height="15" fill="black"/>
      <rect x="10" y="95" width="35" height="35" fill="black"/>
      <rect x="15" y="100" width="25" height="25" fill="white"/>
      <rect x="20" y="105" width="15" height="15" fill="black"/>
      <rect x="55" y="15" width="10" height="25" fill="black"/>
      <rect x="70" y="25" width="15" height="10" fill="black"/>
      <rect x="55" y="55" width="30" height="30" fill="#2563eb"/>
      <rect x="62" y="62" width="16" height="16" fill="white"/>
      <text x="70" y="74" font-size="9" font-weight="bold" text-anchor="middle" fill="#2563eb">₹</text>
      <rect x="15" y="55" width="20" height="10" fill="black"/>
      <rect x="15" y="75" width="30" height="10" fill="black"/>
      <rect x="95" y="55" width="30" height="10" fill="black"/>
      <rect x="105" y="75" width="20" height="10" fill="black"/>
      <rect x="55" y="95" width="15" height="25" fill="black"/>
      <rect x="75" y="110" width="25" height="15" fill="black"/>
      <rect x="110" y="105" width="20" height="20" fill="black"/>
    </svg>
  `;
  container.innerHTML = svg;
}

// ----------------------------------------------------
// Gateways & API Settings Tab Logic
// ----------------------------------------------------
function initGatewaysTab() {
  document.getElementById('btnSaveAllGateways').addEventListener('click', async () => {
    const payload = {
      vahan: {
        endpointUrl: document.getElementById('cfgVahanEndpoint').value.trim(),
        apiKey: document.getElementById('cfgVahanApiKey').value.trim(),
        clientId: document.getElementById('cfgVahanClientId').value.trim(),
        mode: document.getElementById('cfgVahanMode').value
      },
      sms: {
        provider: document.getElementById('cfgSmsProvider').value,
        apiKey: document.getElementById('cfgSmsApiKey').value.trim(),
        senderId: document.getElementById('cfgSmsSenderId').value.trim()
      },
      payment: {
        provider: 'razorpay',
        keyId: document.getElementById('cfgRazorpayKeyId').value.trim(),
        keySecret: document.getElementById('cfgRazorpayKeySecret').value.trim(),
        mode: document.getElementById('cfgRazorpayMode').value
      }
    };

    try {
      let res = await fetch('/api/gateways/settings', {
        method: 'POST',
        headers: getAdminHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload)
      });
      if (res.status === 401) {
        const key = await requestAdminKey();
        if (key) {
          res = await fetch('/api/gateways/settings', {
            method: 'POST',
            headers: getAdminHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify(payload)
          });
        }
      }
      const data = await res.json();
      if (data.success) {
        alert('✅ API Gateway Credentials updated successfully!');
        loadGatewaySettings();
      } else {
        alert('⚠️ ' + (data.error || 'Failed to update gateway settings'));
      }
    } catch (e) {
      alert('Error updating gateway settings');
    }
  });

  // Test Masters India VAHAN Lookup Tool
  document.getElementById('btnTestVahanLookup').addEventListener('click', async () => {
    const plate = document.getElementById('testVahanPlateInput').value.trim();
    const output = document.getElementById('vahanTestOutputBox');
    output.classList.remove('hidden');
    output.innerHTML = '<span class="text-blue-400">Querying https://api-platform.mastersindia.co/api/v2/sbt/VAHAN/...</span>';

    try {
      const res = await fetch('/api/vahan/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ plate })
      });
      const data = await res.json();
      const statusColor = data.exists ? 'text-emerald-400' : 'text-rose-400';
      output.innerHTML = `
        <div class="font-bold ${statusColor} pb-1 border-b border-slate-800">
          EXISTS: ${data.exists ? 'TRUE (Verified on VAHAN)' : 'FALSE (Not Found / Unregistered)'}
        </div>
        <div class="text-slate-400 pt-1">Response Time: ${data.responseTimeMs}ms</div>
        <div class="text-slate-400">Endpoint: ${data.endpointUsed}</div>
        <pre class="mt-1 text-slate-300 text-[9px] overflow-x-auto">${JSON.stringify(data.rawResponse || data, null, 2)}</pre>
      `;
    } catch (e) {
      output.innerHTML = `<span class="text-rose-400">Error: ${e.message}</span>`;
    }
  });

  // Test SMS Dispatch Tool
  document.getElementById('btnTestSendSms').addEventListener('click', async () => {
    const phone = document.getElementById('testSmsPhoneInput').value.trim();
    const output = document.getElementById('smsTestOutputBox');
    output.classList.remove('hidden');
    output.innerHTML = '<span class="text-emerald-400">Dispatching test SMS...</span>';

    try {
      const res = await fetch('/api/sms/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone, message: '[Smart Parking Test] SMS Gateway connection verified!' })
      });
      const data = await res.json();
      output.innerHTML = `
        <div class="font-bold text-emerald-400">SMS STATUS: ${data.result.status}</div>
        <div class="text-slate-400">Provider: ${data.result.provider}</div>
        <div class="text-slate-400">DLT Template: ${data.result.dltTemplateId}</div>
        <div class="text-slate-400">ID: ${data.result.notificationId}</div>
      `;
      appendVirtualPhoneSms('PARKNG', `[Test SMS] Gateway connection verified for ${phone}.`);
      loadNotifications();
    } catch (e) {
      output.innerHTML = `<span class="text-rose-400">Error: ${e.message}</span>`;
    }
  });

  // Test Razorpay Order Tool
  document.getElementById('btnTestRazorpayOrder').addEventListener('click', async () => {
    const output = document.getElementById('razorpayTestOutputBox');
    output.classList.remove('hidden');
    output.innerHTML = '<span class="text-purple-400">Creating test order in Razorpay...</span>';

    try {
      const res = await fetch('/api/payments/razorpay/order', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ amount: 100, plate: 'MH12AB1234' })
      });
      const data = await res.json();
      output.innerHTML = `
        <div class="font-bold text-purple-400">ORDER CREATED: ${data.orderId}</div>
        <div class="text-slate-400">Amount: ₹${data.amount} (${data.amountInPaise} paise)</div>
        <div class="text-slate-400">Key ID: ${data.keyId}</div>
        <div class="text-slate-400">Engine: ${data.source}</div>
      `;
    } catch (e) {
      output.innerHTML = `<span class="text-rose-400">Error: ${e.message}</span>`;
    }
  });
}

async function loadGatewaySettings() {
  try {
    const res = await fetch('/api/gateways/settings');
    const data = await res.json();
    if (!data.success) return;

    const s = data.settings;
    if (document.getElementById('cfgVahanEndpoint')) document.getElementById('cfgVahanEndpoint').value = s.vahan.endpointUrl || '';
    if (document.getElementById('cfgVahanApiKey')) document.getElementById('cfgVahanApiKey').value = s.vahan.apiKey || '';
    if (document.getElementById('cfgVahanClientId')) document.getElementById('cfgVahanClientId').value = s.vahan.clientId || '';
    if (document.getElementById('cfgVahanMode')) document.getElementById('cfgVahanMode').value = s.vahan.mode || 'auto';

    if (document.getElementById('cfgSmsProvider')) document.getElementById('cfgSmsProvider').value = s.sms.provider || 'mock';
    if (document.getElementById('cfgSmsApiKey')) document.getElementById('cfgSmsApiKey').value = s.sms.apiKey || '';
    if (document.getElementById('cfgSmsSenderId')) document.getElementById('cfgSmsSenderId').value = s.sms.senderId || 'PARKNG';

    if (document.getElementById('cfgRazorpayKeyId')) document.getElementById('cfgRazorpayKeyId').value = s.payment.keyId || '';
    if (document.getElementById('cfgRazorpayKeySecret')) document.getElementById('cfgRazorpayKeySecret').value = s.payment.keySecret || '';
    if (document.getElementById('cfgRazorpayMode')) document.getElementById('cfgRazorpayMode').value = s.payment.mode || 'test';

    const lblSms = document.getElementById('lblCurrentSmsProvider');
    if (lblSms) lblSms.textContent = s.sms.provider.toUpperCase();
    const phoneSender = document.getElementById('phoneSenderIdDisplay');
    if (phoneSender) phoneSender.textContent = s.sms.senderId || 'PARKNG';

  } catch (e) {
    console.warn('Failed to load gateway settings:', e);
  }
}

// Load Exceptions, Bans & Overdue Queues
async function loadExceptions() {
  try {
    const res = await fetch('/api/exceptions');
    const data = await res.json();
    if (!data.success) return;

    const totalExceptions = (data.unpaid.length || 0) + (data.bannedVehicles.length || 0) + (data.missingExit.length || 0);
    const badge = document.getElementById('exceptionsBadge');
    if (totalExceptions > 0) {
      badge.textContent = totalExceptions;
      badge.classList.remove('hidden');
    } else {
      badge.classList.add('hidden');
    }

    document.getElementById('unpaidCountBadge').textContent = data.unpaid.length;
    document.getElementById('bannedCountBadge').textContent = data.bannedVehicles.length;
    document.getElementById('missingExitBadge').textContent = data.missingExit.length;
    document.getElementById('towedCountBadge').textContent = data.towed.length;

    // Render Unpaid Sessions
    const unpaidList = document.getElementById('unpaidSessionsList');
    unpaidList.innerHTML = '';
    if (data.unpaid.length === 0) {
      unpaidList.innerHTML = '<div class="text-xs text-slate-500 py-3 text-center">No unpaid departed sessions.</div>';
    } else {
      data.unpaid.forEach(u => {
        const item = document.createElement('div');
        item.className = 'p-3 bg-slate-900 rounded-xl border border-slate-800 flex items-center justify-between text-xs';
        item.innerHTML = `
          <div>
            <div class="font-mono font-bold text-white">${formatPlateDisplay(u.vehicle_plate)}</div>
            <div class="text-slate-400 text-[11px]">${u.owner_name} • ${u.tier_label}</div>
            <div class="text-[10px] text-rose-400 font-semibold">Exited: ${new Date(u.exit_time).toLocaleTimeString()} • Unpaid</div>
          </div>
          <div class="text-right">
            <div class="font-bold text-rose-400 text-sm">₹${u.total_amount}</div>
            <button class="pay-unpaid-btn mt-1 px-2.5 py-1 bg-emerald-600 hover:bg-emerald-500 text-white rounded text-[11px] font-bold" data-id="${u.session_id}">
              Collect
            </button>
          </div>
        `;
        item.querySelector('.pay-unpaid-btn').addEventListener('click', () => {
          openPaymentModal(u.session_id, u.vehicle_plate, `${Math.floor(u.duration_seconds/60)}m`, u.tier_label, u.total_amount);
        });
        unpaidList.appendChild(item);
      });
    }

    // Render Banned Vehicles
    const bannedList = document.getElementById('bannedVehiclesList');
    bannedList.innerHTML = '';
    if (data.bannedVehicles.length === 0) {
      bannedList.innerHTML = '<div class="text-xs text-slate-500 py-3 text-center">No active parking bans.</div>';
    } else {
      data.bannedVehicles.forEach(b => {
        const item = document.createElement('div');
        item.className = 'p-3 bg-rose-950/20 rounded-xl border border-rose-500/30 flex items-center justify-between text-xs';
        item.innerHTML = `
          <div>
            <div class="font-mono font-bold text-rose-300">${formatPlateDisplay(b.plate)}</div>
            <div class="text-slate-400 text-[11px]">${b.owner_name} • ${b.category}</div>
            <div class="text-[10px] text-rose-400 font-semibold">Banned Until: ${b.ban_until ? new Date(b.ban_until).toLocaleDateString() : 'Active Review'}</div>
          </div>
          <button class="lift-ban-btn px-2.5 py-1 bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 rounded text-[11px] font-semibold" data-plate="${b.plate}">
            Lift Ban
          </button>
        `;
        item.querySelector('.lift-ban-btn').addEventListener('click', async () => {
          if (confirm(`Authorize lifting parking ban for ${b.plate}?`)) {
            await fetch(`/api/exceptions/${b.plate}/lift-ban`, {
              method: 'POST',
              headers: { 'X-Operator-Id': currentOperator }
            });
            loadExceptions();
            verifyRtoPlate(document.getElementById('inputEntryPlate').value);
          }
        });
        bannedList.appendChild(item);
      });
    }

    // Render Missing Exits (>4 hrs)
    const missingList = document.getElementById('missingExitList');
    missingList.innerHTML = '';
    if (data.missingExit.length === 0) {
      missingList.innerHTML = '<div class="text-xs text-slate-500 py-2 text-center">No missing-exit anomalies (>4 hrs).</div>';
    } else {
      data.missingExit.forEach(m => {
        const item = document.createElement('div');
        item.className = 'p-2.5 bg-slate-900 rounded-lg border border-amber-500/30 flex items-center justify-between text-xs';
        item.innerHTML = `
          <div>
            <span class="font-mono font-bold text-amber-300">${formatPlateDisplay(m.vehicle_plate)}</span>
            <span class="text-slate-400 ml-2">Slot: ${m.slot_id}</span>
            <div class="text-[10px] text-slate-500">Parked since: ${new Date(m.entry_time).toLocaleTimeString()}</div>
          </div>
          <button class="tow-btn px-2 py-1 bg-rose-600/20 hover:bg-rose-600/40 text-rose-300 border border-rose-500/40 rounded text-[10px] font-bold" data-id="${m.session_id}">
            Dispatch Tow
          </button>
        `;
        item.querySelector('.tow-btn').addEventListener('click', async () => {
          if (confirm(`Dispatch towing truck for unauthorized lingering vehicle ${m.vehicle_plate}?`)) {
            await fetch(`/api/exceptions/${m.session_id}/tow`, {
              method: 'POST',
              headers: { 'X-Operator-Id': currentOperator }
            });
            loadSlots();
            loadActiveSessions();
            loadExceptions();
          }
        });
        missingList.appendChild(item);
      });
    }

    // Render Towed List
    const towedList = document.getElementById('towedVehiclesList');
    towedList.innerHTML = '';
    if (data.towed.length === 0) {
      towedList.innerHTML = '<div class="text-xs text-slate-500 py-2 text-center">No impounded / towed vehicles.</div>';
    } else {
      data.towed.forEach(t => {
        const item = document.createElement('div');
        item.className = 'p-2.5 bg-slate-900 rounded-lg border border-purple-500/30 flex items-center justify-between text-xs';
        item.innerHTML = `
          <div>
            <span class="font-mono font-bold text-purple-300">${formatPlateDisplay(t.vehicle_plate)}</span>
            <span class="text-slate-400 ml-2">${t.owner_name}</span>
            <div class="text-[10px] text-slate-500">Towed: ${new Date(t.exit_time || t.entry_time).toLocaleString()}</div>
          </div>
          <span class="px-2 py-0.5 rounded bg-purple-500/20 text-purple-300 text-[10px] font-mono font-bold">IMPOUNDED</span>
        `;
        towedList.appendChild(item);
      });
    }

  } catch (err) {
    console.error('Failed to load exceptions:', err);
  }
}

// Exceptions Action Buttons (Daily Fine & 11:59 PM Sweep)
function initExceptionsActions() {
  document.getElementById('btnApplyDailyFine').addEventListener('click', async () => {
    try {
      let res = await fetch('/api/exceptions/apply-daily-fine', {
        method: 'POST',
        headers: getAdminHeaders()
      });
      if (res.status === 401) {
        const key = await requestAdminKey();
        if (key) {
          res = await fetch('/api/exceptions/apply-daily-fine', {
            method: 'POST',
            headers: getAdminHeaders()
          });
        }
      }
      const data = await res.json();
      if (data.success) {
        alert(`✅ ₹100/day late penalty applied to ${data.updatedCount} unpaid session(s). 10-day ban enforced.`);
        loadExceptions();
        loadNotifications();
        loadReports();
      } else {
        alert('⚠️ ' + (data.error || 'Failed to apply daily fine'));
      }
    } catch (e) {
      alert('Error applying daily fine');
    }
  });

  const runSweep = async () => {
    if (!confirm('Execute End-of-Day (11:59 PM) Vehicle Clearance?\n\n• Treats missing-exit vehicles as 11:59 PM departures with penalty.\n• Any lingering vehicles will be marked for TOWING.\n• All vacant bays are cleared.')) {
      return;
    }
    try {
      let res = await fetch('/api/exceptions/end-of-day-clearance', {
        method: 'POST',
        headers: getAdminHeaders()
      });
      if (res.status === 401) {
        const key = await requestAdminKey();
        if (key) {
          res = await fetch('/api/exceptions/end-of-day-clearance', {
            method: 'POST',
            headers: getAdminHeaders()
          });
        }
      }
      const data = await res.json();
      if (data.success) {
        alert(`🧹 End-of-Day Clearance Completed!\n${data.towedVehiclesCount} unauthorized vehicles marked for towing.\nAll slots cleared.`);
        loadSlots();
        loadActiveSessions();
        loadExceptions();
        loadNotifications();
        loadReports();
      } else {
        alert('⚠️ ' + (data.error || 'Failed to execute clearance sweep'));
      }
    } catch (e) {
      alert('Error running clearance sweep');
    }
  };

  document.getElementById('btnRun1159Sweep').addEventListener('click', runSweep);
  document.getElementById('quickClearanceBtn').addEventListener('click', runSweep);
}

// Automated Boundary Test Runner (Section 8 Verification)
function initBoundaryTestRunner() {
  document.getElementById('btnRunBoundaryTests').addEventListener('click', async () => {
    try {
      const res = await fetch('/api/tariff/test-boundary', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' }
      });
      const data = await res.json();
      if (!data.success) return;

      const card = document.getElementById('boundaryTestResultsCard');
      card.classList.remove('hidden');

      const tbody = document.getElementById('boundaryTestTableBody');
      tbody.innerHTML = '';

      data.results.forEach(r => {
        const tr = document.createElement('tr');
        tr.className = r.passed ? 'hover:bg-slate-900' : 'bg-rose-950/30';
        tr.innerHTML = `
          <td class="p-2 font-medium text-white">${r.label}</td>
          <td class="p-2 font-mono text-slate-400">${r.durationFormatted}</td>
          <td class="p-2 font-mono font-bold ${r.passed ? 'text-emerald-400' : 'text-rose-400'}">₹${r.calculatedCharge}</td>
          <td class="p-2 font-mono text-slate-300">₹${r.expectedCharge}</td>
          <td class="p-2 text-slate-400">${r.tierLabel}</td>
          <td class="p-2 ${r.appliesBan ? 'text-rose-400 font-bold' : 'text-slate-500'}">${r.appliesBan ? '10-Day Ban' : 'None'}</td>
          <td class="p-2 text-right">
            <span class="px-2 py-0.5 rounded text-[10px] font-bold ${r.passed ? 'bg-emerald-500/20 text-emerald-400 border border-emerald-500/30' : 'bg-rose-500/20 text-rose-400 border border-rose-500/30'}">
              ${r.passed ? 'PASS' : 'FAIL'}
            </span>
          </td>
        `;
        tbody.appendChild(tr);
      });

      const summaryBadge = document.getElementById('testSummaryStatus');
      if (data.allPassed) {
        summaryBadge.textContent = `ALL ${data.totalTests} TESTS PASSING`;
        summaryBadge.className = 'px-2.5 py-0.5 rounded-full text-xs font-bold bg-emerald-500/20 text-emerald-400 border border-emerald-500/30';
      } else {
        summaryBadge.textContent = 'FAILURES DETECTED';
        summaryBadge.className = 'px-2.5 py-0.5 rounded-full text-xs font-bold bg-rose-500/20 text-rose-400 border border-rose-500/30';
      }

    } catch (e) {
      alert('Error executing boundary tests');
    }
  });
}

// IoT Simulator
function initIoTSimulator() {
  document.getElementById('btnTestGatePulse').addEventListener('click', () => {
    const btn = document.getElementById('btnTestGatePulse');
    btn.disabled = true;
    btn.textContent = 'Gate Pulse Active (Relay ON)...';
    btn.classList.add('bg-emerald-600', 'text-white');
    setTimeout(() => {
      btn.disabled = false;
      btn.textContent = 'Test Gate Pulse (5s)';
      btn.classList.remove('bg-emerald-600', 'text-white');
    }, 5000);
  });
}

// Notifications & Virtual Smartphone
async function loadNotifications() {
  try {
    const res = await fetch('/api/notifications');
    const data = await res.json();
    if (!data.success) return;

    const tbody = document.getElementById('smsTableBody');
    tbody.innerHTML = '';
    
    if (data.notifications.length === 0) {
      tbody.innerHTML = '<tr><td colspan="6" class="p-4 text-center text-slate-500">No dispatched SMS messages yet.</td></tr>';
      return;
    }

    data.notifications.forEach(n => {
      const tr = document.createElement('tr');
      tr.className = 'hover:bg-slate-900';
      tr.innerHTML = `
        <td class="p-2 font-mono text-[11px] text-slate-400">${n.notification_id}</td>
        <td class="p-2 font-mono text-white">${n.recipient_phone}</td>
        <td class="p-2 font-mono text-[10px] text-blue-400">${n.dlt_template_id}</td>
        <td class="p-2 text-slate-300 max-w-xs truncate">${n.message_body}</td>
        <td class="p-2"><span class="px-2 py-0.5 rounded bg-emerald-500/20 text-emerald-400 text-[10px] font-bold">${n.status}</span></td>
        <td class="p-2 text-right font-mono text-[10px] text-slate-400">${new Date(n.sent_time || n.scheduled_time).toLocaleTimeString()}</td>
      `;
      tbody.appendChild(tr);
    });

  } catch (err) {
    console.error('Failed to load notifications:', err);
  }
}

function appendVirtualPhoneSms(sender, message) {
  const screen = document.getElementById('virtualPhoneScreen');
  const bubble = document.createElement('div');
  bubble.className = 'sms-bubble';
  bubble.innerHTML = `
    <div class="text-[10px] text-blue-400 font-semibold">${sender} • Just Now</div>
    <div class="mt-1 text-slate-200">${message}</div>
  `;
  screen.prepend(bubble);
}

// Reports & Agency Share (10%)
async function loadReports() {
  try {
    const res = await fetch('/api/reports/daily');
    const data = await res.json();
    if (!data.success) return;

    const s = data.summary;
    document.getElementById('metricRevenue').textContent = `₹${s.totalRevenueCollected}`;
    document.getElementById('metricAgencyShare').textContent = `₹${s.agencyShare10Percent}`;
    document.getElementById('metricPendingAmount').textContent = `₹${s.pendingReceivables}`;

    document.getElementById('reportTotalRevenue').textContent = `₹${s.totalRevenueCollected}`;
    document.getElementById('reportAgencyShare').textContent = `₹${s.agencyShare10Percent}`;
    document.getElementById('reportFacilityShare').textContent = `₹${s.collegeFacilityShare90Percent}`;
    document.getElementById('reportFinesCollected').textContent = `₹${s.finesCollected}`;

    // Load Audit Log
    const auditRes = await fetch('/api/audit');
    const auditData = await auditRes.json();
    if (auditData.success) {
      const auditTbody = document.getElementById('auditTableBody');
      auditTbody.innerHTML = '';
      auditData.audits.forEach(a => {
        const tr = document.createElement('tr');
        tr.innerHTML = `
          <td class="p-2 font-mono text-[10px] text-slate-400">${new Date(a.timestamp).toLocaleTimeString()}</td>
          <td class="p-2 font-mono font-medium text-slate-300">${a.operator_id}</td>
          <td class="p-2 text-blue-400">${a.entity_type}</td>
          <td class="p-2 font-semibold text-slate-200">${a.action}</td>
          <td class="p-2 font-mono text-[10px] text-slate-400 max-w-[120px] truncate">${a.old_value || '-'}</td>
          <td class="p-2 font-mono text-[10px] text-emerald-400 max-w-[120px] truncate">${a.new_value || '-'}</td>
          <td class="p-2 text-slate-400">${a.reason || ''}</td>
        `;
        auditTbody.appendChild(tr);
      });
    }

  } catch (err) {
    console.error('Failed to load reports:', err);
  }
}

// Export Full Database Backup
function initExportAction() {
  document.getElementById('btnExportData').addEventListener('click', async () => {
    let key = sessionStorage.getItem('epark_admin_key');
    if (!key) {
      key = await requestAdminKey();
    }
    if (key) {
      window.location.href = `/api/export?key=${encodeURIComponent(key)}`;
    } else {
      window.location.href = '/api/export';
    }
  });
}

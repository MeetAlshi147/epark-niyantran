/**
 * ==============================================================================
 * eParkNiyantran - Production Frontend Application Controller
 * High-performance SaaS architecture inspired by Linear, Stripe, and Vercel.
 * ==============================================================================
 */

'use strict';

// Global Application State
const state = {
  currentRoute: 'dashboard',
  token: localStorage.getItem('epark_operator_token') || null,
  currentOperator: localStorage.getItem('epark_operator_id') || 'OP-ATTENDANT-01',
  currentUser: {
    name: localStorage.getItem('epark_operator_name') || 'Attendant',
    email: localStorage.getItem('epark_operator_email') || 'attendant@eparkniyantran.in',
    role: localStorage.getItem('epark_operator_role') || 'Terminal Attendant',
    gate: 'Gate 1 (Inbound)'
  },
  slots: [],
  activeSessions: [],
  exceptions: [],
  reports: {},
  sessionHistory: [],
  historyFilter: 'today',
  entryWizard: {
    step: 1,
    plate: '',
    category: '4W',
    makeModel: 'Standard Vehicle',
    fuelType: 'Petrol / EV',
    state: 'Maharashtra',
    driverPhone: '+91 9800000000',
    driverEmail: 'citizen@eparkniyantran.in',
    selectedSlot: '4W-01',
    evidenceDataUrl: null,
    isMobileVerified: true,
    ocrConfidence: '98%'
  },
  exitWizard: {
    selectedSessionId: null,
    paymentMethod: 'UPI'
  },
  cameraStream: null
};

// Default sample vehicle evidence for fast onboarding
const DEFAULT_CAR_SVG = "data:image/svg+xml;charset=utf-8,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 400 240' width='400' height='240'%3E%3Crect width='400' height='240' fill='%230f172a'/%3E%3Cpath d='M80 160 L120 90 L280 90 L320 160 Z' fill='%232563eb'/%3E%3Crect x='60' y='140' width='280' height='60' rx='10' fill='%231e293b' stroke='%233b82f6' stroke-width='2'/%3E%3Crect x='130' y='165' width='140' height='30' rx='4' fill='%23ffffff' stroke='%23000' stroke-width='2'/%3E%3Ctext x='200' y='186' font-family='monospace' font-size='16' font-weight='bold' fill='%23000' text-anchor='middle'%3EMH 12 AB 1234%3C/text%3E%3Ccircle cx='100' cy='195' r='20' fill='%23334155' stroke='%2364748b' stroke-width='4'/%3E%3Ccircle cx='300' cy='195' r='20' fill='%23334155' stroke='%2364748b' stroke-width='4'/%3E%3C/svg%3E";

// --- DOM Ready Initialization ---
document.addEventListener('DOMContentLoaded', () => {
  initIcons();
  initTheme();
  initRouter();
  initSidebar();
  initGlobalSearch();
  initExitSearch();
  initNotifications();
  initEntryWorkflow();
  initExitWorkflow();
  initGridFilters();
  initExceptionsActions();
  initSettingsActions();
  initProfileDropdown();
  updateUserDisplay();
  initHistoryFilters();

  // Load initial backend telemetry
  loadBackendTelemetry();

  // Background polling intervals for real-time reactivity
  setInterval(loadSlots, 4000);
  setInterval(loadActiveSessions, 3000);
  setInterval(loadSessionHistory, 8000);
  setInterval(loadReports, 10000);
  setInterval(loadExceptions, 8000);
  setInterval(updateLiveDurationTimers, 1000);
});

function initIcons() {
  if (window.lucide && typeof window.lucide.createIcons === 'function') {
    window.lucide.createIcons();
  }
}

// --- Theme Management ---
function initTheme() {
  const saved = localStorage.getItem('epark_theme') || 'dark';
  if (saved === 'light') {
    document.body.classList.add('light-theme');
  } else {
    document.body.classList.remove('light-theme');
  }
  updateThemeIcon();

  const toggleBtn = document.getElementById('themeToggleBtn');
  if (toggleBtn) {
    toggleBtn.addEventListener('click', () => {
      document.body.classList.toggle('light-theme');
      const isLight = document.body.classList.contains('light-theme');
      localStorage.setItem('epark_theme', isLight ? 'light' : 'dark');
      updateThemeIcon();
      showToast('Theme updated', isLight ? 'Light mode enabled' : 'Dark mode enabled', 'info');
    });
  }
}

function updateThemeIcon() {
  const toggleBtn = document.getElementById('themeToggleBtn');
  if (!toggleBtn) return;
  const isLight = document.body.classList.contains('light-theme');
  toggleBtn.innerHTML = isLight 
    ? '<i data-lucide="moon" class="w-4 h-4 text-blue-500"></i>' 
    : '<i data-lucide="sun" class="w-4 h-4 text-amber-400"></i>';
  initIcons();
}

// --- Router System (Hash-based) ---
function initRouter() {
  window.addEventListener('hashchange', handleRoute);
  
  // Navigation link click delegates
  document.querySelectorAll('[data-route]').forEach(el => {
    el.addEventListener('click', (e) => {
      e.preventDefault();
      const route = el.getAttribute('data-route');
      navigateTo(route);
    });
  });

  // Initial route
  const hash = window.location.hash.replace('#', '') || 'dashboard';
  navigateTo(hash);
  handleRoute();
}

function navigateTo(route) {
  if (window.location.hash === '#' + route) {
    handleRoute();
  } else {
    window.location.hash = route;
  }
}

function handleRoute() {
  const route = window.location.hash.replace('#', '') || 'dashboard';
  state.currentRoute = route;

  // Handle Auth screens
  const authContainer = document.getElementById('authContainer');
  const appContainer = document.getElementById('appContainer');

  if (route === 'login' || route === 'register') {
    if (authContainer) authContainer.classList.remove('hidden');
    if (appContainer) appContainer.classList.add('hidden');
    
    document.getElementById('view-login')?.classList.toggle('hidden', route !== 'login');
    document.getElementById('view-register')?.classList.toggle('hidden', route !== 'register');
    initIcons();
    return;
  }

  // App screens
  if (authContainer) authContainer.classList.add('hidden');
  if (appContainer) appContainer.classList.remove('hidden');

  // Update Active Sidebar Link
  document.querySelectorAll('.nav-item').forEach(el => {
    const r = el.getAttribute('data-route');
    if (r === route) {
      el.classList.add('active');
    } else {
      el.classList.remove('active');
    }
  });

  // Breadcrumb
  const breadcrumb = document.getElementById('pageTitleBreadcrumb');
  if (breadcrumb) {
    const titles = {
      dashboard: 'Dashboard',
      entry: 'Vehicle Entry Registration',
      exit: 'Vehicle Exit & Billing',
      grid: 'Live Parking Grid',
      sessions: 'Active Parking Sessions',
      history: 'Session History',
      reports: 'Reports & Revenue Analytics',
      exceptions: 'Exceptions & Bans Queue',
      settings: 'System Settings'
    };
    breadcrumb.textContent = titles[route] || 'Dashboard';
  }

  // Show Active View Panel
  document.querySelectorAll('.view-panel').forEach(panel => {
    panel.classList.add('hidden');
  });

  const activePanel = document.getElementById(`view-${route}`);
  if (activePanel) {
    activePanel.classList.remove('hidden');
  } else {
    document.getElementById('view-dashboard')?.classList.remove('hidden');
  }

  // Auto-populate & synchronize exit terminal on navigation
  if (route === 'exit') {
    loadActiveSessions().then(() => {
      populateExitSessionSelect();
      if (state.exitWizard.selectedSessionId) {
        handleExitSessionSelect(state.exitWizard.selectedSessionId);
      } else if (state.activeSessions.length > 0) {
        handleExitSessionSelect(state.activeSessions[0].session_id);
      }
    });
  }

  if (route === 'history' || route === 'dashboard') {
    loadSessionHistory();
  }

  // Close mobile sidebar on route switch
  document.getElementById('appSidebar')?.classList.remove('mobile-open');

  // Re-init icons
  initIcons();

  // Scroll to top smoothly
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

// --- Sidebar Collapse & Mobile Menu ---
function initSidebar() {
  const sidebar = document.getElementById('appSidebar');
  const appShell = document.querySelector('.app-shell');
  const collapseBtn = document.getElementById('btnSidebarCollapse');
  const mobileToggleBtn = document.getElementById('btnMobileSidebarToggle');

  if (collapseBtn && sidebar && appShell) {
    collapseBtn.addEventListener('click', () => {
      sidebar.classList.toggle('collapsed');
      appShell.classList.toggle('sidebar-collapsed');
    });
  }

  if (mobileToggleBtn && sidebar) {
    mobileToggleBtn.addEventListener('click', () => {
      sidebar.classList.toggle('mobile-open');
    });
  }
}

// --- Global Search (⌘K / Ctrl+K) ---
function initGlobalSearch() {
  const searchInput = document.getElementById('globalSearchInput');

  window.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'k') {
      e.preventDefault();
      searchInput?.focus();
    }
  });

  if (searchInput) {
    searchInput.addEventListener('input', (e) => {
      const q = e.target.value.trim().toUpperCase();
      if (!q) return;

      // Filter sessions
      const matched = state.activeSessions.find(s => 
        s.vehicle_plate.includes(q) || s.slot_id.includes(q) || s.session_id.includes(q)
      );

      if (matched && e.key === 'Enter') {
        navigateTo('sessions');
        showToast('Search Match', `Found vehicle ${matched.vehicle_plate} in bay ${matched.slot_id}`, 'info');
      }
    });
  }
}

// --- Exit View Vehicle Search ---
function initExitSearch() {
  const exitSearch = document.getElementById('exitSearchInput');
  if (!exitSearch) return;

  exitSearch.addEventListener('input', (e) => {
    const q = e.target.value.trim().toUpperCase();
    filterExitSessionSelect(q);
  });

  exitSearch.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      exitSearch.value = '';
      filterExitSessionSelect('');
    }
  });
}

function filterExitSessionSelect(q) {
  const select = document.getElementById('exitSessionSelect');
  if (!select) return;

  const currentVal = state.exitWizard.selectedSessionId || select.value;

  const filtered = q
    ? state.activeSessions.filter(s =>
        s.vehicle_plate.toUpperCase().includes(q) ||
        (s.slot_id || '').toUpperCase().includes(q) ||
        (s.session_id || '').toUpperCase().includes(q)
      )
    : state.activeSessions;

  select.innerHTML = '<option value="">-- Choose Active Session --</option>' +
    filtered.map(s => `
      <option value="${s.session_id}" ${s.session_id === currentVal ? 'selected' : ''}>
        ${s.vehicle_plate} — ${s.slot_id} (${s.make_model || 'Vehicle'})${s.status === 'PENDING_PAYMENT' ? ' [Pending Payment]' : ''}
      </option>
    `).join('');

  if (currentVal && filtered.some(s => s.session_id === currentVal)) {
    select.value = currentVal;
  }

  if (q && filtered.length === 0) {
    select.innerHTML = '<option value="">No match for "' + q + '"</option>';
  }
}

// --- Backend Telemetry Loaders ---
async function loadBackendTelemetry() {
  await Promise.all([
    loadSlots(),
    loadActiveSessions(),
    loadSessionHistory(),
    loadReports(),
    loadExceptions(),
    checkHealth()
  ]);
  updateDashboardGreeting();
}

async function checkHealth() {
  try {
    const res = await fetch('/api/health');
    const data = await res.json();
    const pill = document.getElementById('backendStatusPill');
    if (pill) {
      if (data.status === 'UP') {
        pill.textContent = data.demoMode ? 'API Online (Demo)' : 'API Online (PostgreSQL)';
      } else {
        pill.textContent = 'Degraded';
        pill.parentElement.className = 'flex items-center space-x-1.5 px-2.5 py-1 rounded-full bg-amber-500/10 text-amber-400 border border-amber-500/20 text-[11px] font-semibold';
      }
    }
  } catch (_) {
    const pill = document.getElementById('backendStatusPill');
    if (pill) {
      pill.textContent = 'Offline';
      pill.parentElement.className = 'flex items-center space-x-1.5 px-2.5 py-1 rounded-full bg-rose-500/10 text-rose-400 border border-rose-500/20 text-[11px] font-semibold';
    }
  }
}

async function loadSlots() {
  try {
    const res = await fetch('/api/slots');
    const data = await res.json();
    if (!data.success) return;

    state.slots = data.slots || [];
    const stats = data.stats || {};

    // 1. Update KPI Metric Cards directly from live slot state
    const totalEl = document.getElementById('metricTotalBays');
    const availEl = document.getElementById('metricAvailableBays');
    const activeEl = document.getElementById('metricActiveParked');

    const totalCount = stats.total || (state.slots.length > 0 ? state.slots.length : 28);
    const occupiedCount = state.slots.filter(s => s.is_occupied === 1).length;
    const vacantCount = Math.max(0, totalCount - occupiedCount);

    if (totalEl) totalEl.textContent = totalCount;
    if (availEl) availEl.textContent = vacantCount;
    if (activeEl) activeEl.textContent = occupiedCount;

    // Quick summaries
    const quickVacant = document.getElementById('quickVacantSummary');
    if (quickVacant) quickVacant.textContent = `${vacantCount} Bays Available`;

    const quickOccupied = document.getElementById('quickOccupiedSummary');
    if (quickOccupied) quickOccupied.textContent = `${occupiedCount} Active Session(s)`;

    // 2. Render Live Parking Grid Page
    renderLiveParkingGrid();

    // 3. Render Entry Slot Picker
    renderEntrySlotPicker();

  } catch (err) {
    console.warn('Failed to load slots:', err);
  }
}

async function loadActiveSessions() {
  try {
    const res = await fetch('/api/sessions/active');
    const data = await res.json();
    if (!data.success) return;

    state.activeSessions = data.sessions || [];

    // Update badges
    const badge = document.getElementById('sidebarSessionBadge');
    if (badge) badge.textContent = state.activeSessions.length;

    // Render dashboard recent table
    renderDashboardSessionsTable();

    // Render dedicated sessions page table
    renderSessionsPageTable();

    // Update Exit session select dropdown
    populateExitSessionSelect();

  } catch (err) {
    console.warn('Failed to load active sessions:', err);
  }
}

async function loadReports() {
  try {
    const res = await fetch('/api/reports/daily');
    const data = await res.json();
    if (!data.success) return;

    state.reports = data;

    const revEl = document.getElementById('metricTotalRevenue');
    const agnEl = document.getElementById('metricAgencyShare');
    const repGross = document.getElementById('repGrossRevenue');
    const repAgn = document.getElementById('repAgencyShare');
    const repFac = document.getElementById('repFacilityShare');

    const s = data.summary || data;
    const totalRev = Number(s.totalRevenueCollected ?? s.totalRevenue ?? data.totalRevenue ?? 0);
    const agencyShare = Number(s.agencyShare10Percent ?? s.agencyRevenueShare ?? data.agencyRevenueShare ?? 0);
    const facilityShare = Number(s.collegeFacilityShare90Percent ?? s.facilityRevenueShare ?? data.facilityRevenueShare ?? (totalRev - agencyShare));

    if (revEl) revEl.textContent = `₹${totalRev.toFixed(0)}`;
    if (agnEl) agnEl.textContent = `₹${agencyShare.toFixed(0)}`;

    if (repGross) repGross.textContent = `₹${totalRev.toFixed(2)}`;
    if (repAgn) repAgn.textContent = `₹${agencyShare.toFixed(2)}`;
    if (repFac) repFac.textContent = `₹${facilityShare.toFixed(2)}`;

  } catch (err) {
    console.warn('Failed to load daily reports:', err);
  }
}

async function loadExceptions() {
  try {
    const res = await fetch('/api/exceptions');
    const data = await res.json();
    if (!data.success) return;

    state.exceptions = data.overdueSessions || [];

    const badge = document.getElementById('sidebarExceptionBadge');
    const metricCount = document.getElementById('metricOverdueCount');

    const count = state.exceptions.length;
    if (badge) badge.textContent = count;
    if (metricCount) metricCount.textContent = count;

    renderExceptionsTable();

  } catch (err) {
    console.warn('Failed to load exceptions:', err);
  }
}

function updateDashboardGreeting() {
  const el = document.getElementById('dashboardGreeting');
  if (!el) return;

  const hour = new Date().getHours();
  let timeStr = 'Good afternoon';
  if (hour < 12) timeStr = 'Good morning';
  else if (hour >= 17) timeStr = 'Good evening';

  const displayName = state.currentUser?.name || 'Attendant';
  el.textContent = `${timeStr}, ${displayName} 👋`;
}

// --- Live Parking Grid Rendering ---
let gridFilterZone = 'ALL';

function initGridFilters() {
  document.getElementById('gridFilterAll')?.addEventListener('click', () => {
    gridFilterZone = 'ALL';
    updateFilterButtonStyles('gridFilterAll');
    renderLiveParkingGrid();
  });
  document.getElementById('gridFilterZoneA')?.addEventListener('click', () => {
    gridFilterZone = '2W';
    updateFilterButtonStyles('gridFilterZoneA');
    renderLiveParkingGrid();
  });
  document.getElementById('gridFilterZoneB')?.addEventListener('click', () => {
    gridFilterZone = '4W';
    updateFilterButtonStyles('gridFilterZoneB');
    renderLiveParkingGrid();
  });
}

function updateFilterButtonStyles(activeId) {
  ['gridFilterAll', 'gridFilterZoneA', 'gridFilterZoneB'].forEach(id => {
    const btn = document.getElementById(id);
    if (!btn) return;
    if (id === activeId) {
      btn.className = 'btn-primary text-xs py-1.5 px-3';
    } else {
      btn.className = 'btn-secondary text-xs py-1.5 px-3';
    }
  });
}

function renderLiveParkingGrid() {
  const container = document.getElementById('liveGridContainer');
  if (!container) return;

  let filtered = state.slots;
  if (gridFilterZone !== 'ALL') {
    filtered = filtered.filter(s => s.category === gridFilterZone);
  }

  // Update counts
  const vacantCount = filtered.filter(s => s.is_occupied === 0).length;
  const occupiedCount = filtered.filter(s => s.is_occupied === 1).length;

  const vCountEl = document.getElementById('gridVacantCount');
  const oCountEl = document.getElementById('gridOccupiedCount');
  if (vCountEl) vCountEl.textContent = `${vacantCount} Vacant`;
  if (oCountEl) oCountEl.textContent = `${occupiedCount} Occupied`;

  container.innerHTML = filtered.map(slot => {
    const isOccupied = slot.is_occupied === 1;
    const is2W = slot.category === '2W';
    const statusClass = isOccupied ? 'bay-occupied' : 'bay-vacant';
    const iconName = is2W ? 'bike' : 'car';

    return `
      <div class="bay-card ${statusClass}" onclick="openBayDetailDrawer('${slot.slot_id}')" tabindex="0">
        <div class="flex items-center justify-between w-full text-[10px] font-bold">
          <span class="font-mono">${slot.slot_id}</span>
          <span class="uppercase tracking-wider opacity-80">${slot.category}</span>
        </div>
        
        <div class="my-1">
          <i data-lucide="${iconName}" class="w-6 h-6"></i>
        </div>

        <div class="text-[10px] font-bold tracking-wider">
          ${isOccupied ? 'OCCUPIED' : 'AVAILABLE'}
        </div>

        ${slot.vehicle_plate ? `<div class="text-[9px] font-mono font-semibold bg-black/30 px-1.5 py-0.5 rounded truncate max-w-full">${slot.vehicle_plate}</div>` : ''}
      </div>
    `;
  }).join('');

  initIcons();
}

// --- Bay Detail Slide-Over Drawer ---
function openBayDetailDrawer(slotId) {
  const slot = state.slots.find(s => s.slot_id === slotId);
  if (!slot) return;

  document.getElementById('drawerBayId').textContent = slot.slot_id;
  document.getElementById('drawerBayZone').textContent = slot.zone;
  document.getElementById('drawerEsp32Id').textContent = slot.hardware_esp32_id || `ESP32-NODE-${slot.slot_id}`;
  document.getElementById('drawerSensorState').textContent = slot.sensor_status || 'ONLINE';

  const isOccupied = slot.is_occupied === 1;
  const statusDot = document.getElementById('drawerBayStatusDot');
  const statusText = document.getElementById('drawerBayStatusText');
  const occupancyInfo = document.getElementById('drawerOccupancyInfo');
  const actionBtn = document.getElementById('drawerActionBtn');

  if (isOccupied) {
    statusDot.className = 'w-3 h-3 rounded-full bg-rose-500';
    statusText.className = 'font-bold text-sm text-rose-400';
    statusText.textContent = 'OCCUPIED';
    occupancyInfo.classList.remove('hidden');

    document.getElementById('drawerPlateText').textContent = slot.vehicle_plate || 'MH12AB1234';
    document.getElementById('drawerEntryTime').textContent = slot.entry_time ? new Date(slot.entry_time).toLocaleTimeString('en-IN') : 'Just now';
    document.getElementById('drawerDuration').textContent = 'Active Session';

    actionBtn.textContent = 'Process Exit';
    actionBtn.className = 'btn-success text-xs';
    actionBtn.onclick = () => {
      closeBayDetailDrawer();
      navigateTo('exit');
      if (slot.current_session_id) {
        handleExitSessionSelect(slot.current_session_id);
      }
    };
  } else {
    statusDot.className = 'w-3 h-3 rounded-full bg-emerald-500';
    statusText.className = 'font-bold text-sm text-emerald-400';
    statusText.textContent = 'AVAILABLE';
    occupancyInfo.classList.add('hidden');

    actionBtn.textContent = 'Assign For Entry';
    actionBtn.className = 'btn-primary text-xs';
    actionBtn.onclick = () => {
      closeBayDetailDrawer();
      state.entryWizard.selectedSlot = slot.slot_id;
      navigateTo('entry');
      setEntryStep(4);
    };
  }

  // Bind simulate sensor toggle button
  const toggleBtn = document.getElementById('btnToggleBaySensor');
  if (toggleBtn) {
    toggleBtn.onclick = async () => {
      try {
        const nextState = slot.sensor_status === 'ONLINE' ? 'OFFLINE' : 'ONLINE';
        const res = await fetch(`/api/slots/${slot.slot_id}/sensor-toggle`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sensor_status: nextState })
        });
        const data = await res.json();
        if (data.success) {
          slot.sensor_status = nextState;
          document.getElementById('drawerSensorState').textContent = nextState;
          showToast('Sensor Toggled', `Bay ${slot.slot_id} sensor is now ${nextState}`, 'success');
          loadSlots();
        }
      } catch (e) {
        showToast('Sensor Error', e.message, 'error');
      }
    };
  }

  const drawer = document.getElementById('bayDetailDrawerBackdrop');
  if (drawer) drawer.classList.add('open');
  initIcons();
}

function closeBayDetailDrawer() {
  document.getElementById('bayDetailDrawerBackdrop')?.classList.remove('open');
}

// --- Active Sessions Rendering ---
function renderDashboardSessionsTable() {
  const tbody = document.getElementById('dashboardSessionsTbody');
  if (!tbody) return;

  if (state.activeSessions.length === 0) {
    tbody.innerHTML = `<tr><td colspan="7" class="py-6 text-center text-slate-500">No active vehicles parked currently.</td></tr>`;
    return;
  }

  tbody.innerHTML = state.activeSessions.slice(0, 5).map((s, idx) => {
    const isOverdue = s.duration_seconds > 10800; // >180m
    const isPendingPayment = s.status === 'PENDING_PAYMENT';
    const statusBadge = isOverdue 
      ? `<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-rose-500/10 text-rose-400 border border-rose-500/20">Overdue</span>`
      : isPendingPayment
      ? `<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-500/10 text-amber-400 border border-amber-500/20">Pending Pay</span>`
      : `<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-500/10 text-emerald-400 border border-emerald-500/20">Active</span>`;

    return `
      <tr class="hover:bg-[var(--bg-surface-hover)] transition">
        <td class="py-2.5 px-3 font-bold font-mono text-[var(--text-primary)]">${s.vehicle_plate}</td>
        <td class="py-2.5 px-3 text-[var(--text-secondary)]">${s.make_model || 'Standard Vehicle'}</td>
        <td class="py-2.5 px-3 font-mono font-semibold text-blue-400">${s.slot_id}</td>
        <td class="py-2.5 px-3 text-[var(--text-muted)]">${new Date(s.entry_time).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })}</td>
        <td class="py-2.5 px-3 font-mono text-amber-400 font-medium session-duration-ticker" data-entry="${s.entry_time}">${formatDuration(s.duration_seconds || 0)}</td>
        <td class="py-2.5 px-3">${statusBadge}</td>
        <td class="py-2.5 px-3 text-right">
          <button onclick="quickExitSession('${s.session_id}')" class="btn-secondary text-[11px] py-1 px-2.5">
            Exit
          </button>
        </td>
      </tr>
    `;
  }).join('');
}

function renderSessionsPageTable() {
  const tbody = document.getElementById('sessionsPageTbody');
  if (!tbody) return;

  if (state.activeSessions.length === 0) {
    tbody.innerHTML = `<tr><td colspan="8" class="py-8 text-center text-slate-500">No active sessions. Facility is vacant.</td></tr>`;
    return;
  }

  tbody.innerHTML = state.activeSessions.map((s, idx) => {
    const isOverdue = s.duration_seconds > 10800;
    const isPendingPayment = s.status === 'PENDING_PAYMENT';
    const statusBadge = isOverdue 
      ? `<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-rose-500/10 text-rose-400 border border-rose-500/20">Overdue</span>`
      : isPendingPayment
      ? `<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-500/10 text-amber-400 border border-amber-500/20">Pending Pay</span>`
      : `<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-500/10 text-emerald-400 border border-emerald-500/20">Active</span>`;

    return `
      <tr class="hover:bg-[var(--bg-surface-hover)] transition">
        <td class="py-2.5 px-3 font-mono text-[var(--text-muted)]">${idx + 1}</td>
        <td class="py-2.5 px-3 font-bold font-mono text-[var(--text-primary)]">${s.vehicle_plate}</td>
        <td class="py-2.5 px-3 text-[var(--text-secondary)]">${s.make_model || 'Vehicle'} (${s.category})</td>
        <td class="py-2.5 px-3 font-mono font-semibold text-blue-400">${s.slot_id}</td>
        <td class="py-2.5 px-3 text-[var(--text-muted)]">${new Date(s.entry_time).toLocaleTimeString('en-IN')}</td>
        <td class="py-2.5 px-3 font-mono text-amber-400 font-semibold session-duration-ticker" data-entry="${s.entry_time}">${formatDuration(s.duration_seconds || 0)}</td>
        <td class="py-2.5 px-3">${statusBadge}</td>
        <td class="py-2.5 px-3 text-right space-x-1.5">
          <button onclick="quickExitSession('${s.session_id}')" class="btn-success text-xs py-1 px-3">
            Process Exit
          </button>
        </td>
      </tr>
    `;
  }).join('');
}

function updateLiveDurationTimers() {
  document.querySelectorAll('.session-duration-ticker').forEach(el => {
    const entryTime = el.getAttribute('data-entry');
    if (!entryTime) return;
    const diffSec = Math.floor((Date.now() - new Date(entryTime).getTime()) / 1000);
    if (diffSec >= 0) {
      el.textContent = formatDuration(diffSec);
    }
  });
}

function formatDuration(seconds) {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  if (h > 0) return `${h}h ${m}m ${s}s`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

// --- Session History Workflow ---
async function loadSessionHistory() {
  try {
    const res = await fetch('/api/sessions/history');
    const data = await res.json();
    if (!data.success) return;

    state.sessionHistory = data.history || [];

    // Update sidebar badge
    const badge = document.getElementById('sidebarHistoryBadge');
    if (badge) {
      badge.textContent = state.sessionHistory.length;
      badge.classList.toggle('hidden', state.sessionHistory.length === 0);
    }

    renderDashboardHistoryTable();
    renderHistoryPageTable();
    updateHistoryMetrics();

    // Set today's date in dashboard history card
    const dateEl = document.getElementById('dashboardHistoryDateDisplay');
    if (dateEl) {
      dateEl.textContent = new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
    }
  } catch (err) {
    console.warn('Failed to load session history:', err);
  }
}

function filterDashboardHistory(mode) {
  state.historyFilter = mode;
  const todayBtn = document.getElementById('dashHistoryFilterToday');
  const yestBtn = document.getElementById('dashHistoryFilterYesterday');

  if (todayBtn && yestBtn) {
    if (mode === 'today') {
      todayBtn.className = 'px-3 py-1 rounded-lg font-semibold bg-blue-600 text-white transition';
      yestBtn.className = 'px-3 py-1 rounded-lg font-semibold text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition';
    } else {
      yestBtn.className = 'px-3 py-1 rounded-lg font-semibold bg-blue-600 text-white transition';
      todayBtn.className = 'px-3 py-1 rounded-lg font-semibold text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition';
    }
  }
  renderDashboardHistoryTable();
}

function formatHistoryDuration(seconds) {
  if (!seconds || seconds <= 0) return '0m';
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (h > 0) return m > 0 ? `${h}h ${m}m` : `${h}h`;
  return `${m}m`;
}

function formatTimeOnly(dateStr) {
  if (!dateStr) return '--:--';
  try {
    return new Date(dateStr).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: true });
  } catch (_) {
    return '--:--';
  }
}

function renderDashboardHistoryTable() {
  const tbody = document.getElementById('dashboardHistoryTbody');
  if (!tbody) return;

  let items = state.sessionHistory || [];
  if (items.length === 0) {
    tbody.innerHTML = `<tr><td colspan="11" class="py-6 text-center text-slate-500">No completed sessions found.</td></tr>`;
    return;
  }

  // Display top 5 for dashboard preview
  tbody.innerHTML = items.slice(0, 5).map((s, idx) => `
    <tr class="hover:bg-[var(--bg-surface-hover)] transition">
      <td class="py-2.5 px-3 font-mono text-[var(--text-muted)]">${idx + 1}</td>
      <td class="py-2.5 px-3 font-bold font-mono text-[var(--text-primary)]">${s.vehicle_plate}</td>
      <td class="py-2.5 px-3 text-[var(--text-secondary)]">${s.vehicle_type || 'Car (4W)'}</td>
      <td class="py-2.5 px-3 font-mono font-semibold text-blue-500">${s.slot_id}</td>
      <td class="py-2.5 px-3 text-[var(--text-muted)]">${formatTimeOnly(s.entry_time)}</td>
      <td class="py-2.5 px-3 text-[var(--text-muted)]">${formatTimeOnly(s.exit_time)}</td>
      <td class="py-2.5 px-3 font-mono font-medium text-[var(--text-secondary)]">${formatHistoryDuration(s.duration_seconds)}</td>
      <td class="py-2.5 px-3 font-bold text-[var(--text-primary)]">₹${Number(s.fee || 0).toFixed(0)}</td>
      <td class="py-2.5 px-3 text-[var(--text-secondary)]">${s.payment_method || 'UPI'}</td>
      <td class="py-2.5 px-3">
        <span class="px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-emerald-500/10 text-emerald-400 border border-emerald-500/20">Completed</span>
      </td>
      <td class="py-2.5 px-3 text-right">
        <button onclick="viewHistoryReceipt('${s.session_id}')" class="p-1.5 rounded-lg text-blue-400 hover:text-blue-300 hover:bg-blue-500/10 border border-blue-500/20 transition" title="View & Print Receipt">
          <i data-lucide="file-text" class="w-3.5 h-3.5"></i>
        </button>
      </td>
    </tr>
  `).join('');

  initIcons();
}

function renderHistoryPageTable() {
  const tbody = document.getElementById('historyPageTbody');
  if (!tbody) return;

  const search = (document.getElementById('historyFilterInput')?.value || '').trim().toUpperCase();
  const payFilter = document.getElementById('historyPaymentFilterSelect')?.value || 'ALL';
  const catFilter = document.getElementById('historyCategoryFilterSelect')?.value || 'ALL';

  let items = (state.sessionHistory || []).filter(s => {
    if (search && !s.vehicle_plate.includes(search) && !s.slot_id.includes(search) && !s.session_id.includes(search)) {
      return false;
    }
    if (payFilter !== 'ALL') {
      const pm = (s.payment_method || '').toUpperCase();
      if (payFilter === 'UPI' && !pm.includes('UPI')) return false;
      if (payFilter === 'CARD' && !pm.includes('CARD') && !pm.includes('RAZORPAY')) return false;
      if (payFilter === 'CASH' && !pm.includes('CASH')) return false;
      if (payFilter === 'FREE' && Number(s.fee) > 0) return false;
    }
    if (catFilter !== 'ALL') {
      if (catFilter === '4W' && !s.vehicle_type.includes('4W')) return false;
      if (catFilter === '2W' && !s.vehicle_type.includes('2W')) return false;
    }
    return true;
  });

  if (items.length === 0) {
    tbody.innerHTML = `<tr><td colspan="11" class="py-8 text-center text-slate-500">No session history matches the selected filters.</td></tr>`;
    return;
  }

  tbody.innerHTML = items.map((s, idx) => `
    <tr class="hover:bg-[var(--bg-surface-hover)] transition">
      <td class="py-2.5 px-3 font-mono text-[var(--text-muted)]">${idx + 1}</td>
      <td class="py-2.5 px-3 font-bold font-mono text-[var(--text-primary)]">${s.vehicle_plate}</td>
      <td class="py-2.5 px-3 text-[var(--text-secondary)]">${s.vehicle_type || 'Car (4W)'}</td>
      <td class="py-2.5 px-3 font-mono font-semibold text-blue-500">${s.slot_id}</td>
      <td class="py-2.5 px-3 text-[var(--text-muted)]">${formatTimeOnly(s.entry_time)}</td>
      <td class="py-2.5 px-3 text-[var(--text-muted)]">${formatTimeOnly(s.exit_time)}</td>
      <td class="py-2.5 px-3 font-mono font-medium text-[var(--text-secondary)]">${formatHistoryDuration(s.duration_seconds)}</td>
      <td class="py-2.5 px-3 font-bold text-[var(--text-primary)]">₹${Number(s.fee || 0).toFixed(0)}</td>
      <td class="py-2.5 px-3 text-[var(--text-secondary)]">${s.payment_method || 'UPI'}</td>
      <td class="py-2.5 px-3">
        <span class="px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-emerald-500/10 text-emerald-400 border border-emerald-500/20">Completed</span>
      </td>
      <td class="py-2.5 px-3 text-right">
        <button onclick="viewHistoryReceipt('${s.session_id}')" class="p-1.5 rounded-lg text-blue-400 hover:text-blue-300 hover:bg-blue-500/10 border border-blue-500/20 transition" title="View & Print Receipt">
          <i data-lucide="file-text" class="w-3.5 h-3.5"></i>
        </button>
      </td>
    </tr>
  `).join('');

  initIcons();
}

function updateHistoryMetrics() {
  const items = state.sessionHistory || [];
  const countEl = document.getElementById('metricHistoryCount');
  const revEl = document.getElementById('metricHistoryRevenue');
  const durEl = document.getElementById('metricHistoryAvgDuration');
  const digiEl = document.getElementById('metricHistoryDigitalRate');

  if (countEl) countEl.textContent = items.length;
  if (revEl) {
    const total = items.reduce((sum, s) => sum + Number(s.fee || 0), 0);
    revEl.textContent = `₹${total.toFixed(0)}`;
  }
  if (durEl) {
    const avgSec = items.length > 0 ? Math.round(items.reduce((sum, s) => sum + Number(s.duration_seconds || 0), 0) / items.length) : 0;
    durEl.textContent = formatHistoryDuration(avgSec);
  }
  if (digiEl) {
    const digitalCount = items.filter(s => (s.payment_method || '').toUpperCase() !== 'CASH').length;
    const rate = items.length > 0 ? Math.round((digitalCount / items.length) * 100) : 100;
    digiEl.textContent = `${rate}%`;
  }
}

function initHistoryFilters() {
  document.getElementById('historyFilterInput')?.addEventListener('input', renderHistoryPageTable);
  document.getElementById('historyPaymentFilterSelect')?.addEventListener('change', renderHistoryPageTable);
  document.getElementById('historyCategoryFilterSelect')?.addEventListener('change', renderHistoryPageTable);
}

function viewHistoryReceipt(sessionId) {
  const session = (state.sessionHistory || []).find(s => s.session_id === sessionId);
  if (!session) return;

  const modal = document.getElementById('historyReceiptModal');
  if (!modal) return;

  document.getElementById('histRcptSessionId').textContent = session.session_id;
  document.getElementById('histRcptPlate').textContent = session.vehicle_plate;
  document.getElementById('histRcptVehicle').textContent = session.vehicle_type || 'Car (4W)';
  document.getElementById('histRcptSlot').textContent = session.slot_id;
  document.getElementById('histRcptEntryTime').textContent = formatTimeOnly(session.entry_time);
  document.getElementById('histRcptExitTime').textContent = formatTimeOnly(session.exit_time);
  document.getElementById('histRcptDuration').textContent = formatHistoryDuration(session.duration_seconds);
  document.getElementById('histRcptAmount').textContent = `₹${Number(session.fee || 0).toFixed(2)}`;
  document.getElementById('histRcptMethod').textContent = session.payment_method || 'UPI';

  modal.classList.add('open');
  initIcons();
}

function closeHistoryReceiptModal() {
  document.getElementById('historyReceiptModal')?.classList.remove('open');
}

// --- Entry Workflow ---
function initEntryWorkflow() {
  // Set default preview image
  const previewImg = document.getElementById('previewImage');
  if (previewImg && !previewImg.src) {
    previewImg.src = DEFAULT_CAR_SVG;
  }

  // Image Upload Trigger
  const chooseBtn = document.getElementById('btnChooseImage');
  const fileInput = document.getElementById('vehicleImageInput');
  const dropzone = document.getElementById('uploadPane');

  if (chooseBtn && fileInput) {
    chooseBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      fileInput.click();
    });
  }

  if (dropzone && fileInput) {
    dropzone.addEventListener('click', () => fileInput.click());
    dropzone.addEventListener('dragover', (e) => { e.preventDefault(); dropzone.classList.add('border-blue-500'); });
    dropzone.addEventListener('dragleave', () => dropzone.classList.remove('border-blue-500'));
    dropzone.addEventListener('drop', (e) => {
      e.preventDefault();
      dropzone.classList.remove('border-blue-500');
      if (e.dataTransfer.files && e.dataTransfer.files[0]) {
        handleFileSelection(e.dataTransfer.files[0]);
      }
    });

    fileInput.addEventListener('change', (e) => {
      if (e.target.files && e.target.files[0]) {
        handleFileSelection(e.target.files[0]);
      }
    });
  }

  // Camera Tab Toggles
  const tabUpload = document.getElementById('tabBtnUploadImage');
  const tabCamera = document.getElementById('tabBtnUseCamera');
  const uploadPane = document.getElementById('uploadPane');
  const cameraPane = document.getElementById('cameraPane');
  const videoEl = document.getElementById('cameraVideo');
  const captureBtn = document.getElementById('btnCaptureFrame');
  const stopCamBtn = document.getElementById('btnStopCamera');

  if (tabUpload && tabCamera && uploadPane && cameraPane) {
    tabUpload.addEventListener('click', () => {
      tabUpload.className = 'btn-primary text-xs py-1.5 px-3';
      tabCamera.className = 'btn-secondary text-xs py-1.5 px-3';
      uploadPane.classList.remove('hidden');
      cameraPane.classList.add('hidden');
      stopCameraStream();
    });

    tabCamera.addEventListener('click', async () => {
      tabCamera.className = 'btn-primary text-xs py-1.5 px-3';
      tabUpload.className = 'btn-secondary text-xs py-1.5 px-3';
      uploadPane.classList.add('hidden');
      cameraPane.classList.remove('hidden');
      await startCameraStream(videoEl);
    });

    if (stopCamBtn) {
      stopCamBtn.addEventListener('click', () => tabUpload.click());
    }

    if (captureBtn && videoEl) {
      captureBtn.addEventListener('click', () => {
        const canvas = document.getElementById('cameraCanvas');
        if (!canvas || !videoEl.videoWidth) return;
        canvas.width = videoEl.videoWidth;
        canvas.height = videoEl.videoHeight;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(videoEl, 0, 0, canvas.width, canvas.height);
        const dataUrl = canvas.toDataURL('image/jpeg', 0.85);
        stopCameraStream();
        tabUpload.click();
        processVehicleImage(dataUrl);
      });
    }
  }

  // Edit Plate Handlers
  const btnEditPlate = document.getElementById('btnEditOcrPlate');
  const ocrEditForm = document.getElementById('ocrEditForm');
  const inputEditPlate = document.getElementById('inputEditOcrPlate');
  const btnSavePlate = document.getElementById('btnSaveOcrEdit');
  const btnCancelPlate = document.getElementById('btnCancelOcrEdit');
  const btnRunTesseract = document.getElementById('btnRunTesseract');
  const ocrPromptMsg = document.getElementById('ocrPromptMsg');

  if (btnEditPlate && ocrEditForm && inputEditPlate) {
    btnEditPlate.addEventListener('click', () => {
      ocrEditForm.classList.remove('hidden');
      btnEditPlate.classList.add('hidden');
      if (btnCancelPlate) btnCancelPlate.classList.remove('hidden');
      if (ocrPromptMsg) {
        ocrPromptMsg.innerHTML = '<i data-lucide="edit-3" class="w-3.5 h-3.5 flex-shrink-0"></i><span>Edit vehicle registration number:</span>';
        ocrPromptMsg.className = 'text-[11px] text-blue-400 font-medium flex items-center space-x-1.5';
        initIcons();
      }
      inputEditPlate.value = state.entryWizard.plate || '';
      inputEditPlate.focus();
      inputEditPlate.select();
    });

    btnCancelPlate?.addEventListener('click', () => {
      if (state.entryWizard.plate) {
        ocrEditForm.classList.add('hidden');
        if (btnEditPlate) btnEditPlate.classList.remove('hidden');
        updateHSRPDisplay(state.entryWizard.plate, state.entryWizard.isManualEntry ? 'manual' : 'ocr');
      } else {
        showToast('Notice', 'Please enter a vehicle registration number to proceed', 'info');
      }
    });

    const saveManualPlate = () => {
      const val = inputEditPlate.value.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
      if (val) {
        if (val.length < 4) {
          showToast('Invalid Plate', 'Please enter at least 4 alphanumeric characters', 'warning');
          return;
        }
        state.entryWizard.plate = val;
        state.entryWizard.isManualEntry = true;
        updateHSRPDisplay(val, 'manual');
        ocrEditForm.classList.add('hidden');
        if (btnEditPlate) btnEditPlate.classList.remove('hidden');
        lookupRtoVehicle(val);
        const confirmPlate = document.getElementById('confirmPlate');
        if (confirmPlate) confirmPlate.textContent = val;
        showToast('Plate Saved', `Vehicle registration set to ${val}`, 'info');
      } else {
        showToast('Empty Plate', 'Please enter a vehicle registration number', 'warning');
      }
    };

    btnSavePlate?.addEventListener('click', saveManualPlate);

    inputEditPlate.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        saveManualPlate();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        if (state.entryWizard.plate) {
          ocrEditForm.classList.add('hidden');
          if (btnEditPlate) btnEditPlate.classList.remove('hidden');
        }
      }
    });

    inputEditPlate.addEventListener('input', (e) => {
      const cleaned = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '');
      e.target.value = cleaned;
      const plateDisp = document.getElementById('plateNumberDisplay');
      if (plateDisp) {
        if (cleaned) {
          const formatted = cleaned.length > 4 
            ? `${cleaned.substring(0, 2)} ${cleaned.substring(2, 4)} ${cleaned.substring(4, cleaned.length - 4)} ${cleaned.substring(cleaned.length - 4)}` 
            : cleaned;
          plateDisp.textContent = formatted.trim();
          plateDisp.classList.remove('opacity-50');
        } else {
          plateDisp.textContent = 'ENTER PLATE';
          plateDisp.classList.add('opacity-50');
        }
      }
    });
  }

  if (btnRunTesseract) {
    btnRunTesseract.addEventListener('click', () => {
      if (state.entryWizard.evidenceDataUrl) {
        processVehicleImage(state.entryWizard.evidenceDataUrl);
      } else {
        showToast('No Image', 'Please capture or upload a vehicle image first', 'warning');
      }
    });
  }

  // Send Mobile OTP
  const btnSendOtp = document.getElementById('btnSendMobileOtp');
  if (btnSendOtp) {
    btnSendOtp.addEventListener('click', async () => {
      const phoneInput = document.getElementById('entryDriverPhone');
      const phone = phoneInput ? phoneInput.value.trim() : '';
      if (!phone) {
        showToast('Missing Phone', 'Please enter a valid mobile number', 'warning');
        return;
      }
      btnSendOtp.disabled = true;
      btnSendOtp.textContent = 'Sending...';

      try {
        const res = await fetch('/api/otp/send-mobile', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ phone })
        });
        const data = await res.json();
        if (data.success) {
          showToast('OTP Sent', `Verification code sent to ${phone}`, 'success');
          // Start 60s cooldown
          let cd = 60;
          const timer = setInterval(() => {
            cd--;
            btnSendOtp.textContent = `Resend (${cd}s)`;
            if (cd <= 0) {
              clearInterval(timer);
              btnSendOtp.disabled = false;
              btnSendOtp.textContent = 'Send OTP';
            }
          }, 1000);
        } else {
          showToast('OTP Failed', data.error || 'Failed to dispatch OTP', 'error');
          btnSendOtp.disabled = false;
          btnSendOtp.textContent = 'Send OTP';
        }
      } catch (e) {
        showToast('Network Error', e.message, 'error');
        btnSendOtp.disabled = false;
        btnSendOtp.textContent = 'Send OTP';
      }
    });
  }

  // Verify Mobile OTP
  const btnVerifyOtp = document.getElementById('btnVerifyOtp');
  if (btnVerifyOtp) {
    btnVerifyOtp.addEventListener('click', async () => {
      const otpCode = document.getElementById('entryOtpCode')?.value.trim();
      const phone = document.getElementById('entryDriverPhone')?.value.trim();

      if (!otpCode || otpCode.length < 4) {
        showToast('Invalid OTP', 'Please enter the 6-digit OTP code', 'warning');
        return;
      }

      try {
        const res = await fetch('/api/otp/verify-mobile', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ phone, code: otpCode })
        });
        const data = await res.json();
        if (data.success) {
          state.entryWizard.isMobileVerified = true;
          document.getElementById('otpStatusMessage')?.classList.remove('hidden');
          showToast('Mobile Verified', 'Driver contact verified successfully', 'success');
        } else {
          showToast('Invalid OTP', data.error || 'OTP verification failed', 'error');
        }
      } catch (e) {
        showToast('Verification Error', e.message, 'error');
      }
    });
  }

  // Category Filter in Bay Allocation Step
  document.getElementById('slotFilterBtn4W')?.addEventListener('click', () => {
    state.entryWizard.category = '4W';
    document.getElementById('slotFilterBtn4W').className = 'btn-primary text-xs py-1.5 px-3';
    document.getElementById('slotFilterBtn2W').className = 'btn-secondary text-xs py-1.5 px-3';
    renderEntrySlotPicker();
  });
  document.getElementById('slotFilterBtn2W')?.addEventListener('click', () => {
    state.entryWizard.category = '2W';
    document.getElementById('slotFilterBtn2W').className = 'btn-primary text-xs py-1.5 px-3';
    document.getElementById('slotFilterBtn4W').className = 'btn-secondary text-xs py-1.5 px-3';
    renderEntrySlotPicker();
  });

  // Final Entry Submission
  document.getElementById('btnSubmitEntry')?.addEventListener('click', submitEntryRegistration);
}

function setEntryStep(stepNum) {
  // If advancing past Step 1, ensure plate is captured or saved
  if (stepNum > 1 && state.entryWizard.step === 1) {
    const inputEditPlate = document.getElementById('inputEditOcrPlate');
    if (inputEditPlate && inputEditPlate.value.trim() && !state.entryWizard.plate) {
      const val = inputEditPlate.value.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
      if (val.length >= 4) {
        state.entryWizard.plate = val;
        state.entryWizard.isManualEntry = true;
        updateHSRPDisplay(val, 'manual');
        lookupRtoVehicle(val);
        const ocrEditForm = document.getElementById('ocrEditForm');
        if (ocrEditForm) ocrEditForm.classList.add('hidden');
      }
    }

    if (!state.entryWizard.plate) {
      const ocrEditForm = document.getElementById('ocrEditForm');
      if (ocrEditForm) ocrEditForm.classList.remove('hidden');
      if (inputEditPlate) {
        inputEditPlate.focus();
        inputEditPlate.classList.add('border-amber-500');
        setTimeout(() => inputEditPlate.classList.remove('border-amber-500'), 2000);
      }
      showToast('Plate Required', 'Please enter a vehicle registration number before proceeding', 'warning');
      return;
    }
  }

  state.entryWizard.step = stepNum;

  // Update indicators
  for (let i = 1; i <= 5; i++) {
    const ind = document.getElementById(`stepIndicator${i}`);
    const pane = document.getElementById(`entryStep${i}`);
    if (!ind || !pane) continue;

    if (i < stepNum) {
      ind.className = 'step-item completed';
      ind.querySelector('.step-indicator').innerHTML = '<i data-lucide="check" class="w-3.5 h-3.5"></i>';
      pane.classList.add('hidden');
    } else if (i === stepNum) {
      ind.className = 'step-item active';
      ind.querySelector('.step-indicator').textContent = i;
      pane.classList.remove('hidden');
    } else {
      ind.className = 'step-item';
      ind.querySelector('.step-indicator').textContent = i;
      pane.classList.add('hidden');
    }
  }

  // Update step 5 confirm details
  if (stepNum === 5) {
    document.getElementById('confirmPlate').textContent = state.entryWizard.plate;
    document.getElementById('confirmCategory').textContent = state.entryWizard.category === '2W' ? '2W (Two-Wheeler)' : '4W (Four-Wheeler / LMV)';
    document.getElementById('confirmMakeModel').textContent = document.getElementById('entryMakeModel')?.value || 'Standard Vehicle';
    document.getElementById('confirmSlot').textContent = state.entryWizard.selectedSlot || 'Auto-allocated';
    document.getElementById('confirmPhone').textContent = document.getElementById('entryDriverPhone')?.value || '+91 9800000000';
    document.getElementById('confirmEmail').textContent = document.getElementById('entryDriverEmail')?.value || 'citizen@eparkniyantran.in';
  }

  initIcons();
}

function handleFileSelection(file) {
  const reader = new FileReader();
  reader.onload = (e) => {
    processVehicleImage(e.target.result);
  };
  reader.readAsDataURL(file);
}

async function startCameraStream(videoEl) {
  try {
    if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
      state.cameraStream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'environment', width: { ideal: 1280 }, height: { ideal: 720 } }
      });
      if (videoEl) videoEl.srcObject = state.cameraStream;
    } else {
      showToast('Camera Unavailable', 'Webcam is not supported in this environment', 'warning');
    }
  } catch (err) {
    showToast('Camera Error', err.message || 'Permission denied', 'error');
  }
}

function stopCameraStream() {
  if (state.cameraStream) {
    state.cameraStream.getTracks().forEach(t => t.stop());
    state.cameraStream = null;
  }
}

async function processVehicleImage(dataUrl) {
  state.entryWizard.evidenceDataUrl = dataUrl;
  state.entryWizard.isManualEntry = false;
  const previewImg = document.getElementById('previewImage');
  if (previewImg) previewImg.src = dataUrl;

  showToast('Analyzing Plate', 'Running OCR on vehicle image...', 'info');

  let recognizedPlate = null;
  let confidenceScore = '95%';

  // 1. Server-side OCR analysis
  try {
    const res = await fetch('/api/ocr/recognize', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ image: dataUrl })
    });
    const data = await res.json();
    if (data.success) {
      const candidate = data.plate || data.recognizedPlate || data.formatted || (data.ocr && data.ocr.normalized);
      if (candidate && candidate.length >= 6) {
        recognizedPlate = candidate.replace(/\s+/g, '').toUpperCase();
        if (data.confidence) {
          confidenceScore = `${Math.round(data.confidence * 100)}%`;
        }
      }
    }
  } catch (err) {
    console.warn('Server OCR request error:', err);
  }

  // 2. Client-side Tesseract.js in-browser fallback
  if (!recognizedPlate && window.Tesseract && typeof window.Tesseract.recognize === 'function') {
    try {
      const tessPromise = window.Tesseract.recognize(dataUrl, 'eng');
      const timeoutPromise = new Promise((_, reject) => setTimeout(() => reject(new Error('Tesseract timeout')), 3000));
      const { data: { text, confidence } } = await Promise.race([tessPromise, timeoutPromise]);
      if (text && text.trim()) {
        const cleaned = text.toUpperCase().replace(/[^A-Z0-9\s]/g, ' ');
        const match = cleaned.match(/\b([A-Z]{2})\s*([0-9OQILZSB]{1,2})\s*([A-Z]{1,3})\s*([0-9OQILZSB]{4})\b/) ||
                      cleaned.match(/\b([0-9]{2})\s*BH\s*([0-9]{4})\s*([A-Z]{1,2})\b/) ||
                      cleaned.match(/\b([A-Z]{2}[0-9]{1,2}[A-Z]{1,2}[0-9]{4})\b/);
        if (match) {
          recognizedPlate = match[0].replace(/\s+/g, '');
          confidenceScore = `${Math.min(99, Math.max(75, Math.round(confidence || 90)))}%`;
        }
      }
    } catch (tessErr) {
      console.warn('Client Tesseract fallback error / timeout:', tessErr.message || tessErr);
    }
  }

  // 3. Apply recognized plate
  if (recognizedPlate) {
    state.entryWizard.plate = recognizedPlate;
    state.entryWizard.isManualEntry = false;
    state.entryWizard.ocrConfidence = confidenceScore;
    updateHSRPDisplay(recognizedPlate, 'ocr');
    lookupRtoVehicle(recognizedPlate);
    const inputEdit = document.getElementById('inputEditOcrPlate');
    if (inputEdit) inputEdit.value = recognizedPlate;
    const confirmPlate = document.getElementById('confirmPlate');
    if (confirmPlate) confirmPlate.textContent = recognizedPlate;
    const ocrEditForm = document.getElementById('ocrEditForm');
    if (ocrEditForm) ocrEditForm.classList.add('hidden');
    const btnEditPlate = document.getElementById('btnEditOcrPlate');
    if (btnEditPlate) btnEditPlate.classList.remove('hidden');
    showToast('Plate Recognized', `${recognizedPlate} (${confidenceScore})`, 'success');
  } else {
    // OCR failed to detect plate -> Open directly to enter details
    state.entryWizard.plate = '';
    state.entryWizard.isManualEntry = false;
    state.entryWizard.ocrConfidence = null;
    updateHSRPDisplay('', 'failed');

    const ocrEditForm = document.getElementById('ocrEditForm');
    const inputEditPlate = document.getElementById('inputEditOcrPlate');
    const btnEditPlate = document.getElementById('btnEditOcrPlate');
    const btnCancelPlate = document.getElementById('btnCancelOcrEdit');
    const ocrPromptMsg = document.getElementById('ocrPromptMsg');

    if (ocrEditForm) {
      ocrEditForm.classList.remove('hidden');
    }
    if (btnEditPlate) {
      btnEditPlate.classList.add('hidden');
    }
    if (btnCancelPlate) {
      btnCancelPlate.classList.add('hidden');
    }
    if (ocrPromptMsg) {
      ocrPromptMsg.innerHTML = '<i data-lucide="alert-circle" class="w-3.5 h-3.5 flex-shrink-0"></i><span>Plate OCR not detected. Please enter vehicle registration number:</span>';
      ocrPromptMsg.className = 'text-[11px] text-amber-400 font-medium flex items-center space-x-1.5';
    }
    if (inputEditPlate) {
      inputEditPlate.value = '';
      inputEditPlate.placeholder = 'e.g. MH 12 AB 1234';
      inputEditPlate.focus();
    }
    initIcons();
    showToast('Plate Not Detected', 'OCR could not detect plate. Direct manual entry opened.', 'warning');
  }
}

function updateHSRPDisplay(plate, badgeType) {
  const display = (plate || '').replace(/\s+/g, '');
  const el = document.getElementById('plateNumberDisplay');
  const confBadge = document.getElementById('ocrConfidenceBadge');
  const ocrEditForm = document.getElementById('ocrEditForm');
  const btnEditPlate = document.getElementById('btnEditOcrPlate');
  const inputEditPlate = document.getElementById('inputEditOcrPlate');
  const btnCancelPlate = document.getElementById('btnCancelOcrEdit');

  if (display) {
    const formatted = display.length > 4 
      ? `${display.substring(0, 2)} ${display.substring(2, 4)} ${display.substring(4, display.length - 4)} ${display.substring(display.length - 4)}` 
      : display;
    if (el) {
      el.textContent = formatted.trim();
      el.classList.remove('opacity-50');
    }
  } else {
    if (el) {
      el.textContent = 'ENTER PLATE';
      el.classList.add('opacity-50');
    }
  }

  if (confBadge) {
    if (badgeType === 'failed' || (!display && !state.entryWizard.plate)) {
      confBadge.textContent = 'Not Detected • Enter Manually';
      confBadge.className = 'text-amber-400 font-bold text-[11px] bg-amber-500/10 px-2 py-0.5 rounded-full border border-amber-500/20';
    } else if (badgeType === 'manual' || state.entryWizard.isManualEntry) {
      confBadge.textContent = 'Manually Entered';
      confBadge.className = 'text-blue-400 font-bold text-[11px] bg-blue-500/10 px-2 py-0.5 rounded-full border border-blue-500/20';
    } else {
      confBadge.textContent = `${state.entryWizard.ocrConfidence || '95%'} confidence`;
      confBadge.className = 'text-emerald-400 font-bold text-[11px] bg-emerald-500/10 px-2 py-0.5 rounded-full border border-emerald-500/20';
    }
  }

  // Synchronize edit form & button visibility
  if (display && (badgeType === 'ocr' || badgeType === 'manual')) {
    if (btnEditPlate) btnEditPlate.classList.remove('hidden');
    if (btnCancelPlate) btnCancelPlate.classList.remove('hidden');
  } else {
    if (ocrEditForm) ocrEditForm.classList.remove('hidden');
    if (btnEditPlate) btnEditPlate.classList.add('hidden');
    if (btnCancelPlate) btnCancelPlate.classList.add('hidden');
    if (inputEditPlate && document.activeElement !== inputEditPlate) {
      inputEditPlate.focus();
    }
  }
}

async function lookupRtoVehicle(plate) {
  if (!plate) return;
  try {
    const res = await fetch(`/api/vehicles/lookup/${plate}`);
    const data = await res.json();
    if (data.success && data.vehicle) {
      const v = data.vehicle.data || data.vehicle;
      if (document.getElementById('entryMakeModel')) document.getElementById('entryMakeModel').value = v.make_model || v.makeModel || 'Standard Vehicle';
      if (document.getElementById('entryFuelType')) document.getElementById('entryFuelType').value = v.fuel_type || v.fuelType || 'Petrol';
      if (document.getElementById('entryRegState')) document.getElementById('entryRegState').value = v.registration_state || v.registrationState || 'Maharashtra';
      if (document.getElementById('entryVehicleCategory')) document.getElementById('entryVehicleCategory').value = v.category || '4W';
      state.entryWizard.category = v.category || '4W';
    }
  } catch (_) {}
}

function renderEntrySlotPicker() {
  const container = document.getElementById('entrySlotPickerGrid');
  if (!container) return;

  const targetCategory = state.entryWizard.category || '4W';
  const matchingSlots = state.slots.filter(s => s.category === targetCategory);

  // Auto-pick first available vacant bay if currently selected is occupied or unset
  const vacantSlots = matchingSlots.filter(s => s.is_occupied === 0);
  const isCurrentVacant = vacantSlots.some(s => s.slot_id === state.entryWizard.selectedSlot);
  if (!isCurrentVacant) {
    state.entryWizard.selectedSlot = vacantSlots.length > 0 ? vacantSlots[0].slot_id : null;
  }

  container.innerHTML = matchingSlots.map(s => {
    const isOccupied = s.is_occupied === 1;
    const isSelected = !isOccupied && s.slot_id === state.entryWizard.selectedSlot;
    const selectClass = isSelected ? 'bay-selected' : '';
    const statusClass = isOccupied ? 'bay-occupied opacity-40 cursor-not-allowed' : 'bay-vacant cursor-pointer';

    return `
      <div class="bay-card ${statusClass} ${selectClass} p-2 text-center" 
           ${!isOccupied ? `onclick="selectEntrySlot('${s.slot_id}')"` : ''}>
        <span class="font-mono font-bold text-[11px] block">${s.slot_id}</span>
        <span class="text-[9px] uppercase font-semibold mt-0.5 block">${isOccupied ? 'Occupied' : 'Vacant'}</span>
      </div>
    `;
  }).join('');

  const selText = document.getElementById('entrySelectedSlotText');
  if (selText) {
    selText.textContent = state.entryWizard.selectedSlot 
      ? `${state.entryWizard.selectedSlot} (Zone ${targetCategory === '2W' ? 'A' : 'B'})`
      : `No vacant bays in Zone ${targetCategory === '2W' ? 'A' : 'B'}`;
  }
}

function selectEntrySlot(slotId) {
  state.entryWizard.selectedSlot = slotId;
  renderEntrySlotPicker();
  showToast('Bay Selected', `Allocated slot ${slotId}`, 'info');
}

async function submitEntryRegistration() {
  const submitBtn = document.getElementById('btnSubmitEntry');
  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.innerHTML = '<i data-lucide="loader-2" class="w-4 h-4 animate-spin"></i><span>Committing...</span>';
    initIcons();
  }

  const payload = {
    plate: state.entryWizard.plate,
    category: state.entryWizard.category,
    parking_slot: state.entryWizard.selectedSlot,
    slot_id: state.entryWizard.selectedSlot,
    driverPhone: document.getElementById('entryDriverPhone')?.value.trim() || state.entryWizard.driverPhone,
    driverEmail: document.getElementById('entryDriverEmail')?.value.trim() || state.entryWizard.driverEmail,
    evidenceImage: state.entryWizard.evidenceDataUrl || DEFAULT_CAR_SVG,
    allow_unverified: true
  };

  try {
    const res = await fetch('/api/sessions/entry', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await res.json();

    if (data.success && data.session) {
      showToast('Registration Confirmed', `Vehicle ${payload.plate} assigned to bay ${payload.slot_id}`, 'success');
      notifyVehicleEntry(payload.plate, payload.slot_id);
      
      // Show printable receipt modal
      document.getElementById('rcptSessionId').textContent = data.session.session_id;
      document.getElementById('rcptPlate').textContent = data.session.vehicle_plate;
      document.getElementById('rcptSlot').textContent = data.session.slot_id;
      document.getElementById('rcptEntryTime').textContent = new Date(data.session.entry_time).toLocaleTimeString('en-IN');
      document.getElementById('entryReceiptModal')?.classList.add('open');

      // Refresh slots and sessions
      loadSlots();
      loadActiveSessions();
      setEntryStep(1);
    } else {
      showToast('Registration Error', data.error || 'Failed to complete registration', 'error');
    }
  } catch (err) {
    showToast('Network Error', err.message, 'error');
  } finally {
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.innerHTML = '<i data-lucide="check-circle" class="w-4 h-4"></i><span>Confirm Entry & Print Slip</span>';
      initIcons();
    }
  }
}

function closeEntryReceiptModal() {
  document.getElementById('entryReceiptModal')?.classList.remove('open');
}

// --- Notification System ---

// In-memory store for client-side notifications
const notifStore = {
  items: [],      // { id, type, title, body, time, read }
  nextId: 1
};

const NOTIF_ICONS = {
  entry:   { icon: 'car',           badge: 'bg-emerald-500', label: 'Entry' },
  payment: { icon: 'credit-card',   badge: 'bg-blue-500',    label: 'Payment' },
  overdue: { icon: 'clock',         badge: 'bg-amber-500',   label: 'Overdue' },
  alert:   { icon: 'shield-alert',  badge: 'bg-rose-500',    label: 'Alert' },
  exit:    { icon: 'log-out',       badge: 'bg-purple-500',  label: 'Exit' },
};

function pushNotification(type, title, body) {
  const item = {
    id: notifStore.nextId++,
    type,
    title,
    body,
    time: new Date(),
    read: false
  };
  notifStore.items.unshift(item);
  // Cap at 50 notifications
  if (notifStore.items.length > 50) notifStore.items.length = 50;
  renderNotificationPanel();
}

function renderNotificationPanel() {
  const list = document.getElementById('notifList');
  const badge = document.getElementById('notifUnreadBadge');
  const dot   = document.getElementById('notifBadgeDot');
  if (!list) return;

  const unread = notifStore.items.filter(n => !n.read).length;

  if (badge) {
    badge.textContent = unread;
    badge.classList.toggle('hidden', unread === 0);
  }
  if (dot) {
    dot.classList.toggle('hidden', unread === 0);
  }

  if (notifStore.items.length === 0) {
    list.innerHTML = '<div class="px-4 py-6 text-center text-xs text-[var(--text-muted)]">No notifications yet</div>';
    return;
  }

  list.innerHTML = notifStore.items.map(n => {
    const cfg = NOTIF_ICONS[n.type] || NOTIF_ICONS.alert;
    const timeAgo = formatTimeAgo(n.time);
    return `
      <div class="px-4 py-3 flex items-start gap-3 ${n.read ? 'opacity-60' : ''} hover:bg-[var(--bg-surface-elevated)] transition cursor-default">
        <div class="mt-0.5 w-7 h-7 rounded-full ${cfg.badge}/20 flex items-center justify-center flex-shrink-0">
          <i data-lucide="${cfg.icon}" class="w-3.5 h-3.5 ${cfg.badge.replace('bg-', 'text-')}"></i>
        </div>
        <div class="flex-1 min-w-0">
          <div class="flex items-center justify-between gap-2">
            <span class="text-xs font-semibold text-[var(--text-primary)] truncate">${escapeHtml(n.title)}</span>
            <span class="text-[10px] font-semibold px-1.5 py-0.5 rounded-full ${cfg.badge} text-white flex-shrink-0">${cfg.label}</span>
          </div>
          <p class="text-[11px] text-[var(--text-secondary)] mt-0.5 leading-snug">${escapeHtml(n.body)}</p>
          <span class="text-[10px] text-[var(--text-muted)]">${timeAgo}</span>
        </div>
      </div>
    `;
  }).join('');

  initIcons();
}

function formatTimeAgo(date) {
  const secs = Math.floor((Date.now() - date) / 1000);
  if (secs < 10) return 'Just now';
  if (secs < 60) return `${secs}s ago`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  return `${hrs}h ago`;
}

function escapeHtml(s) {
  return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

function markAllNotifsRead() {
  notifStore.items.forEach(n => n.read = true);
  renderNotificationPanel();
}

function clearAllNotifs() {
  notifStore.items = [];
  renderNotificationPanel();
}

function initNotifications() {
  const btn   = document.getElementById('btnNotificationsToggle');
  const panel = document.getElementById('notificationPanel');
  if (!btn || !panel) return;

  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    const isOpen = !panel.classList.contains('hidden');
    panel.classList.toggle('hidden', isOpen);
    if (!isOpen) {
      // Mark all read when opening
      markAllNotifsRead();
    }
  });

  // Close when clicking outside
  document.addEventListener('click', (e) => {
    if (!panel.classList.contains('hidden') && !panel.contains(e.target) && e.target !== btn && !btn.contains(e.target)) {
      panel.classList.add('hidden');
    }
  });
}

// Hook into existing flows to generate real notifications
function notifyVehicleEntry(plate, slotId) {
  pushNotification('entry', 'New vehicle entry', `${plate} registered. Bay ${slotId} assigned.`);
}

function notifyPaymentReceived(plate, amount, sessionId) {
  pushNotification('payment', 'Payment received', `₹${amount} received for ${plate} (${sessionId}).`);
}

function notifyVehicleExit(plate, slotId) {
  pushNotification('exit', 'Vehicle exited', `${plate} exited. Bay ${slotId} is now vacant.`);
}

// --- Exit & Billing Workflow ---
function initExitWorkflow() {
  const sessionSelect = document.getElementById('exitSessionSelect');
  if (sessionSelect) {
    sessionSelect.addEventListener('change', (e) => {
      handleExitSessionSelect(e.target.value);
    });
  }

  // Payment method buttons
  document.getElementById('payMethodUpi')?.addEventListener('click', () => setPaymentMethod('UPI'));
  document.getElementById('payMethodCard')?.addEventListener('click', () => setPaymentMethod('CARD'));
  document.getElementById('payMethodCash')?.addEventListener('click', () => setPaymentMethod('CASH'));

  // Confirm payment & exit
  document.getElementById('btnConfirmExitPayment')?.addEventListener('click', submitExitPayment);
}

function setPaymentMethod(method) {
  state.exitWizard.paymentMethod = method;
  const upiBtn = document.getElementById('payMethodUpi');
  const cardBtn = document.getElementById('payMethodCard');
  const cashBtn = document.getElementById('payMethodCash');
  const qrBox = document.getElementById('upiQrBox');

  upiBtn.className = method === 'UPI' ? 'btn-primary text-xs py-2' : 'btn-secondary text-xs py-2';
  cardBtn.className = method === 'CARD' ? 'btn-primary text-xs py-2' : 'btn-secondary text-xs py-2';
  cashBtn.className = method === 'CASH' ? 'btn-primary text-xs py-2' : 'btn-secondary text-xs py-2';

  if (qrBox) {
    qrBox.classList.toggle('hidden', method !== 'UPI');
  }
}

function populateExitSessionSelect() {
  const select = document.getElementById('exitSessionSelect');
  if (!select) return;

  const currentVal = state.exitWizard.selectedSessionId || select.value;
  select.innerHTML = '<option value="">-- Choose Active Session --</option>' +
    state.activeSessions.map(s => `
      <option value="${s.session_id}" ${s.session_id === currentVal ? 'selected' : ''}>
        ${s.vehicle_plate} — ${s.slot_id} (${s.make_model || 'Vehicle'})${s.status === 'PENDING_PAYMENT' ? ' [Pending Payment]' : ''}
      </option>
    `).join('');

  if (currentVal && state.activeSessions.some(s => s.session_id === currentVal)) {
    select.value = currentVal;
  }
}

function quickExitSession(sessionId) {
  navigateTo('exit');
  handleExitSessionSelect(sessionId);
}

async function handleExitSessionSelect(sessionId) {
  if (!sessionId) {
    document.getElementById('exitSessionDetails')?.classList.add('hidden');
    state.exitWizard.selectedSessionId = null;
    return;
  }
  state.exitWizard.selectedSessionId = sessionId;
  let session = state.activeSessions.find(s => s.session_id === sessionId);
  if (!session) {
    await loadActiveSessions();
    session = state.activeSessions.find(s => s.session_id === sessionId);
  }
  if (!session) return;

  const select = document.getElementById('exitSessionSelect');
  if (select) select.value = sessionId;

  document.getElementById('exitSessionIdBadge').textContent = session.session_id;
  document.getElementById('exitPlateDisplay').textContent = session.vehicle_plate;
  document.getElementById('exitEntryTimeText').textContent = new Date(session.entry_time).toLocaleTimeString('en-IN');
  document.getElementById('exitSlotText').textContent = session.slot_id;

  try {
    const res = await fetch(`/api/sessions/${sessionId}/bill`);
    const data = await res.json();
    if (data.success && data.invoice) {
      const inv = data.invoice;
      document.getElementById('exitDurationText').textContent = inv.durationFormatted;
      document.getElementById('exitTierText').textContent = inv.tierLabel;
      document.getElementById('exitBaseFeeText').textContent = `₹${inv.basicCharge.toFixed(2)}`;
      document.getElementById('exitAgencyShareText').textContent = `₹${inv.agencyShare.toFixed(2)}`;
      document.getElementById('exitFineAmountText').textContent = `₹${inv.fineAmount.toFixed(2)}`;
      document.getElementById('exitTotalPayableText').textContent = `₹${inv.totalAmount.toFixed(2)}`;

      const confirmBtn = document.getElementById('btnConfirmExitPayment');
      if (confirmBtn) {
        if (data.is_zero_charge || inv.totalAmount === 0) {
          confirmBtn.className = 'btn-success w-full py-3 text-sm font-bold shadow-lg';
          confirmBtn.innerHTML = '<i data-lucide="check-circle" class="w-4 h-4"></i><span>Complimentary Exit (< 15m) — Release Bay</span>';
        } else if (data.already_paid && data.exit_authorized) {
          confirmBtn.className = 'btn-success w-full py-3 text-sm font-bold shadow-lg';
          confirmBtn.innerHTML = `<i data-lucide="check-circle" class="w-4 h-4"></i><span>Payment Verified (${data.remaining_minutes || 15}m left) — Release Bay</span>`;
        } else {
          confirmBtn.className = 'btn-primary w-full py-3 text-sm font-bold shadow-lg';
          confirmBtn.innerHTML = `<i data-lucide="credit-card" class="w-4 h-4"></i><span>Pay ₹${inv.totalAmount.toFixed(2)} & Authorize Exit</span>`;
        }
        initIcons();
      }

      // Generate UPI QR SVG
      generateUpiQrCode(session.vehicle_plate, inv.totalAmount);
    }
  } catch (err) {
    console.warn('Failed to load bill:', err);
  }
}

function generateUpiQrCode(plate, amount) {
  const container = document.getElementById('upiQrCodeContainer');
  if (!container) return;

  // Display the real PhonePe QR code image
  container.innerHTML = `<img src="/images/phonepe-qr.png" alt="PhonePe QR Code" class="w-full h-full object-contain rounded">`;
}

async function submitExitPayment() {
  const sessionId = state.exitWizard.selectedSessionId;
  if (!sessionId) {
    showToast('Select Session', 'Please select an active vehicle to exit', 'warning');
    return;
  }

  const confirmBtn = document.getElementById('btnConfirmExitPayment');
  const payMethod = state.exitWizard.paymentMethod || 'UPI';

  // First, check bill to see if payment is needed
  let billData = null;
  try {
    const billRes = await fetch(`/api/sessions/${sessionId}/bill`);
    billData = await billRes.json();
  } catch (_) {}

  const isAlreadyPaid = billData?.already_paid && billData?.exit_authorized;
  const isZero = billData?.is_zero_charge || billData?.invoice?.totalAmount === 0;

  // If unpaid and user selected Razorpay / UPI, launch Razorpay Test Mode checkout
  if (!isAlreadyPaid && !isZero && payMethod !== 'CASH') {
    if (confirmBtn) {
      confirmBtn.disabled = true;
      confirmBtn.innerHTML = '<i data-lucide="loader-2" class="w-4 h-4 animate-spin"></i><span>Initiating Razorpay...</span>';
      initIcons();
    }

    try {
      const orderRes = await fetch('/api/payments/razorpay/order', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ session_id: sessionId })
      });
      const orderData = await orderRes.json();

      if (!orderRes.ok || !orderData.success || !orderData.orderId) {
        const errorMsg = orderData.error || `Payment order creation failed (HTTP ${orderRes.status})`;
        const errorCode = orderData.errorCode || `HTTP_${orderRes.status}`;
        const corrId = orderData.correlationId || `req_${Date.now()}`;

        showPaymentDiagnosticModal({
          title: 'Payment Gateway Initialization Error',
          endpoint: 'POST /api/payments/razorpay/order',
          status: `${orderRes.status} (${errorCode})`,
          correlationId: corrId,
          message: errorMsg,
          action: 'The server rejected order creation on Razorpay gateway. Check test credentials or settle via Cash.'
        });
        showToast('Order Initialization Failed', errorMsg, 'error');

        if (confirmBtn) {
          confirmBtn.disabled = false;
          confirmBtn.className = 'btn-primary w-full py-3 text-sm font-bold shadow-lg';
          confirmBtn.innerHTML = `<i data-lucide="refresh-cw" class="w-4 h-4"></i><span>Retry Payment (₹${billData.invoice.totalAmount.toFixed(2)})</span>`;
          initIcons();
        }
        return;
      }

      if (!window.Razorpay) {
        showPaymentDiagnosticModal({
          title: 'Razorpay Checkout SDK Unavailable',
          endpoint: 'https://checkout.razorpay.com/v1/checkout.js',
          status: 'SDK_UNAVAILABLE',
          correlationId: orderData.orderId,
          message: 'Razorpay Checkout JavaScript library failed to load or is blocked by browser network/ad-blocker policy.',
          action: 'Disable browser content blockers, refresh, or use Attendant Cash settlement.'
        });
        showToast('Gateway Notice', 'Razorpay Checkout SDK is unavailable. Please retry or settle via Cash.', 'warning');
        if (confirmBtn) {
          confirmBtn.disabled = false;
          confirmBtn.className = 'btn-primary w-full py-3 text-sm font-bold shadow-lg';
          confirmBtn.innerHTML = `<i data-lucide="refresh-cw" class="w-4 h-4"></i><span>Retry Payment (₹${billData.invoice.totalAmount.toFixed(2)})</span>`;
          initIcons();
        }
        return;
      }

      const options = {
        key: orderData.keyId,
        amount: orderData.amountInPaise,
        currency: orderData.currency || 'INR',
        name: 'eParkNiyantran',
        description: `Parking Fee for ${billData.invoice.vehiclePlate}`,
        order_id: orderData.orderId,
        handler: async function (response) {
          showToast('Verifying', 'Verifying Razorpay payment...', 'info');
          if (confirmBtn) {
            confirmBtn.disabled = true;
            confirmBtn.innerHTML = '<i data-lucide="loader-2" class="w-4 h-4 animate-spin"></i><span>Verifying Payment...</span>';
            initIcons();
          }
          try {
            const verifyRes = await fetch('/api/payments/razorpay/verify', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                session_id: sessionId,
                razorpay_order_id: response.razorpay_order_id,
                razorpay_payment_id: response.razorpay_payment_id,
                razorpay_signature: response.razorpay_signature
              })
            });
            const verifyData = await verifyRes.json();
            if (verifyData.success) {
              showToast('Payment Verified', 'Payment confirmed! 15-minute exit authorization pass issued.', 'success');
              const verifiedPlate = billData?.invoice?.vehiclePlate || '';
              const verifiedAmount = billData?.invoice?.totalAmount?.toFixed(2) || '0';
              if (verifiedPlate) notifyPaymentReceived(verifiedPlate, verifiedAmount, sessionId);
              window.dispatchEvent(new CustomEvent('epark:payment-verified', {
                detail: {
                  sessionId,
                  paymentId: response.razorpay_payment_id,
                  orderId: response.razorpay_order_id,
                  signature: response.razorpay_signature,
                  exitPass: verifyData.exit_pass
                }
              }));
              await handleExitSessionSelect(sessionId);
            } else {
              showPaymentDiagnosticModal({
                title: 'Payment Verification Rejected',
                endpoint: 'POST /api/payments/razorpay/verify',
                status: `${verifyRes.status} (VERIFICATION_FAILED)`,
                correlationId: `pay_${response.razorpay_payment_id}`,
                message: verifyData.error || 'Server rejected payment verification or signature comparison failed.',
                action: 'Payment was declined by verification engine. You may retry payment.'
              });
              showToast('Payment Error', verifyData.error || 'Verification failed', 'error');
              if (confirmBtn) {
                confirmBtn.disabled = false;
                confirmBtn.className = 'btn-primary w-full py-3 text-sm font-bold shadow-lg';
                confirmBtn.innerHTML = `<i data-lucide="refresh-cw" class="w-4 h-4"></i><span>Retry Payment (₹${billData.invoice.totalAmount.toFixed(2)})</span>`;
                initIcons();
              }
            }
          } catch (vErr) {
            showPaymentDiagnosticModal({
              title: 'Verification Network Error',
              endpoint: 'POST /api/payments/razorpay/verify',
              status: 'NETWORK_ERROR',
              correlationId: `pay_${response.razorpay_payment_id}`,
              message: vErr.message,
              action: 'Network communication failure during verification. Please retry.'
            });
            showToast('Verification Network Error', vErr.message, 'error');
            if (confirmBtn) {
              confirmBtn.disabled = false;
              confirmBtn.className = 'btn-primary w-full py-3 text-sm font-bold shadow-lg';
              confirmBtn.innerHTML = `<i data-lucide="refresh-cw" class="w-4 h-4"></i><span>Retry Payment (₹${billData.invoice.totalAmount.toFixed(2)})</span>`;
              initIcons();
            }
          }
        },
        prefill: {
          name: 'Citizen Driver',
          contact: '+919800000000'
        },
        theme: { color: '#2563eb' },
        modal: {
          ondismiss: function () {
            if (confirmBtn && !confirmBtn.innerHTML.includes('Payment Verified')) {
              confirmBtn.disabled = false;
              confirmBtn.className = 'btn-primary w-full py-3 text-sm font-bold shadow-lg';
              confirmBtn.innerHTML = `<i data-lucide="credit-card" class="w-4 h-4"></i><span>Pay ₹${billData.invoice.totalAmount.toFixed(2)} & Authorize Exit</span>`;
              initIcons();
            }
          }
        }
      };
      const rzp = new window.Razorpay(options);
      rzp.on('payment.failed', function (response) {
        const err = response.error || {};
        const failDesc = err.description || err.reason || 'Payment declined by bank / gateway';
        const errCode = err.code || 'PAYMENT_FAILED';
        const step = err.step ? ` during ${err.step}` : '';
        const source = err.source ? ` (${err.source})` : '';
        const paymentId = err.metadata?.payment_id ? ` [Payment ID: ${err.metadata.payment_id}]` : '';

        showPaymentDiagnosticModal({
          title: 'Razorpay Checkout Declined',
          endpoint: 'Razorpay Checkout SDK (payment.failed)',
          status: errCode,
          correlationId: err.metadata?.order_id || orderData.orderId,
          message: `${failDesc}${step}${source}${paymentId}`,
          action: 'Please retry using official Razorpay sandbox test credentials (OTP 123456) or settle via Cash.'
        });
        showToast('Payment Declined', `${failDesc} [${errCode}]`, 'error');

        if (confirmBtn) {
          confirmBtn.disabled = false;
          confirmBtn.className = 'btn-primary w-full py-3 text-sm font-bold shadow-lg';
          confirmBtn.innerHTML = `<i data-lucide="refresh-cw" class="w-4 h-4"></i><span>Retry Payment (₹${billData.invoice.totalAmount.toFixed(2)})</span>`;
          initIcons();
        }
      });
      rzp.open();
      return;
    } catch (err) {
      showPaymentDiagnosticModal({
        title: 'Payment Gateway Error',
        endpoint: '/api/payments/razorpay/order',
        status: 'CLIENT_EXCEPTION',
        correlationId: `err_${Date.now()}`,
        message: err.message,
        action: 'An unexpected exception occurred when communicating with the payment gateway.'
      });
      showToast('Payment Error', err.message, 'error');
      return;
    } finally {
      if (confirmBtn) {
        confirmBtn.disabled = false;
        confirmBtn.innerHTML = '<i data-lucide="check" class="w-4 h-4"></i><span>Confirm Barrier Exit & Release Bay</span>';
        initIcons();
      }
    }
  }

  // If already paid, or zero charge, or cash settlement: trigger actual barrier exit and slot release
  if (confirmBtn) {
    confirmBtn.disabled = true;
    confirmBtn.innerHTML = '<i data-lucide="loader-2" class="w-4 h-4 animate-spin"></i><span>Opening Barrier & Releasing Bay...</span>';
    initIcons();
  }

  try {
    const res = await fetch(`/api/sessions/${sessionId}/exit`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(state.token ? { 'Authorization': `Bearer ${state.token}` } : {})
      },
      body: JSON.stringify({
        settle_payment: payMethod === 'CASH',
        payment_method: payMethod,
        operator_id: state.currentOperator
      })
    });
    const data = await res.json();

    if (data.success) {
      showToast('Exit Completed', `Barrier OPEN. Bay ${data.slot_freed || ''} released.`, 'success');
      const exitedPlate = state.activeSessions.find(s => s.session_id === sessionId)?.vehicle_plate || '';
      const exitedSlot  = data.slot_freed || '';
      if (exitedPlate) notifyVehicleExit(exitedPlate, exitedSlot);
      state.exitWizard.selectedSessionId = null;
      await Promise.all([loadSlots(), loadActiveSessions(), loadReports(), loadSessionHistory()]);
      navigateTo('dashboard');
    } else {
      showToast('Exit Blocked', data.error || 'Failed to complete vehicle exit', 'warning');
      await handleExitSessionSelect(sessionId);
    }
  } catch (err) {
    showToast('Network Error', err.message, 'error');
  } finally {
    if (confirmBtn) {
      confirmBtn.disabled = false;
      confirmBtn.innerHTML = '<i data-lucide="check" class="w-4 h-4"></i><span>Confirm Barrier Exit & Release Bay</span>';
      initIcons();
    }
  }
}

// --- Exceptions & Bans Management ---
function initExceptionsActions() {
  document.getElementById('btnApplyOverdueFine')?.addEventListener('click', async () => {
    try {
      const res = await fetch('/api/exceptions/apply-daily-fine', { method: 'POST' });
      const data = await res.json();
      showToast('Fines Applied', `Applied ₹100 overdue fine to ${data.finesApplied || 0} vehicle(s)`, 'success');
      loadExceptions();
    } catch (e) {
      showToast('Action Failed', e.message, 'error');
    }
  });

  document.getElementById('btnRunMidnightClearance')?.addEventListener('click', async () => {
    if (!confirm('Execute 11:59 PM End-of-Day Clearance Sweep?\nThis sweeps remaining vehicles and enforces daily bans.')) return;
    try {
      const res = await fetch('/api/exceptions/end-of-day-clearance', { method: 'POST' });
      const data = await res.json();
      showToast('Clearance Complete', `Processed ${data.clearedCount || 0} vehicles`, 'info');
      loadExceptions();
      loadActiveSessions();
    } catch (e) {
      showToast('Action Failed', e.message, 'error');
    }
  });
}

function renderExceptionsTable() {
  const tbody = document.getElementById('exceptionsTbody');
  if (!tbody) return;

  if (state.exceptions.length === 0) {
    tbody.innerHTML = `<tr><td colspan="6" class="py-6 text-center text-slate-500">No active violations detected. System normal.</td></tr>`;
    return;
  }

  tbody.innerHTML = state.exceptions.map(s => `
    <tr class="hover:bg-[var(--bg-surface-hover)] transition">
      <td class="py-2.5 px-3 font-bold font-mono text-rose-400">${s.vehicle_plate}</td>
      <td class="py-2.5 px-3 font-mono font-semibold text-blue-400">${s.slot_id}</td>
      <td class="py-2.5 px-3 font-mono text-amber-400">${formatDuration(s.duration_seconds || 0)}</td>
      <td class="py-2.5 px-3 font-mono font-bold text-rose-400">₹${Number(s.pending_fine_amount || 100).toFixed(2)}</td>
      <td class="py-2.5 px-3 text-[var(--text-secondary)]">Overdue >180m</td>
      <td class="py-2.5 px-3 text-right">
        <button onclick="quickExitSession('${s.session_id}')" class="btn-primary text-[11px] py-1 px-2.5">
          Settle Fee
        </button>
      </td>
    </tr>
  `).join('');
}

// --- Settings & Gateway Preferences ---
function initSettingsActions() {
  document.getElementById('btnSaveGatewaySettings')?.addEventListener('click', async () => {
    const vahan = document.getElementById('settingsVahanEndpoint')?.value;
    const rzp = document.getElementById('settingsRazorpayKey')?.value;
    const sms = document.getElementById('settingsSmsMode')?.value;

    try {
      const res = await fetch('/api/gateways/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ vahanEndpoint: vahan, razorpayKeyId: rzp, smsMode: sms })
      });
      const data = await res.json();
      if (data.success) {
        showToast('Settings Saved', 'External gateway configurations updated', 'success');
      }
    } catch (e) {
      showToast('Save Error', e.message, 'error');
    }
  });

  document.getElementById('btnExportCsv')?.addEventListener('click', () => {
    window.location.href = '/api/export';
  });
}

// --- Profile & Authentication Handlers ---
function initProfileDropdown() {
  const trigger = document.getElementById('btnProfileMenuToggle');
  const dropdown = document.getElementById('profileDropdown');

  if (trigger && dropdown) {
    trigger.addEventListener('click', (e) => {
      e.stopPropagation();
      dropdown.classList.toggle('hidden');
    });

    document.addEventListener('click', () => {
      dropdown.classList.add('hidden');
    });
  }
}

function closeProfileDropdown() {
  document.getElementById('profileDropdown')?.classList.add('hidden');
}

function openProfileModal() {
  document.getElementById('profileModal')?.classList.add('open');
}

function closeProfileModal() {
  document.getElementById('profileModal')?.classList.remove('open');
}

function formatUserDisplayName(username, storedName) {
  if (storedName && storedName.trim()) return storedName.trim();
  if (!username) return 'Attendant';
  
  if (username.includes('@')) {
    const localPart = username.split('@')[0];
    return localPart.split(/[._-]/).map(w => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()).join(' ');
  }
  
  let clean = username.replace(/^OP-?/i, '').replace(/[-_]/g, ' ').trim();
  clean = clean.replace(/0*([1-9][0-9]*)$/, '$1');
  return clean.split(' ').map(w => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()).join(' ');
}

function getUserInitials(name) {
  if (!name) return 'AT';
  const parts = name.trim().split(/\s+/);
  if (parts.length >= 2) {
    return (parts[0][0] + parts[1][0]).toUpperCase();
  }
  return name.slice(0, 2).toUpperCase();
}

function updateUserDisplay() {
  const operatorId = state.currentOperator || localStorage.getItem('epark_operator_id') || 'OP-ATTENDANT-01';
  const storedName = localStorage.getItem('epark_operator_name');
  const storedEmail = localStorage.getItem('epark_operator_email');
  const roleName = localStorage.getItem('epark_operator_role') || (operatorId.toLowerCase().includes('admin') ? 'Administrator' : 'Terminal Attendant');

  const displayName = formatUserDisplayName(operatorId, storedName);
  const displayEmail = storedEmail || (operatorId.includes('@') ? operatorId : `${operatorId.toLowerCase()}@eparkniyantran.in`);
  const initials = getUserInitials(displayName);

  state.currentUser = {
    name: displayName,
    email: displayEmail,
    role: roleName,
    operatorId: operatorId,
    gate: 'Gate 1 (Inbound)'
  };
  state.currentOperator = operatorId;

  // 1. Top Bar Header
  const topInitials = document.getElementById('topNavAvatarInitials');
  const topName = document.getElementById('topNavUserName');
  const topRole = document.getElementById('topNavUserRole');
  if (topInitials) topInitials.textContent = initials;
  if (topName) topName.textContent = displayName;
  if (topRole) topRole.textContent = roleName;

  // 2. Profile Dropdown
  const dropName = document.getElementById('profileDropdownName');
  const dropSub = document.getElementById('profileDropdownSub');
  const dropRoleBadge = document.getElementById('profileDropdownRoleBadge');
  if (dropName) dropName.textContent = displayName;
  if (dropSub) dropSub.textContent = displayEmail;
  if (dropRoleBadge) dropRoleBadge.textContent = `${roleName} Role`;

  // 3. Sidebar Footer
  const sideInitials = document.getElementById('sidebarAvatarInitials');
  const sideName = document.getElementById('sidebarUserName');
  if (sideInitials) sideInitials.textContent = initials;
  if (sideName) sideName.textContent = displayName;

  // 4. Profile Modal
  const modalInitials = document.getElementById('profileModalAvatarInitials');
  const modalName = document.getElementById('profileModalName');
  const modalEmail = document.getElementById('profileModalEmail');
  const modalOpId = document.getElementById('profileModalOperatorId');
  const modalRole = document.getElementById('profileModalRoleText');
  if (modalInitials) modalInitials.textContent = initials;
  if (modalName) modalName.textContent = displayName;
  if (modalEmail) modalEmail.textContent = displayEmail;
  if (modalOpId) modalOpId.textContent = operatorId;
  if (modalRole) modalRole.textContent = roleName;

  // 5. Settings input
  const settingsOpId = document.getElementById('settingsOperatorId');
  if (settingsOpId) settingsOpId.value = operatorId;

  // 6. Update Dashboard greeting
  updateDashboardGreeting();
}

async function handleLoginSubmit() {
  const user = document.getElementById('loginUsername')?.value.trim();
  const pass = document.getElementById('loginPassword')?.value.trim();

  if (!user || !pass) {
    showToast('Login Error', 'Username and password are required', 'warning');
    return;
  }

  try {
    const res = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: user, password: pass })
    });
    const data = await res.json();

    if (res.ok && data.success) {
      state.token = data.token;
      state.currentOperator = data.operator_id;
      localStorage.setItem('epark_operator_token', data.token);
      localStorage.setItem('epark_operator_id', data.operator_id);

      const roleName = data.role === 'admin' ? 'Administrator' : 'Terminal Attendant';
      localStorage.setItem('epark_operator_role', roleName);

      // Save user-provided display name if username contains name format
      if (user.includes(' ') || user.includes('@')) {
        localStorage.setItem('epark_operator_name', formatUserDisplayName(user));
      } else {
        localStorage.removeItem('epark_operator_name');
      }
      localStorage.removeItem('epark_operator_email');

      updateUserDisplay();

      showToast('Authenticated', `Signed in as ${state.currentUser.name} (${roleName})`, 'success');
      navigateTo('dashboard');
    } else {
      showToast('Login Failed', data.error || 'Invalid attendant credentials', 'error');
    }
  } catch (err) {
    showToast('Login Error', err.message, 'error');
  }
}

function handleRegisterSubmit() {
  const name = document.getElementById('regFullName')?.value.trim();
  const email = document.getElementById('regEmail')?.value.trim();
  const username = document.getElementById('regUsername')?.value.trim();
  const opId = username || (name ? `OP-${name.toUpperCase().replace(/\s+/g, '-')}` : `OP-${Date.now().toString().slice(-4)}`);

  state.currentOperator = opId;
  localStorage.setItem('epark_operator_id', opId);
  if (name) localStorage.setItem('epark_operator_name', name);
  if (email) localStorage.setItem('epark_operator_email', email);
  localStorage.setItem('epark_operator_role', 'Terminal Attendant');

  updateUserDisplay();
  showToast('Account Created', `Attendant ${name || opId} registered successfully`, 'success');
  navigateTo('dashboard');
}

function handleLogout() {
  state.token = null;
  state.currentOperator = null;
  localStorage.removeItem('epark_operator_token');
  localStorage.removeItem('epark_operator_id');
  localStorage.removeItem('epark_operator_name');
  localStorage.removeItem('epark_operator_email');
  localStorage.removeItem('epark_operator_role');
  updateUserDisplay();
  showToast('Logged Out', 'Session terminated safely', 'info');
  navigateTo('login');
}

// --- Payment Diagnostics System ---
function showPaymentDiagnosticModal({ title, endpoint, status, correlationId, message, action }) {
  const modal = document.getElementById('paymentDiagnosticModal');
  if (!modal) return;

  const titleEl = document.getElementById('diagModalTitle');
  const endpointEl = document.getElementById('diagModalEndpoint');
  const statusEl = document.getElementById('diagModalStatus');
  const corrEl = document.getElementById('diagModalCorrId');
  const msgEl = document.getElementById('diagModalMessage');
  const actEl = document.getElementById('diagModalAction');

  if (titleEl) titleEl.textContent = title || 'Payment Gateway Diagnostics';
  if (endpointEl) endpointEl.textContent = endpoint || 'Razorpay Gateway';
  if (statusEl) statusEl.textContent = status || '-';
  if (corrEl) corrEl.textContent = correlationId || `req_${Date.now()}`;
  if (msgEl) msgEl.textContent = message || 'Gateway returned an unhandled error state.';
  if (actEl) actEl.textContent = action || 'Please retry payment or use Attendant Cash settlement.';

  modal.classList.add('show');
  initIcons();
}

function closePaymentDiagnosticModal() {
  const modal = document.getElementById('paymentDiagnosticModal');
  if (modal) modal.classList.remove('show');
}

// --- Toast Notification System ---
function showToast(title, message, type = 'info') {
  const container = document.getElementById('toastContainer');
  if (!container) return;

  const toast = document.createElement('div');
  toast.className = `toast toast-${type}`;

  const iconName = type === 'success' ? 'check-circle' : type === 'error' ? 'alert-circle' : type === 'warning' ? 'alert-triangle' : 'info';

  toast.innerHTML = `
    <i data-lucide="${iconName}" class="w-4 h-4 flex-shrink-0"></i>
    <div class="leading-tight">
      <div class="font-bold text-xs">${title}</div>
      <div class="text-[11px] text-[var(--text-secondary)]">${message}</div>
    </div>
  `;

  container.appendChild(toast);
  initIcons();

  setTimeout(() => toast.classList.add('show'), 10);
  setTimeout(() => {
    toast.classList.remove('show');
    setTimeout(() => toast.remove(), 250);
  }, 4000);
}

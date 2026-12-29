let appState = {
  env: 'uat',
  sessionToken: '',
  user: null,
  currentPeriod: '',
  serverTime: '-',
  spreadsheetName: '-',
  schemaReady: false,
  loans: [],
  transactions: [],
  transactionsCount: 0,
  users: [],
  loadedOnce: false,
  txPage: 1
};

const now = new Date();
const todayStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
const defaultThaiPeriod = `${now.getFullYear() + 543}-${String(now.getMonth() + 1).padStart(2, '0')}`;

attachThaiDate(document.getElementById('txDate'));
writeDateField('txDate', todayStr);
document.getElementById('txPeriod').value = defaultThaiPeriod;
attachThaiDate(document.getElementById('loanStartDate'));
writeDateField('loanStartDate', todayStr);

function getActiveEnv() {
  return appState.env === 'production' ? 'production' : 'uat';
}

function getGasUrl(env) {
  const override = localStorage.getItem(`gas_url_${env}`);
  if (override && override.startsWith('https://')) return override;
  return (ENV_CONFIG[env] && ENV_CONFIG[env].url) || '';
}

function getMasterToken(env) {
  return sessionStorage.getItem(`api_token_${env}`) || '';
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtNum(n) {
  return Number(n || 0).toLocaleString('th-TH', { maximumFractionDigits: 2 });
}

const TH_MONTHS = ['ม.ค.', 'ก.พ.', 'มี.ค.', 'เม.ย.', 'พ.ค.', 'มิ.ย.', 'ก.ค.', 'ส.ค.', 'ก.ย.', 'ต.ค.', 'พ.ย.', 'ธ.ค.'];

/** แปลง 'YYYY-MM-DD' (ค.ศ. หรือ พ.ศ.) เป็น {y,m,d} ค.ศ. */
function parseYmd(str) {
  const m = String(str || '').match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (!m) return null;
  let y = Number(m[1]);
  if (y > 2400) y -= 543;
  return { y, m: Number(m[2]), d: Number(m[3]) };
}

function ymdKey(p) {
  return p.y * 10000 + p.m * 100 + p.d;
}

function fmtDateTh(str) {
  const p = parseYmd(str);
  if (!p) return str || '-';
  return `${p.d} ${TH_MONTHS[p.m - 1]} ${p.y + 543}`;
}

function fmtPeriodTh(period) {
  const m = String(period || '').match(/^(\d{4})-(\d{1,2})/);
  if (!m) return period || '-';
  return `${TH_MONTHS[Number(m[2]) - 1]} ${m[1]}`;
}

/** งวดครบกำหนดแรกที่ "หลัง" วันที่คืนเงินต้น (ดอกเบี้ยใหม่เริ่มมีผลตั้งแต่งวดนี้) */
function nextDueAfter(dueDay, ymdStr) {
  const p = parseYmd(ymdStr);
  if (!p) return null;
  const clamp = (y, m) => Math.min(dueDay, new Date(y, m, 0).getDate());
  let y = p.y;
  let m = p.m;
  let d = clamp(y, m);
  if (d <= p.d) {
    m += 1;
    if (m > 12) { m = 1; y += 1; }
    d = clamp(y, m);
  }
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

function periodFromDate(ymdStr) {
  const p = parseYmd(ymdStr);
  if (!p) return defaultThaiPeriod;
  return `${p.y + 543}-${String(p.m).padStart(2, '0')}`;
}

function stripTxNoteTags(note) {
  return String(note || '').replace(/\s*\[(โดย|แก้ไขโดย)[^\]]*\]/g, '').trim();
}

function firstUnpaidInstallment(loan) {
  return (loan.schedule || []).find(x => x.status !== 'PAID') || null;
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

/** ISO (ค.ศ./พ.ศ.) → 'วว/ดด/พพพพ' (พ.ศ.) สำหรับช่องกรอกวันที่ */
function isoToThaiInput(iso) {
  const p = parseYmd(iso);
  if (!p) return '';
  return `${pad2(p.d)}/${pad2(p.m)}/${p.y + 543}`;
}

/** 'วว/ดด/พพพพ' (พ.ศ. หรือ ค.ศ.) → 'YYYY-MM-DD' (ค.ศ.) หรือ null ถ้าไม่ถูกต้อง */
function thaiInputToIso(str) {
  const m = String(str || '').trim().match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{4})$/);
  if (!m) return null;
  const d = Number(m[1]);
  const mo = Number(m[2]);
  let y = Number(m[3]);
  if (y > 2400) y -= 543;
  const dt = new Date(y, mo - 1, d);
  if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) return null;
  return `${y}-${pad2(mo)}-${pad2(d)}`;
}

/** อ่านค่าวันที่จากช่องกรอก: คืน ISO, '' (ว่าง) หรือ null (รูปแบบไม่ถูกต้อง) */
function readDateField(id) {
  const el = document.getElementById(id);
  if (!el) return '';
  const v = el.value.trim();
  if (!v) return '';
  return thaiInputToIso(v);
}

function writeDateField(id, iso) {
  const el = document.getElementById(id);
  if (el) el.value = isoToThaiInput(iso);
}

/** ทำให้ช่อง input เป็นช่องวันที่แบบไทย วว/ดด/พศ พิมพ์เองได้ + ปุ่มปฏิทิน */
function attachThaiDate(input) {
  if (!input || input.dataset.thaiDate === '1') return;
  input.dataset.thaiDate = '1';
  input.type = 'text';
  input.inputMode = 'numeric';
  input.maxLength = 10;
  input.autocomplete = 'off';
  input.placeholder = 'วว/ดด/พพพพ (พ.ศ.)';
  input.classList.add('pr-10');

  const wrap = document.createElement('div');
  wrap.className = 'relative';
  input.parentNode.insertBefore(wrap, input);
  wrap.appendChild(input);

  const picker = document.createElement('input');
  picker.type = 'date';
  picker.tabIndex = -1;
  picker.className = 'absolute right-0 bottom-0 w-0 h-0 opacity-0 pointer-events-none';
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.title = 'เลือกจากปฏิทิน';
  btn.className = 'absolute inset-y-0 right-0 px-2.5 flex items-center text-slate-500 hover:text-slate-800';
  btn.innerHTML = '<svg class="w-4 h-4" fill="none" stroke="currentColor" stroke-width="1.8" viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="17" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/></svg>';
  wrap.append(btn, picker);

  const fire = () => input.dispatchEvent(new Event('change', { bubbles: true }));

  input.addEventListener('input', (e) => {
    const v = input.value;
    if (e.inputType && e.inputType.startsWith('insert') && (/^\d{2}$/.test(v) || /^\d{1,2}\/\d{2}$/.test(v))) {
      input.value = v + '/';
    } else if (/^\d{8}$/.test(v)) {
      input.value = `${v.slice(0, 2)}/${v.slice(2, 4)}/${v.slice(4)}`;
    }
    input.classList.remove('border-rose-500');
    if (thaiInputToIso(input.value)) fire();
  });
  input.addEventListener('blur', () => {
    const v = input.value.trim();
    if (!v) { input.classList.remove('border-rose-500'); return; }
    const iso = thaiInputToIso(v);
    if (iso) {
      input.value = isoToThaiInput(iso);
      input.classList.remove('border-rose-500');
    } else {
      input.classList.add('border-rose-500');
    }
  });
  btn.addEventListener('click', () => {
    picker.value = thaiInputToIso(input.value) || todayStr;
    try { picker.showPicker(); } catch (_) { picker.focus(); picker.click(); }
  });
  picker.addEventListener('change', () => {
    if (picker.value) {
      input.value = isoToThaiInput(picker.value);
      input.classList.remove('border-rose-500');
      fire();
    }
  });
}

function togglePasswordVisibility(inputId, btnId) {
  const input = document.getElementById(inputId);
  const btn = document.getElementById(btnId);
  if (!input || !btn) return;
  const show = input.type === 'password';
  input.type = show ? 'text' : 'password';
  btn.textContent = show ? 'ซ่อน' : 'ดู';
}

function isAdmin() {
  return appState.user && appState.user.role === 'ADMIN';
}

function saveSession(env, sessionToken, user) {
  appState.env = env;
  appState.sessionToken = sessionToken;
  appState.user = user;
  sessionStorage.setItem('loan_app_session', JSON.stringify({ env, sessionToken, user }));
}

function isDarkMode() {
  return document.documentElement.classList.contains('dark');
}

function updateThemeButtons() {
  const dark = isDarkMode();
  document.querySelectorAll('.theme-icon').forEach(el => {
    el.textContent = dark ? '☀️' : '🌙';
  });
  document.querySelectorAll('.theme-label').forEach(el => {
    el.textContent = dark ? 'โหมดสว่าง' : 'โหมดมืด';
  });
}

function applyTheme(dark, persist = true) {
  document.documentElement.classList.toggle('dark', Boolean(dark));
  if (persist) {
    try { localStorage.setItem('lit_theme', dark ? 'dark' : 'light'); } catch (_) {}
  }
  updateThemeButtons();
  if (typeof monthlyChartInstance !== 'undefined' && monthlyChartInstance) {
    const tickColor = dark ? '#cbd5e1' : '#475569';
    const gridColor = dark ? 'rgba(148, 163, 184, 0.16)' : 'rgba(148, 163, 184, 0.25)';
    monthlyChartInstance.options.plugins.legend.labels.color = tickColor;
    monthlyChartInstance.options.scales.x.ticks.color = tickColor;
    monthlyChartInstance.options.scales.y.ticks.color = tickColor;
    monthlyChartInstance.options.scales.y.grid.color = gridColor;
    const colors = dark
      ? ['rgba(129, 140, 248, 0.8)', 'rgba(52, 211, 153, 0.82)', 'rgba(96, 165, 250, 0.82)']
      : ['rgba(99, 102, 241, 0.75)', 'rgba(16, 185, 129, 0.8)', 'rgba(59, 130, 246, 0.8)'];
    monthlyChartInstance.data.datasets.forEach((ds, i) => {
      if (colors[i]) ds.backgroundColor = colors[i];
    });
    monthlyChartInstance.update('none');
  }
}

function toggleTheme() {
  applyTheme(!isDarkMode(), true);
}

function clearSession() {
  appState.sessionToken = '';
  appState.user = null;
  appState.loans = [];
  appState.transactions = [];
  appState.transactionsCount = 0;
  appState.users = [];
  appState.loadedOnce = false;
  appState.txPage = 1;
  sessionStorage.removeItem('loan_app_session');

  if (typeof monthlyChartInstance !== 'undefined' && monthlyChartInstance) {
    monthlyChartInstance.destroy();
    monthlyChartInstance = null;
  }
  ['loanTableBody', 'loanCardList', 'txTableBody', 'adminUserTableBody', 'adminLoanTableBody', 'dueAlertList'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.innerHTML = '';
  });
  const auditBody = document.getElementById('auditLogTableBody');
  if (auditBody) {
    auditBody.innerHTML = '<tr><td colspan="6" class="p-6 text-center text-slate-400">กด "โหลดประวัติล่าสุด" เพื่อดู Audit Log</td></tr>';
  }
  const dueBox = document.getElementById('dueAlertBox');
  if (dueBox) dueBox.classList.add('hidden');
}

function restoreSession() {
  try {
    const raw = sessionStorage.getItem('loan_app_session');
    if (!raw) return false;
    const parsed = JSON.parse(raw);
    if (parsed && parsed.sessionToken && parsed.user) {
      appState.env = parsed.env === 'production' ? 'production' : 'uat';
      appState.sessionToken = parsed.sessionToken;
      appState.user = parsed.user;
      return true;
    }
  } catch (_) {}
  return false;
}

function applyRoleUI() {
  const adminMode = isAdmin();
  const env = getActiveEnv();

  document.getElementById('loginSection').classList.add('hidden');
  document.getElementById('appSection').classList.remove('hidden');

  document.getElementById('headerUserName').textContent = appState.user.displayName || appState.user.username;
  document.getElementById('headerUserRole').textContent = adminMode ? 'สิทธิ์: ผู้ดูแลระบบ (ADMIN)' : 'สิทธิ์: ผู้ใช้งานทั่วไป (USER)';

  const envBadge = document.getElementById('headerEnvBadge');
  envBadge.textContent = env === 'production' ? 'PRODUCTION' : 'UAT';
  envBadge.className = env === 'production'
    ? 'px-2 py-0.5 rounded text-xs font-bold bg-emerald-100 text-emerald-800 shrink-0'
    : 'px-2 py-0.5 rounded text-xs font-bold bg-amber-100 text-amber-800 shrink-0';

  document.getElementById('headerSubtitle').textContent = adminMode
    ? 'โหมดผู้ดูแลระบบ — จัดการสัญญา ผู้ใช้งาน และการเชื่อมต่อ Google Sheets'
    : 'โหมดผู้ใช้งาน — จัดการสัญญาของคุณ ดูสรุป แจ้งเตือน และบันทึกรับดอกเบี้ย/คืนเงินต้น';

  // แสดง/ซ่อนส่วนเฉพาะ Admin
  document.getElementById('tabBtnAdmin').classList.toggle('hidden', !adminMode);
  document.getElementById('loanForm').classList.remove('hidden');
  document.getElementById('loanOwnerWrap').classList.toggle('hidden', !adminMode);
  document.getElementById('loanFormRoleBadge').textContent = adminMode ? 'Admin' : 'สัญญาของคุณ';
  document.getElementById('txActionColHeader').classList.remove('hidden');

  const formsGrid = document.getElementById('formsGrid');
  formsGrid.className = 'grid grid-cols-1 lg:grid-cols-2 gap-6';

  if (!adminMode) {
    switchTab('dashboard');
  } else {
    document.getElementById('adminUrlUat').value = getGasUrl('uat');
    document.getElementById('adminUrlProd').value = getGasUrl('production');
    document.getElementById('adminMasterToken').value = getMasterToken(env);
    loadUsers();
  }
}

function showLoginScreen() {
  document.getElementById('appSection').classList.add('hidden');
  document.getElementById('loginSection').classList.remove('hidden');
  const env = document.getElementById('loginEnvSelect').value;
  document.getElementById('setupEnvLabel').textContent = env.toUpperCase();
  document.getElementById('setupGasUrl').value = getGasUrl(env);
}

function switchTab(tab) {
  const isDash = tab === 'dashboard' || !isAdmin();
  document.getElementById('panelDashboard').classList.toggle('hidden', !isDash);
  document.getElementById('panelAdmin').classList.toggle('hidden', isDash);

  const btnDash = document.getElementById('tabBtnDashboard');
  const btnAdmin = document.getElementById('tabBtnAdmin');

  const adminMode = isAdmin();
  if (isDash) {
    btnDash.className = 'tab-active px-3 sm:px-4 py-2 text-xs sm:text-sm font-semibold rounded-t-lg bg-white text-blue-700 border border-b-0 border-slate-200 shrink-0';
    btnAdmin.className = `${adminMode ? '' : 'hidden '}px-3 sm:px-4 py-2 text-xs sm:text-sm font-semibold rounded-t-lg text-slate-600 hover:text-slate-900 hover:bg-slate-200/60 shrink-0`;
  } else {
    btnAdmin.className = 'tab-active px-3 sm:px-4 py-2 text-xs sm:text-sm font-semibold rounded-t-lg bg-white text-blue-700 border border-b-0 border-slate-200 shrink-0';
    btnDash.className = 'px-3 sm:px-4 py-2 text-xs sm:text-sm font-semibold rounded-t-lg text-slate-600 hover:text-slate-900 hover:bg-slate-200/60 shrink-0';
    loadUsers();
  }
}

async function callAPI(action, payload = {}, options = {}) {
  const env = options.env || getActiveEnv();
  const url = getGasUrl(env);
  const sessionToken = options.skipAuth ? '' : appState.sessionToken;
  const masterToken = options.skipAuth ? '' : getMasterToken(env);

  if (!url || !url.startsWith('https://') || url.includes('REPLACE_WITH_')) {
    throw new Error(`กรุณาใส่ Web App URL ของโหมด ${env.toUpperCase()} ในตั้งค่าเชื่อมต่อ (หรือ config.js) ก่อนใช้งาน`);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs || 20000);

  try {
    let res;
    if (options.method === 'GET') {
      const qs = new URLSearchParams({
        action,
        env,
        ...(sessionToken ? { sessionToken } : {}),
        ...payload
      });
      res = await fetch(`${url}?${qs.toString()}`, { method: 'GET', signal: controller.signal });
    } else {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({
          action,
          env,
          ...(sessionToken ? { sessionToken } : {}),
          ...(masterToken ? { token: masterToken } : {}),
          payload
        }),
        signal: controller.signal
      });
    }

    if (!res.ok) throw new Error(`เซิร์ฟเวอร์ตอบกลับผิดพลาด (HTTP ${res.status})`);

    let json;
    try {
      json = JSON.parse(await res.text());
    } catch (_) {
      throw new Error('ข้อมูลตอบกลับจากเซิร์ฟเวอร์ไม่ใช่ JSON ที่ถูกต้อง (ตรวจสอบการ Deploy Web App: Anyone)');
    }

    if (!json.ok) {
      if (json.code === 'UNAUTHORIZED' && !options.skipAuth) {
        clearSession();
        showLoginScreen();
      }
      throw new Error(json.error || 'ไม่สามารถดำเนินการได้');
    }
    return json;
  } catch (err) {
    if (err.name === 'AbortError') {
      throw new Error('การเชื่อมต่อหมดเวลา กรุณาลองใหม่อีกครั้ง');
    }
    if (err instanceof TypeError || String(err.message).includes('Failed to fetch')) {
      throw new Error(
        'ไม่สามารถเชื่อมต่อ Google Apps Script ได้ (Failed to fetch) กรุณาตรวจสอบ: ' +
        '1) URL ต้องลงท้ายด้วย /exec (ไม่ใช่ /dev) ' +
        '2) การ Deploy ใน Apps Script ต้องตั้งค่า Execute as: Me และ Who has access: Anyone (ทุกคน) ' +
        '3) ลองเปิดลิงก์ /exec ในแท็บใหม่เพื่อกดอนุญาตสิทธิ์ (Authorize) ให้เรียบร้อย'
      );
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function suggestTxAmount() {
  const loanId = document.getElementById('txLoanId').value;
  const txType = document.getElementById('txType').value;
  const loan = appState.loans.find(l => l.id === loanId);
  if (!loan) { updateTxPreview(); return; }

  if (txType === 'INTEREST') {
    const next = firstUnpaidInstallment(loan);
    if (next) {
      document.getElementById('txAmount').value = Math.round((next.interest - next.received) * 100) / 100;
      document.getElementById('txPeriod').value = next.period;
    } else if (loan.currentMonthlyInterest > 0) {
      document.getElementById('txAmount').value = loan.currentMonthlyInterest;
      document.getElementById('txPeriod').value = appState.currentPeriod || defaultThaiPeriod;
    }
  } else {
    document.getElementById('txPeriod').value = periodFromDate(readDateField('txDate') || todayStr);
  }
  updateTxPreview();
}

function updateTxPreview() {
  const box = document.getElementById('txPreview');
  if (!box) return;
  const loan = appState.loans.find(l => l.id === document.getElementById('txLoanId').value);
  const txType = document.getElementById('txType').value;
  const amount = Number(document.getElementById('txAmount').value) || 0;
  const date = readDateField('txDate') || '';
  if (!loan) { box.classList.add('hidden'); return; }

  let html = '';
  let cls = 'bg-slate-50 border-slate-200 text-slate-700';
  if (txType === 'REPAYMENT') {
    const newBalance = loan.balance - amount;
    if (amount > loan.balance + 0.005) {
      cls = 'bg-rose-50 border-rose-200 text-rose-700';
      html = `ยอดคืนเกินเงินต้นคงเหลือ (${fmtNum(loan.balance)} บาท)`;
    } else if (amount > 0) {
      const nextDue = nextDueAfter(loan.dueDay, date);
      cls = 'bg-blue-50 border-blue-200 text-blue-800';
      html = newBalance <= 0
        ? `เงินต้นคงเหลือใหม่ = <b>0</b> บาท → สัญญาจะถูกปิดยอดอัตโนมัติ (ดอกเบี้ยถึงงวดก่อน ${escapeHtml(fmtDateTh(date))} ยังคิดตามเดิม)`
        : `เงินต้นคงเหลือใหม่ = <b>${fmtNum(newBalance)}</b> บาท → ดอกเบี้ยใหม่ = <b>${fmtNum(newBalance * loan.monthlyRate)}</b> บาท/เดือน เริ่มคิดตั้งแต่งวด <b>${escapeHtml(fmtDateTh(nextDue))}</b>`;
    } else {
      html = `เงินต้นคงเหลือปัจจุบัน ${fmtNum(loan.balance)} บาท (ดอกเบี้ย ${fmtNum(loan.currentMonthlyInterest)} บาท/เดือน)`;
    }
  } else {
    const period = document.getElementById('txPeriod').value.trim();
    const inst = (loan.schedule || []).find(x => x.period === period);
    if (inst) {
      html = `งวด ${escapeHtml(fmtPeriodTh(inst.period))} ครบกำหนด ${escapeHtml(fmtDateTh(inst.dueDate))}: ฐานเงินต้น ${fmtNum(inst.principalBase)} → ดอกเบี้ย <b>${fmtNum(inst.interest)}</b> บาท (รับแล้ว ${fmtNum(inst.received)} บาท)`;
    } else {
      html = 'งวดที่เลือกยังไม่มีในตารางดอกเบี้ยของสัญญานี้ (ยังไม่ถึงกำหนดหรือเกินช่วงสัญญา)';
    }
  }
  box.className = `text-xs rounded-lg border px-3 py-2 ${cls}`;
  box.innerHTML = html;
}

function renderDueAlerts() {
  const box = document.getElementById('dueAlertBox');
  const list = document.getElementById('dueAlertList');
  const periodSpan = document.getElementById('dueAlertPeriod');

  const currentPeriod = appState.currentPeriod || defaultThaiPeriod;
  periodSpan.textContent = fmtPeriodTh(currentPeriod);

  const todayDay = new Date().getDate();
  const pendingLoans = appState.loans.filter(l => l.status === 'ACTIVE' && !l.paidThisPeriod && l.currentMonthlyInterest > 0);

  list.innerHTML = '';
  if (pendingLoans.length === 0) {
    box.classList.add('hidden');
    return;
  }

  box.classList.remove('hidden');
  pendingLoans.forEach(item => {
    const diff = item.dueDay - todayDay;
    let badgeText = `ครบกำหนดวันที่ ${item.dueDay}`;
    let badgeCls = 'bg-amber-100 text-amber-800';
    if (diff < 0) {
      badgeText = `เลยกำหนด ${Math.abs(diff)} วัน (วันที่ ${item.dueDay})`;
      badgeCls = 'bg-rose-100 text-rose-800';
    } else if (diff === 0) {
      badgeText = `ครบกำหนดวันนี้ (วันที่ ${item.dueDay})`;
      badgeCls = 'bg-rose-100 text-rose-800';
    } else if (diff <= 5) {
      badgeText = `อีก ${diff} วันครบกำหนด (วันที่ ${item.dueDay})`;
      badgeCls = 'bg-orange-100 text-orange-800';
    }

    const card = document.createElement('div');
    card.className = 'bg-white border border-amber-200 rounded-lg p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 sm:gap-3 min-w-0';

    const info = document.createElement('div');
    info.className = 'min-w-0 flex-1';
    const title = document.createElement('div');
    title.className = 'text-sm font-semibold text-slate-900 break-words';
    title.textContent = `${item.id} - ${item.contractName}${item.debtorName ? ' · ' + item.debtorName : ''}`;

    const sub = document.createElement('div');
    sub.className = 'flex flex-wrap items-center gap-2 mt-1 text-xs';
    const amt = document.createElement('span');
    amt.className = 'font-bold text-emerald-700';
    amt.textContent = `ดอกเบี้ย ${fmtNum(item.currentMonthlyInterest)} บ.`;
    const badge = document.createElement('span');
    badge.className = `px-2 py-0.5 rounded-full font-medium ${badgeCls}`;
    badge.textContent = badgeText;
    sub.append(amt, badge);
    info.append(title, sub);

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'w-full sm:w-auto shrink-0 bg-blue-600 text-white text-xs px-3 py-2 sm:py-1.5 rounded-lg hover:bg-blue-700 whitespace-nowrap';
    btn.textContent = 'บันทึกรับดอกเบี้ย';
    btn.addEventListener('click', () => {
      const sel = document.getElementById('txLoanId');
      if (![...sel.options].some(o => o.value === item.id)) {
        const chk = document.getElementById('txShowClosedLoans');
        if (chk) chk.checked = true;
        populateTxLoanSelect();
      }
      sel.value = item.id;
      document.getElementById('txType').value = 'INTEREST';
      suggestTxAmount();
      document.getElementById('txForm').scrollIntoView({ behavior: 'smooth', block: 'center' });
    });

    card.append(info, btn);
    list.appendChild(card);
  });
}

function renderLoanTable() {
  const statusFilter = document.getElementById('filterLoanStatus').value;
  const searchEl = document.getElementById('filterLoanSearch');
  const sortEl = document.getElementById('sortLoanBy');
  const search = searchEl ? searchEl.value.trim().toLowerCase() : '';
  const sortBy = sortEl ? sortEl.value : 'DEFAULT';
  const adminMode = isAdmin();

  let loans = appState.loans.filter(l => {
    if (statusFilter !== 'ALL' && l.status !== statusFilter) return false;
    if (search) {
      const hay = `${l.id} ${l.contractName} ${l.debtorName || ''} ${l.ownerDisplayName || ''}`.toLowerCase();
      if (!hay.includes(search)) return false;
    }
    return true;
  });

  if (sortBy === 'BALANCE_DESC') {
    loans = [...loans].sort((a, b) => (b.balance || 0) - (a.balance || 0));
  } else if (sortBy === 'OUTSTANDING_DESC') {
    loans = [...loans].sort((a, b) => (b.interestOutstanding || 0) - (a.interestOutstanding || 0));
  } else if (sortBy === 'DUE_ASC') {
    loans = [...loans].sort((a, b) => (a.dueDay || 99) - (b.dueDay || 99));
  } else if (sortBy === 'START_DESC') {
    loans = [...loans].sort((a, b) => ymdKey(parseYmd(b.startDate) || { y: 0, m: 0, d: 0 }) - ymdKey(parseYmd(a.startDate) || { y: 0, m: 0, d: 0 }));
  }

  const countBadge = document.getElementById('loanCountBadge');
  if (countBadge) countBadge.textContent = `${loans.length} สัญญา`;

  const cardList = document.getElementById('loanCardList');
  if (cardList) {
    cardList.innerHTML = '';
    if (loans.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'p-6 text-center text-sm text-slate-400';
      empty.textContent = 'ไม่พบข้อมูลสัญญา';
      cardList.appendChild(empty);
    } else {
      loans.forEach(item => {
        const isClosed = item.status === 'CLOSED';
        const card = document.createElement('div');
        card.className = 'p-4 space-y-2.5';

        const top = document.createElement('div');
        top.className = 'flex items-start justify-between gap-2';
        const left = document.createElement('div');
        left.className = 'min-w-0';
        const idEl = document.createElement('div');
        idEl.className = 'font-mono text-[11px] text-slate-500';
        idEl.textContent = item.id;
        const nameEl = document.createElement('div');
        nameEl.className = 'font-semibold text-sm text-slate-900 break-words';
        nameEl.textContent = item.contractName;
        left.append(idEl, nameEl);
        if (item.debtorName) {
          const d = document.createElement('div');
          d.className = 'text-xs text-slate-500';
          d.textContent = `ลูกหนี้: ${item.debtorName}`;
          left.appendChild(d);
        }
        if (adminMode && item.ownerDisplayName) {
          const o = document.createElement('div');
          o.className = 'text-[11px] text-indigo-600';
          o.textContent = `เจ้าของ: ${item.ownerDisplayName}`;
          left.appendChild(o);
        }
        const badge = document.createElement('span');
        badge.className = `shrink-0 whitespace-nowrap px-2 py-0.5 rounded-full text-[11px] font-medium ${isClosed ? 'bg-slate-200 text-slate-700' : 'bg-emerald-100 text-emerald-800'}`;
        badge.textContent = isClosed ? 'ปิดยอดแล้ว' : 'กำลังดำเนินการ';
        top.append(left, badge);

        const stats = document.createElement('div');
        stats.className = 'grid grid-cols-2 gap-2 text-xs bg-slate-50 rounded-lg p-2.5';
        const addStat = (label, value, cls = 'text-slate-900') => {
          const box = document.createElement('div');
          const l = document.createElement('div');
          l.className = 'text-[11px] text-slate-500';
          l.textContent = label;
          const v = document.createElement('div');
          v.className = `font-semibold ${cls}`;
          v.textContent = value;
          box.append(l, v);
          stats.appendChild(box);
        };
        addStat('เงินต้นคงเหลือ', `${fmtNum(item.balance)} บ.`, 'text-blue-700');
        addStat('ดอกเบี้ย/เดือน', `${fmtNum(item.currentMonthlyInterest)} บ.`, 'text-emerald-700');
        addStat(`ดอกเบี้ยสะสม (${item.installmentCount} งวด)`, `${fmtNum(item.interestAccrued)} บ.`, 'text-indigo-700');
        addStat('รับแล้ว / ค้างรับ', `${fmtNum(item.interestReceived)} / ${fmtNum(item.interestOutstanding)}`, item.interestOutstanding > 0.005 ? 'text-rose-600' : 'text-slate-700');

        const dueRow = document.createElement('div');
        dueRow.className = 'text-[11px] text-slate-500';
        dueRow.textContent = `ครบกำหนดทุกวันที่ ${item.dueDay} · เริ่มสัญญา ${fmtDateTh(item.startDate)}`;

        const acts = document.createElement('div');
        acts.className = 'grid grid-cols-4 gap-1.5 pt-0.5';
        const mkBtn = (label, cls, fn) => {
          const b = document.createElement('button');
          b.type = 'button';
          b.className = `text-xs py-1.5 rounded-lg border font-medium ${cls}`;
          b.textContent = label;
          b.addEventListener('click', fn);
          return b;
        };
        acts.append(
          mkBtn('ประวัติ', 'border-blue-200 text-blue-700 bg-blue-50/50', () => openLoanHistory(item.id)),
          mkBtn('แก้ไข', 'border-slate-300 text-slate-700', () => openEditLoanModal(item)),
          mkBtn(isClosed ? 'เปิดใหม่' : 'ปิดยอด', 'border-slate-300 text-slate-700', () => toggleStatus(item.id, isClosed ? 'ACTIVE' : 'CLOSED')),
          mkBtn('ลบ', 'border-rose-200 text-rose-600 bg-rose-50/50', () => deleteLoan(item))
        );

        card.append(top, stats, dueRow, acts);
        cardList.appendChild(card);
      });
    }
  }

  const loanBody = document.getElementById('loanTableBody');
  loanBody.innerHTML = '';

  if (loans.length === 0) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 8;
    td.className = 'p-6 text-center text-slate-400';
    td.textContent = 'ไม่พบข้อมูลสัญญา';
    tr.appendChild(td);
    loanBody.appendChild(tr);
    return;
  }

  loans.forEach(item => {
    const tr = document.createElement('tr');
    const isClosed = item.status === 'CLOSED';

    const cells = [
      { text: item.id, cls: 'p-3 font-mono text-xs text-slate-600 whitespace-nowrap' },
      { text: item.contractName, cls: 'p-3 font-medium min-w-[200px]', debtor: item.debtorName, owner: adminMode ? item.ownerDisplayName : '' },
      { text: fmtNum(item.balance), cls: 'p-3 text-right whitespace-nowrap', sub: isClosed && item.balance > 0 ? 'ยังไม่ลงวันคืนเงินต้น' : '' },
      { text: fmtNum(item.currentMonthlyInterest), cls: 'p-3 text-right whitespace-nowrap', sub: isClosed ? `เดิม ${fmtNum(item.principal * item.monthlyRate)}/ด.` : '' },
      { text: `วันที่ ${item.dueDay}`, cls: 'p-3 text-center text-xs text-slate-600 whitespace-nowrap' }
    ];
    cells.forEach((c, idx) => {
      const td = document.createElement('td');
      td.className = c.cls;
      td.textContent = c.text;
      if (c.debtor) {
        const d = document.createElement('div');
        d.className = 'text-xs font-normal text-slate-500';
        d.textContent = `ลูกหนี้: ${c.debtor}`;
        td.appendChild(d);
      }
      if (c.owner) {
        const o = document.createElement('div');
        o.className = 'text-[11px] font-normal text-indigo-600';
        o.textContent = `เจ้าของ: ${c.owner}`;
        td.appendChild(o);
      }
      if (c.sub) {
        const subEl = document.createElement('div');
        subEl.className = 'text-[11px] text-slate-400';
        subEl.textContent = c.sub;
        td.appendChild(subEl);
      }
      tr.appendChild(td);
      if (idx === 3) {
        const tdInt = document.createElement('td');
        tdInt.className = 'p-3 text-right whitespace-nowrap';
        const main = document.createElement('div');
        main.className = 'font-semibold text-indigo-700';
        main.textContent = fmtNum(item.interestAccrued);
        const sub = document.createElement('div');
        sub.className = 'text-[11px] text-slate-500';
        sub.textContent = `${item.installmentCount} งวด · รับแล้ว ${fmtNum(item.interestReceived)}`;
        tdInt.append(main, sub);
        if (item.interestOutstanding > 0.005) {
          const out = document.createElement('div');
          out.className = 'text-[11px] text-rose-600';
          out.textContent = `ค้างรับ ${fmtNum(item.interestOutstanding)}`;
          tdInt.appendChild(out);
        }
        tr.appendChild(tdInt);
      }
    });

    const tdStatus = document.createElement('td');
    tdStatus.className = 'p-3 text-center whitespace-nowrap';
    const badge = document.createElement('span');
    badge.className = `inline-block whitespace-nowrap px-2.5 py-0.5 rounded-full text-xs font-medium ${isClosed ? 'bg-slate-200 text-slate-700' : 'bg-emerald-100 text-emerald-800'}`;
    badge.textContent = isClosed ? 'ปิดยอดแล้ว' : 'กำลังดำเนินการ';
    tdStatus.appendChild(badge);
    tr.appendChild(tdStatus);

    const tdAct = document.createElement('td');
    tdAct.className = 'p-3 text-center whitespace-nowrap';
    const wrap = document.createElement('div');
    wrap.className = 'flex flex-nowrap items-center justify-center gap-1.5 whitespace-nowrap';

    const btnHistory = document.createElement('button');
    btnHistory.type = 'button';
    btnHistory.className = 'text-xs px-2.5 py-1 rounded border border-blue-200 text-blue-700 hover:bg-blue-50 whitespace-nowrap';
    btnHistory.textContent = 'ดูประวัติ';
    btnHistory.addEventListener('click', () => openLoanHistory(item.id));
    wrap.appendChild(btnHistory);

    const btnEdit = document.createElement('button');
    btnEdit.type = 'button';
    btnEdit.className = 'text-xs px-2.5 py-1 rounded border border-slate-300 hover:bg-slate-100 whitespace-nowrap';
    btnEdit.textContent = 'แก้ไข';
    btnEdit.addEventListener('click', () => openEditLoanModal(item));
    wrap.appendChild(btnEdit);

    const btnStatus = document.createElement('button');
    btnStatus.type = 'button';
    btnStatus.className = 'text-xs px-2.5 py-1 rounded border hover:bg-slate-100 whitespace-nowrap';
    btnStatus.textContent = isClosed ? 'เปิดใหม่' : 'ปิดยอด';
    btnStatus.addEventListener('click', () => toggleStatus(item.id, isClosed ? 'ACTIVE' : 'CLOSED'));
    wrap.appendChild(btnStatus);

    const btnDel = document.createElement('button');
    btnDel.type = 'button';
    btnDel.className = 'text-xs px-2.5 py-1 rounded border border-rose-200 text-rose-600 hover:bg-rose-50 whitespace-nowrap';
    btnDel.textContent = 'ลบ';
    btnDel.addEventListener('click', () => deleteLoan(item));
    wrap.appendChild(btnDel);

    tdAct.appendChild(wrap);
    tr.appendChild(tdAct);

    loanBody.appendChild(tr);
  });
}

function renderTransactionTable() {
  const loanFilter = document.getElementById('filterTxLoan').value;
  const typeFilter = document.getElementById('filterTxType').value;
  const search = document.getElementById('filterTxSearch').value.trim().toLowerCase();

  const loanMap = new Map(appState.loans.map(l => [l.id, l]));
  const txs = appState.transactions
    .filter(t => {
      if (loanFilter !== 'ALL' && t.loanId !== loanFilter) return false;
      if (typeFilter !== 'ALL' && t.txType !== typeFilter) return false;
      if (search) {
        const loan = loanMap.get(t.loanId);
        const hay = `${t.loanId} ${loan ? loan.contractName : ''} ${loan ? loan.debtorName : ''} ${t.periodMonth} ${t.note} ${t.txDate}`.toLowerCase();
        if (!hay.includes(search)) return false;
      }
      return true;
    })
    .slice()
    .sort((a, b) => {
      const ka = ymdKey(parseYmd(a.txDate) || { y: 0, m: 0, d: 0 });
      const kb = ymdKey(parseYmd(b.txDate) || { y: 0, m: 0, d: 0 });
      return kb - ka;
    });

  const pageSize = Math.min(100, Math.max(10, Number(document.getElementById('txPageSize')?.value) || 10));
  const totalPages = Math.max(1, Math.ceil(txs.length / pageSize));
  if (appState.txPage > totalPages) appState.txPage = totalPages;
  if (appState.txPage < 1) appState.txPage = 1;
  const startIdx = (appState.txPage - 1) * pageSize;
  const pageTxs = txs.slice(startIdx, startIdx + pageSize);

  const countBadge = document.getElementById('txCountBadge');
  if (countBadge) {
    countBadge.textContent = txs.length
      ? `แสดง ${startIdx + 1}-${startIdx + pageTxs.length} จาก ${txs.length} รายการ`
      : `0 รายการ`;
  }

  const txBody = document.getElementById('txTableBody');
  txBody.innerHTML = '';

  const pagEl = document.getElementById('txPagination');

  if (txs.length === 0) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 7;
    td.className = 'p-6 text-center text-slate-400';
    td.textContent = 'ไม่พบประวัติรายการตามเงื่อนไขที่เลือก';
    tr.appendChild(td);
    txBody.appendChild(tr);
    if (pagEl) pagEl.innerHTML = '';
    return;
  }

  pageTxs.forEach(t => {
    const tr = document.createElement('tr');
    const typeLabel = t.txType === 'REPAYMENT' ? 'คืนเงินต้น' : 'รับดอกเบี้ย';
    const loan = loanMap.get(t.loanId);
    [
      { text: fmtDateTh(t.txDate), cls: 'p-3 whitespace-nowrap' },
      { text: t.loanId, cls: 'p-3 font-mono text-xs', sub: loan ? `${loan.contractName}${loan.debtorName ? ' · ' + loan.debtorName : ''}` : '' },
      { text: typeLabel, cls: `p-3 font-medium ${t.txType === 'REPAYMENT' ? 'text-blue-700' : 'text-emerald-700'}` },
      { text: t.periodMonth ? fmtPeriodTh(t.periodMonth) : '-', cls: 'p-3 whitespace-nowrap' },
      { text: fmtNum(t.amount), cls: 'p-3 text-right font-semibold' },
      { text: t.note || '-', cls: 'p-3 text-slate-500' }
    ].forEach(c => {
      const td = document.createElement('td');
      td.className = c.cls;
      td.textContent = c.text;
      if (c.debtor) {
        const d = document.createElement('div');
        d.className = 'text-xs font-normal text-slate-500';
        d.textContent = `ลูกหนี้: ${c.debtor}`;
        td.appendChild(d);
      }
      if (c.sub) {
        const subEl = document.createElement('div');
        subEl.className = 'text-[11px] text-slate-400';
        subEl.textContent = c.sub;
        td.appendChild(subEl);
      }
      tr.appendChild(td);
    });

    const tdAct = document.createElement('td');
    tdAct.className = 'p-3 text-center whitespace-nowrap';
    const btnEdit = document.createElement('button');
    btnEdit.type = 'button';
    btnEdit.className = 'text-xs px-2 py-1 mr-1 rounded border border-blue-200 text-blue-700 hover:bg-blue-50';
    btnEdit.textContent = 'แก้ไข';
    btnEdit.addEventListener('click', () => openEditTxModal(t));
    tdAct.appendChild(btnEdit);
    const btnDel = document.createElement('button');
    btnDel.type = 'button';
    btnDel.className = 'text-xs px-2 py-1 rounded border border-rose-200 text-rose-600 hover:bg-rose-50';
    btnDel.textContent = 'ลบ';
    btnDel.addEventListener('click', () => deleteTransaction(t));
    tdAct.appendChild(btnDel);
    tr.appendChild(tdAct);

    txBody.appendChild(tr);
  });

  if (pagEl) {
    pagEl.innerHTML = '';
    const info = document.createElement('div');
    info.className = 'text-slate-600';
    info.textContent = `หน้า ${appState.txPage} / ${totalPages} (ทั้งหมด ${txs.length} รายการ)`;

    const btns = document.createElement('div');
    btns.className = 'flex flex-wrap items-center gap-1';
    const mkBtn = (label, page, disabled, active) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = label;
      b.disabled = disabled;
      b.className = active
        ? 'px-2.5 py-1 rounded bg-blue-600 text-white font-medium'
        : 'px-2.5 py-1 rounded border bg-white hover:bg-slate-100 disabled:opacity-40';
      b.addEventListener('click', () => {
        appState.txPage = page;
        renderTransactionTable();
      });
      return b;
    };
    btns.appendChild(mkBtn('‹ ก่อนหน้า', appState.txPage - 1, appState.txPage <= 1, false));
    const maxButtons = 7;
    let from = Math.max(1, appState.txPage - 3);
    let to = Math.min(totalPages, from + maxButtons - 1);
    from = Math.max(1, to - maxButtons + 1);
    for (let p = from; p <= to; p++) {
      btns.appendChild(mkBtn(String(p), p, false, p === appState.txPage));
    }
    btns.appendChild(mkBtn('ถัดไป ›', appState.txPage + 1, appState.txPage >= totalPages, false));
    pagEl.append(info, btns);
  }
}

function renderAdminUsersTable() {
  const tbody = document.getElementById('adminUserTableBody');
  tbody.innerHTML = '';

  if (appState.users.length === 0) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 7;
    td.className = 'p-6 text-center text-slate-400';
    td.textContent = 'ยังไม่มีข้อมูลผู้ใช้งาน';
    tr.appendChild(td);
    tbody.appendChild(tr);
    return;
  }

  appState.users.forEach(u => {
    const tr = document.createElement('tr');
    const isAdm = u.role === 'ADMIN';
    const isAct = u.status === 'ACTIVE';

    [
      { text: u.id, cls: 'p-3 font-mono text-xs text-slate-500' },
      { text: u.username, cls: 'p-3 font-semibold' },
      { text: u.displayName, cls: 'p-3' }
    ].forEach(c => {
      const td = document.createElement('td');
      td.className = c.cls;
      td.textContent = c.text;
      if (c.debtor) {
        const d = document.createElement('div');
        d.className = 'text-xs font-normal text-slate-500';
        d.textContent = `ลูกหนี้: ${c.debtor}`;
        td.appendChild(d);
      }
      if (c.sub) {
        const subEl = document.createElement('div');
        subEl.className = 'text-[11px] text-slate-400';
        subEl.textContent = c.sub;
        td.appendChild(subEl);
      }
      tr.appendChild(td);
    });

    const tdRole = document.createElement('td');
    tdRole.className = 'p-3 text-center';
    const rBadge = document.createElement('span');
    rBadge.className = `px-2 py-0.5 rounded-full text-xs font-semibold ${isAdm ? 'bg-indigo-100 text-indigo-800' : 'bg-slate-100 text-slate-700'}`;
    rBadge.textContent = u.role;
    tdRole.appendChild(rBadge);
    tr.appendChild(tdRole);

    const tdSt = document.createElement('td');
    tdSt.className = 'p-3 text-center';
    const sBadge = document.createElement('span');
    sBadge.className = `px-2 py-0.5 rounded-full text-xs font-semibold ${isAct ? 'bg-emerald-100 text-emerald-800' : 'bg-rose-100 text-rose-800'}`;
    sBadge.textContent = isAct ? 'ใช้งานอยู่' : 'ระงับ';
    tdSt.appendChild(sBadge);
    tr.appendChild(tdSt);

    const tdCreated = document.createElement('td');
    tdCreated.className = 'p-3 text-center text-xs text-slate-500 whitespace-nowrap';
    tdCreated.textContent = u.createdAt || '-';
    tr.appendChild(tdCreated);

    const tdAct = document.createElement('td');
    tdAct.className = 'p-3 text-center';
    const wrap = document.createElement('div');
    wrap.className = 'flex items-center justify-center gap-1.5';

    const btnEdit = document.createElement('button');
    btnEdit.type = 'button';
    btnEdit.className = 'text-xs px-2 py-1 rounded border border-slate-300 hover:bg-slate-100';
    btnEdit.textContent = 'แก้ไข';
    btnEdit.addEventListener('click', () => openEditUserModal(u));

    const btnPass = document.createElement('button');
    btnPass.type = 'button';
    btnPass.className = 'text-xs px-2 py-1 rounded border border-amber-300 text-amber-800 hover:bg-amber-50';
    btnPass.textContent = 'รหัสผ่าน';
    btnPass.addEventListener('click', () => openResetPasswordModal(u));

    const btnDel = document.createElement('button');
    btnDel.type = 'button';
    btnDel.className = 'text-xs px-2 py-1 rounded border border-rose-200 text-rose-600 hover:bg-rose-50';
    btnDel.textContent = 'ลบ';
    btnDel.addEventListener('click', () => deleteUser(u));

    wrap.append(btnEdit, btnPass, btnDel);
    tdAct.appendChild(wrap);
    tr.appendChild(tdAct);

    tbody.appendChild(tr);
  });
}

function renderAdminPanel() {
  if (!isAdmin()) return;

  document.getElementById('adminEnvTag').textContent = appState.env || '-';
  document.getElementById('adminSheetName').textContent = appState.spreadsheetName || '-';
  document.getElementById('adminSchemaStatus').textContent = appState.schemaReady ? 'พร้อมใช้งาน (3 แท็บ)' : 'ยังไม่ครบทุกแท็บ';
  document.getElementById('adminCounts').textContent = `${appState.loans.length} สัญญา / ${appState.transactionsCount} รายการ`;

  const adminBody = document.getElementById('adminLoanTableBody');
  adminBody.innerHTML = '';

  if (appState.loans.length === 0) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 8;
    td.className = 'p-6 text-center text-slate-400';
    td.textContent = 'ยังไม่มีข้อมูลสัญญาในระบบ';
    tr.appendChild(td);
    adminBody.appendChild(tr);
    return;
  }

  appState.loans.forEach(item => {
    const tr = document.createElement('tr');
    const isClosed = item.status === 'CLOSED';
    [
      { text: item.id, cls: 'p-3 font-mono text-xs text-slate-600 whitespace-nowrap' },
      { text: item.contractName, cls: 'p-3 font-medium min-w-[200px]', debtor: item.debtorName },
      { text: fmtNum(item.principal), cls: 'p-3 text-right whitespace-nowrap' },
      { text: `${(item.monthlyRate * 100).toFixed(2)}%`, cls: 'p-3 text-right whitespace-nowrap' },
      { text: `ทุกวันที่ ${item.dueDay}`, cls: 'p-3 text-center text-xs whitespace-nowrap' },
      { text: item.startDate ? fmtDateTh(item.startDate) : '-', cls: 'p-3 text-center text-xs whitespace-nowrap' }
    ].forEach(c => {
      const td = document.createElement('td');
      td.className = c.cls;
      td.textContent = c.text;
      if (c.debtor) {
        const d = document.createElement('div');
        d.className = 'text-xs font-normal text-slate-500';
        d.textContent = `ลูกหนี้: ${c.debtor}`;
        td.appendChild(d);
      }
      if (c.sub) {
        const subEl = document.createElement('div');
        subEl.className = 'text-[11px] text-slate-400';
        subEl.textContent = c.sub;
        td.appendChild(subEl);
      }
      tr.appendChild(td);
    });

    const tdStatus = document.createElement('td');
    tdStatus.className = 'p-3 text-center whitespace-nowrap';
    const badge = document.createElement('span');
    badge.className = `inline-block whitespace-nowrap px-2.5 py-0.5 rounded-full text-xs font-medium ${isClosed ? 'bg-slate-200 text-slate-700' : 'bg-emerald-100 text-emerald-800'}`;
    badge.textContent = isClosed ? 'CLOSED' : 'ACTIVE';
    tdStatus.appendChild(badge);
    tr.appendChild(tdStatus);

    const tdAct = document.createElement('td');
    tdAct.className = 'p-3 text-center whitespace-nowrap';
    const wrap = document.createElement('div');
    wrap.className = 'flex flex-nowrap items-center justify-center gap-1.5 whitespace-nowrap';

    const btnEdit = document.createElement('button');
    btnEdit.type = 'button';
    btnEdit.className = 'text-xs px-2.5 py-1 rounded border border-slate-300 hover:bg-slate-100 whitespace-nowrap';
    btnEdit.textContent = 'แก้ไข';
    btnEdit.addEventListener('click', () => openEditLoanModal(item));

    const btnDel = document.createElement('button');
    btnDel.type = 'button';
    btnDel.className = 'text-xs px-2.5 py-1 rounded border border-rose-200 text-rose-600 hover:bg-rose-50 whitespace-nowrap';
    btnDel.textContent = 'ลบ';
    btnDel.addEventListener('click', () => deleteLoan(item));

    wrap.append(btnEdit, btnDel);
    tdAct.appendChild(wrap);
    tr.appendChild(tdAct);

    adminBody.appendChild(tr);
  });
}

function renderAll(data) {
  appState.loadedOnce = true;
  appState.currentPeriod = data.currentPeriod || defaultThaiPeriod;
  appState.serverTime = data.serverTime || '-';
  appState.spreadsheetName = data.spreadsheetName || '-';
  appState.schemaReady = Boolean(data.schemaReady);
  appState.loans = data.loans || [];
  appState.transactions = data.recentTransactions || [];
  appState.transactionsCount = data.transactionsCount ?? appState.transactions.length;

  const loans = appState.loans;
  const totalBal = loans.reduce((s, x) => s + Number(x.balance || 0), 0);
  const totalMonthInt = loans.reduce((s, x) => s + Number(x.currentMonthlyInterest || 0), 0);
  const totalAccInt = loans.reduce((s, x) => s + Number(x.interestAccrued || 0), 0);
  const totalRecInt = loans.reduce((s, x) => s + Number(x.interestReceived || 0), 0);
  const totalOutInt = loans.reduce((s, x) => s + Number(x.interestOutstanding || 0), 0);
  const activeCount = loans.filter(x => x.status === 'ACTIVE').length;

  document.getElementById('kpiBalance').textContent = `${fmtNum(totalBal)} บาท`;
  document.getElementById('kpiMonthlyInt').textContent = `${fmtNum(totalMonthInt)} บาท`;
  document.getElementById('kpiReceivedInt').textContent = `${fmtNum(totalAccInt)} บาท`;
  document.getElementById('kpiReceivedSub').textContent = `บันทึกรับจริง ${fmtNum(totalRecInt)} · ค้างรับ ${fmtNum(totalOutInt)} บาท`;
  document.getElementById('kpiActiveCount').textContent = `${activeCount} สัญญา`;

  const filterSelect = document.getElementById('filterTxLoan');
  const prevFilter = filterSelect.value;

  filterSelect.innerHTML = '<option value="ALL">ทุกสัญญา</option>';
  loans.forEach(item => {
    const fOpt = document.createElement('option');
    fOpt.value = item.id;
    fOpt.textContent = `${item.id} - ${item.contractName}${item.debtorName ? ' · ' + item.debtorName : ''}`;
    filterSelect.appendChild(fOpt);
  });

  if ([...filterSelect.options].some(o => o.value === prevFilter)) {
    filterSelect.value = prevFilter;
  }

  populateTxLoanSelect();
  renderDueAlerts();
  renderMonthlyChart();
  renderLoanTable();
  renderTransactionTable();
  renderAdminPanel();
  suggestTxAmount();
}

function populateTxLoanSelect() {
  const select = document.getElementById('txLoanId');
  const toggle = document.getElementById('txShowClosedLoans');
  if (!select) return;
  const showClosed = Boolean(toggle && toggle.checked);
  const prevSelected = select.value;

  const list = showClosed
    ? appState.loans
    : appState.loans.filter(item => item.status === 'ACTIVE');

  select.innerHTML = '';
  if (list.length === 0) {
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent = showClosed
      ? 'ยังไม่มีสัญญาเงินกู้'
      : 'ไม่มีสัญญาที่กำลังดำเนินการ (ติ๊ก "แสดงสัญญาที่ปิดยอดแล้ว")';
    select.appendChild(opt);
    select.value = '';
  } else {
    list.forEach(item => {
      const opt = document.createElement('option');
      opt.value = item.id;
      const closedTag = item.status === 'CLOSED' ? '[ปิดยอดแล้ว] ' : '';
      opt.textContent = `${closedTag}${item.id} - ${item.contractName}${item.debtorName ? ' · ' + item.debtorName : ''} (คงเหลือ ${fmtNum(item.balance)} บ.)`;
      select.appendChild(opt);
    });
    if ([...select.options].some(o => o.value === prevSelected)) {
      select.value = prevSelected;
    }
  }

  const syncChk = document.getElementById('syncFilterLoan');
  if (syncChk && syncChk.checked) {
    document.getElementById('filterTxLoan').value = select.value || 'ALL';
    appState.txPage = 1;
    renderTransactionTable();
  }
  suggestTxAmount();
}

let monthlyChartInstance = null;

function renderMonthlyChart() {
  const canvas = document.getElementById('monthlyChart');
  if (!canvas || typeof Chart === 'undefined') return;

  const rangeEl = document.getElementById('chartRange');
  const rangeVal = rangeEl ? rangeEl.value : '6';

  const bucket = new Map();
  const ensure = p => {
    if (!p) return null;
    if (!bucket.has(p)) bucket.set(p, { scheduled: 0, interest: 0, repayment: 0 });
    return bucket.get(p);
  };

  appState.loans.forEach(loan => {
    (loan.schedule || []).forEach(inst => {
      const b = ensure(inst.period);
      if (b) b.scheduled += Number(inst.interest || 0);
    });
  });

  appState.transactions.forEach(tx => {
    const p = tx.periodMonth || periodFromDate(tx.txDate);
    const b = ensure(p);
    if (!b) return;
    if (tx.txType === 'REPAYMENT') b.repayment += Number(tx.amount || 0);
    else b.interest += Number(tx.amount || 0);
  });

  let periods = [...bucket.keys()].sort();
  if (rangeVal !== 'ALL') {
    const n = Number(rangeVal) || 6;
    periods = periods.slice(-n);
  }

  const labels = periods.map(p => fmtPeriodTh(p));
  const scheduledData = periods.map(p => Math.round(bucket.get(p).scheduled * 100) / 100);
  const interestData = periods.map(p => Math.round(bucket.get(p).interest * 100) / 100);
  const repaymentData = periods.map(p => Math.round(bucket.get(p).repayment * 100) / 100);

  if (monthlyChartInstance) {
    monthlyChartInstance.destroy();
    monthlyChartInstance = null;
  }

  const dark = isDarkMode();
  const tickColor = dark ? '#cbd5e1' : '#475569';
  const gridColor = dark ? 'rgba(148, 163, 184, 0.16)' : 'rgba(148, 163, 184, 0.25)';

  monthlyChartInstance = new Chart(canvas, {
    type: 'bar',
    data: {
      labels: labels.length ? labels : ['ยังไม่มีข้อมูล'],
      datasets: [
        {
          label: 'ดอกเบี้ยตามสัญญา',
          data: labels.length ? scheduledData : [0],
          backgroundColor: dark ? 'rgba(129, 140, 248, 0.8)' : 'rgba(99, 102, 241, 0.75)',
          borderRadius: 4
        },
        {
          label: 'ดอกเบี้ยรับจริง',
          data: labels.length ? interestData : [0],
          backgroundColor: dark ? 'rgba(52, 211, 153, 0.82)' : 'rgba(16, 185, 129, 0.8)',
          borderRadius: 4
        },
        {
          label: 'เงินต้นรับคืน',
          data: labels.length ? repaymentData : [0],
          backgroundColor: dark ? 'rgba(96, 165, 250, 0.82)' : 'rgba(59, 130, 246, 0.8)',
          borderRadius: 4
        }
      ]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      interaction: { mode: 'index', intersect: false },
      plugins: {
        legend: { position: 'bottom', labels: { color: tickColor, boxWidth: 12, font: { size: 11 } } },
        tooltip: {
          callbacks: {
            label: ctx => `${ctx.dataset.label}: ${fmtNum(ctx.parsed.y)} บาท`
          }
        }
      },
      scales: {
        x: { grid: { display: false }, ticks: { color: tickColor, font: { size: 11 } } },
        y: { beginAtZero: true, grid: { color: gridColor }, ticks: { color: tickColor, font: { size: 11 }, callback: v => fmtNum(v) } }
      }
    }
  });
}

function setDashboardLoading(loading) {
  const banner = document.getElementById('dashboardLoadingBanner');
  if (banner) banner.classList.toggle('hidden', !loading);
  if (loading && !appState.loadedOnce) {
    ['kpiBalance', 'kpiMonthlyInt', 'kpiReceivedInt', 'kpiActiveCount'].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.textContent = 'กำลังโหลด...';
    });
    const sub = document.getElementById('kpiReceivedSub');
    if (sub) sub.textContent = 'กำลังดึงข้อมูลจาก Google Sheets...';
    const loanBody = document.getElementById('loanTableBody');
    if (loanBody) {
      loanBody.innerHTML = '<tr><td colspan="8" class="p-6 text-center text-slate-500">กำลังโหลดข้อมูลสัญญา...</td></tr>';
    }
    const txBody = document.getElementById('txTableBody');
    if (txBody) {
      txBody.innerHTML = '<tr><td colspan="7" class="p-6 text-center text-slate-500">กำลังโหลดประวัติรายการ...</td></tr>';
    }
  }
}

async function loadDashboard() {
  const btn = document.getElementById('btnRefresh');
  btn.disabled = true;
  btn.textContent = 'กำลังโหลด...';
  setDashboardLoading(true);
  try {
    const res = await callAPI('getDashboard', {}, { method: 'GET' });
    renderAll(res.data);
  } catch (err) {
    Swal.fire({ icon: 'warning', title: 'แจ้งเตือน', text: err.message });
  } finally {
    setDashboardLoading(false);
    btn.disabled = false;
    btn.textContent = 'รีเฟรชข้อมูล';
  }
}

function populateLoanOwnerSelect() {
  const sel = document.getElementById('loanOwnerUserId');
  if (!sel || !isAdmin()) return;
  const currentVal = sel.value || (appState.user ? appState.user.id : '');
  sel.innerHTML = '';
  const users = appState.users || [];
  if (users.length === 0 && appState.user) {
    const opt = document.createElement('option');
    opt.value = appState.user.id;
    opt.textContent = `${appState.user.displayName || appState.user.username} (${appState.user.role})`;
    sel.appendChild(opt);
    return;
  }
  users.forEach(u => {
    const opt = document.createElement('option');
    opt.value = u.id;
    opt.textContent = `${u.displayName || u.username} (@${u.username} · ${u.role})`;
    if (u.id === currentVal) opt.selected = true;
    sel.appendChild(opt);
  });
}

async function loadUsers() {
  if (!isAdmin()) return;
  try {
    const res = await callAPI('getUsers', {}, { method: 'GET' });
    appState.users = res.data.users || [];
    renderAdminUsersTable();
    populateLoanOwnerSelect();
  } catch (err) {
    console.error('loadUsers error:', err);
  }
}

async function testGoogleSheetsConnection() {
  const badge = document.getElementById('adminConnBadge');
  const detail = document.getElementById('adminSheetDiagDetail');
  badge.className = 'px-2.5 py-1 rounded-full text-xs font-semibold bg-amber-100 text-amber-800';
  badge.textContent = 'กำลังทดสอบ...';

  try {
    const res = await callAPI('checkConnection', {}, { method: 'GET' });
    const d = res.data;
    badge.className = 'px-2.5 py-1 rounded-full text-xs font-semibold bg-emerald-100 text-emerald-800';
    badge.textContent = `เชื่อมต่อสำเร็จ (${d.latencyMs} ms)`;

    document.getElementById('adminSheetName').textContent = d.spreadsheetName;
    const s = d.sheets;
    detail.innerHTML = '';
    const line = document.createElement('div');
    line.className = 'text-emerald-700 font-medium';
    line.textContent = `Sheet ID: ${d.spreadsheetIdMasked} | แท็บ Loans (${s.Loans.exists ? s.Loans.rows + ' แถว' : 'ยังไม่พบ'}), Transactions (${s.Transactions.exists ? s.Transactions.rows + ' แถว' : 'ยังไม่พบ'}), Users (${s.Users.exists ? s.Users.rows + ' แถว' : 'ยังไม่พบ'})`;
    detail.appendChild(line);
  } catch (err) {
    badge.className = 'px-2.5 py-1 rounded-full text-xs font-semibold bg-rose-100 text-rose-800';
    badge.textContent = 'เชื่อมต่อไม่สำเร็จ';
    detail.textContent = err.message;
  }
}

async function toggleStatus(loanId, nextStatus) {
  const confirmRes = await Swal.fire({
    icon: 'question',
    title: 'ยืนยันการเปลี่ยนสถานะ?',
    text: `ต้องการเปลี่ยนสถานะสัญญา ${loanId} เป็น ${nextStatus === 'CLOSED' ? 'ปิดยอดแล้ว' : 'กำลังดำเนินการ'} หรือไม่`,
    showCancelButton: true,
    confirmButtonText: 'ยืนยัน',
    cancelButtonText: 'ยกเลิก'
  });
  if (!confirmRes.isConfirmed) return;

  try {
    const res = await callAPI('updateLoanStatus', { loanId, status: nextStatus });
    await Swal.fire({ icon: 'success', title: 'สำเร็จ', text: res.message });
    await loadDashboard();
  } catch (err) {
    Swal.fire({ icon: 'error', title: 'อัปเดตไม่สำเร็จ', text: err.message });
  }
}

function openLoanHistory(loanId, notice) {
  const loan = appState.loans.find(l => l.id === loanId);
  if (!loan) return;
  const schedule = loan.schedule || [];
  const txs = appState.transactions
    .filter(t => t.loanId === loanId)
    .slice()
    .sort((a, b) => {
      const ka = ymdKey(parseYmd(a.txDate) || { y: 0, m: 0, d: 0 });
      const kb = ymdKey(parseYmd(b.txDate) || { y: 0, m: 0, d: 0 });
      return kb - ka;
    });
  const repayments = txs.filter(t => t.txType === 'REPAYMENT')
    .sort((a, b) => ymdKey(parseYmd(a.txDate) || { y: 0, m: 0, d: 0 }) - ymdKey(parseYmd(b.txDate) || { y: 0, m: 0, d: 0 }));

  // ช่วงเงินต้น: จัดกลุ่มงวดที่ฐานเงินต้นเท่ากัน
  const segments = [];
  schedule.forEach(x => {
    const last = segments[segments.length - 1];
    if (last && last.base === x.principalBase) {
      last.to = x.period;
      last.count += 1;
      last.sum += x.interest;
    } else {
      segments.push({ base: x.principalBase, from: x.period, to: x.period, count: 1, sum: x.interest });
    }
  });

  const statusBadge = st => {
    const map = {
      PAID: ['bg-emerald-100 text-emerald-800', 'รับแล้ว'],
      PARTIAL: ['bg-amber-100 text-amber-800', 'รับบางส่วน'],
      UNPAID: ['bg-rose-100 text-rose-700', 'ยังไม่รับ']
    };
    const [c, t] = map[st] || map.UNPAID;
    return `<span class="px-2 py-0.5 rounded-full text-[11px] font-medium ${c}">${t}</span>`;
  };

  const stat = (label, value, cls) => `
    <div class="bg-slate-50 rounded-lg p-2">
      <div class="text-[11px] text-slate-500">${label}</div>
      <div class="font-bold ${cls || 'text-slate-800'}">${value}</div>
    </div>`;

  const segHtml = segments.length
    ? segments.map(g => `<tr>
        <td class="p-1.5">${escapeHtml(fmtPeriodTh(g.from))}${g.from !== g.to ? ' - ' + escapeHtml(fmtPeriodTh(g.to)) : ''}</td>
        <td class="p-1.5 text-right">${fmtNum(g.base)}</td>
        <td class="p-1.5 text-right">${fmtNum(g.base * loan.monthlyRate)}</td>
        <td class="p-1.5 text-center">${g.count}</td>
        <td class="p-1.5 text-right font-semibold">${fmtNum(g.sum)}</td></tr>`).join('')
    : '<tr><td colspan="5" class="p-3 text-center text-slate-400">ยังไม่มีงวดดอกเบี้ยที่ถึงกำหนด</td></tr>';

  const instHtml = schedule.length
    ? schedule.map(x => `<tr>
        <td class="p-1.5">${escapeHtml(fmtPeriodTh(x.period))}</td>
        <td class="p-1.5 whitespace-nowrap">${escapeHtml(fmtDateTh(x.dueDate))}</td>
        <td class="p-1.5 text-right">${fmtNum(x.principalBase)}</td>
        <td class="p-1.5 text-right">${fmtNum(x.interest)}</td>
        <td class="p-1.5 text-right">${fmtNum(x.received)}</td>
        <td class="p-1.5 text-center">${statusBadge(x.status)}</td>
        <td class="p-1.5 text-center whitespace-nowrap">${x.status !== 'PAID'
          ? `<label class="inline-flex items-center gap-1"><input type="checkbox" class="bulk-chk" data-period="${escapeHtml(x.period)}" />
              <input type="number" step="0.01" min="0.01" class="bulk-amt w-20 border rounded px-1 py-0.5 text-right" value="${Math.round((x.interest - x.received) * 100) / 100}" /></label>`
          : ''}</td></tr>`).join('')
    : '<tr><td colspan="7" class="p-3 text-center text-slate-400">ยังไม่มีงวดดอกเบี้ย</td></tr>';

  const txHtml = txs.length
    ? txs.map(t => `<tr>
        <td class="p-1.5 whitespace-nowrap">${escapeHtml(fmtDateTh(t.txDate))}</td>
        <td class="p-1.5 font-medium ${t.txType === 'REPAYMENT' ? 'text-blue-700' : 'text-emerald-700'}">${t.txType === 'REPAYMENT' ? 'คืนเงินต้น' : 'รับดอกเบี้ย'}</td>
        <td class="p-1.5">${escapeHtml(t.periodMonth ? fmtPeriodTh(t.periodMonth) : '-')}</td>
        <td class="p-1.5 text-right font-semibold">${fmtNum(t.amount)}</td>
        <td class="p-1.5 text-slate-500">${escapeHtml(t.note || '-')}</td>
        <td class="p-1.5 text-center whitespace-nowrap">
          <button type="button" data-edit-tx="${escapeHtml(t.id)}" class="text-[11px] px-1.5 py-0.5 mr-1 rounded border border-blue-200 text-blue-700 hover:bg-blue-50">แก้ไข</button>
          <button type="button" data-del-tx="${escapeHtml(t.id)}" class="text-[11px] px-1.5 py-0.5 rounded border border-rose-200 text-rose-600 hover:bg-rose-50">ลบ</button>
        </td></tr>`).join('')
    : `<tr><td colspan="6" class="p-3 text-center text-slate-400">ยังไม่มีรายการบันทึกรับดอกเบี้ย/คืนเงินต้นของสัญญานี้</td></tr>`;

  const th = 'p-1.5 font-medium';
  Swal.fire({
    title: escapeHtml(loan.contractName),
    width: 900,
    showConfirmButton: true,
    confirmButtonText: 'ปิด',
    html: `
      <div class="text-left text-xs space-y-4">
        ${notice ? `<div class="bg-emerald-50 border border-emerald-200 text-emerald-800 rounded px-3 py-2">${escapeHtml(notice)}</div>` : ''}
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="text-slate-500">${escapeHtml(loan.id)} ·${loan.debtorName ? ' ลูกหนี้: ' + escapeHtml(loan.debtorName) + ' ·' : ''} เริ่มสัญญา ${escapeHtml(fmtDateTh(loan.startDate))} · ครบกำหนดทุกวันที่ ${loan.dueDay} · ดอกเบี้ย ${(loan.monthlyRate * 100).toFixed(2)}%/เดือน · ${loan.status === 'CLOSED' ? 'ปิดยอดแล้ว' : 'กำลังดำเนินการ'}</div>
          <button id="btnPrintLoan" type="button" class="shrink-0 px-3 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-700 font-medium">พิมพ์ / บันทึก PDF</button>
        </div>
        <div class="grid grid-cols-2 md:grid-cols-4 gap-2">
          ${stat('เงินต้นเริ่มต้น', fmtNum(loan.principal))}
          ${stat('คืนเงินต้นแล้ว', fmtNum(loan.repaid), 'text-blue-700')}
          ${stat('เงินต้นคงเหลือ', fmtNum(loan.balance), 'text-blue-700')}
          ${stat('ดอกเบี้ย/เดือน (ปัจจุบัน)', fmtNum(loan.currentMonthlyInterest), 'text-emerald-700')}
          ${stat(`ดอกเบี้ยตามสัญญาสะสม (${loan.installmentCount} งวด)`, fmtNum(loan.interestAccrued), 'text-indigo-700')}
          ${stat('บันทึกรับจริง', fmtNum(loan.interestReceived), 'text-emerald-700')}
          ${stat('ค้างรับ', fmtNum(loan.interestOutstanding), loan.interestOutstanding > 0.005 ? 'text-rose-600' : 'text-slate-800')}
          ${stat('คืนเงินต้น (ครั้ง)', String(repayments.length))}
        </div>

        <div>
          <div class="font-bold text-slate-800 mb-1">ช่วงเงินต้น / อัตราดอกเบี้ยที่ปรับตามการคืนเงินต้น</div>
          <table class="w-full"><thead class="bg-slate-50 text-slate-600"><tr>
            <th class="${th}">ช่วงงวด</th><th class="${th} text-right">เงินต้นฐานคิด</th><th class="${th} text-right">ดอกเบี้ย/เดือน</th><th class="${th} text-center">จำนวนงวด</th><th class="${th} text-right">รวมดอกเบี้ย</th>
          </tr></thead><tbody class="divide-y">${segHtml}</tbody></table>
        </div>

        <div>
          <div class="font-bold text-slate-800 mb-1">ตารางงวดดอกเบี้ย <span class="font-normal text-slate-500">— ติ๊กหลายงวดแล้วบันทึกรับครั้งเดียวได้ (แก้ยอดรายงวดได้)</span></div>
          <div class="flex flex-wrap items-end gap-2 mb-2 p-2 bg-blue-50 rounded">
            <div>
              <label class="block text-[11px] text-slate-600 mb-0.5">วันที่รับเงิน</label>
              <select id="bulkDateMode" class="border rounded px-2 py-1 bg-white">
                <option value="due">ตามวันครบกำหนดของแต่ละงวด</option>
                <option value="same">ใช้วันเดียวกันทุกงวด</option>
              </select>
            </div>
            <div id="bulkDateWrap" class="hidden w-40">
              <label class="block text-[11px] text-slate-600 mb-0.5">วันที่ (วว/ดด/พ.ศ.)</label>
              <input id="bulkDate" type="text" class="w-full border rounded px-2 py-1 bg-white" />
            </div>
            <div class="grow min-w-[140px]">
              <label class="block text-[11px] text-slate-600 mb-0.5">หมายเหตุ (ถ้ามี)</label>
              <input id="bulkNote" type="text" class="w-full border rounded px-2 py-1 bg-white" />
            </div>
            <button id="btnBulkSave" type="button" disabled class="bg-blue-600 text-white px-3 py-1.5 rounded hover:bg-blue-700 disabled:opacity-50">บันทึกรับที่เลือก</button>
          </div>
          <div id="bulkMsg" class="hidden bg-rose-50 border border-rose-200 text-rose-700 rounded px-3 py-2 mb-2 font-medium"></div>
          <div class="max-h-60 overflow-y-auto border rounded">
            <table class="w-full"><thead class="bg-slate-50 text-slate-600 sticky top-0"><tr>
              <th class="${th}">งวด</th><th class="${th}">ครบกำหนด</th><th class="${th} text-right">เงินต้นฐานคิด</th><th class="${th} text-right">ดอกเบี้ย</th><th class="${th} text-right">รับแล้ว</th><th class="${th} text-center">สถานะ</th><th class="${th} text-center whitespace-nowrap"><label class="inline-flex items-center gap-1 cursor-pointer"><input type="checkbox" id="bulkAll" /> เลือกที่ยังไม่รับทั้งหมด</label></th>
            </tr></thead><tbody class="divide-y">${instHtml}</tbody></table>
          </div>
        </div>

        <div>
          <div class="font-bold text-slate-800 mb-1">ประวัติการรับดอกเบี้ยและคืนเงินต้น (${txs.length} รายการ)</div>
          <div class="max-h-72 overflow-y-auto border rounded">
            <table class="w-full"><thead class="bg-slate-50 text-slate-600 sticky top-0"><tr>
              <th class="${th}">วันที่</th><th class="${th}">ประเภท</th><th class="${th}">งวด</th><th class="${th} text-right">ยอดเงิน</th><th class="${th}">หมายเหตุ</th><th class="${th} text-center">จัดการ</th>
            </tr></thead><tbody class="divide-y">${txHtml}</tbody></table>
          </div>
        </div>
      </div>`,
    didOpen: (popup) => {
      const btnPrint = popup.querySelector('#btnPrintLoan');
      if (btnPrint) btnPrint.addEventListener('click', () => printLoanStatement(loan, txs));
      const rows = [...popup.querySelectorAll('.bulk-chk')];
      const btn = popup.querySelector('#btnBulkSave');
      const msg = popup.querySelector('#bulkMsg');
      const modeSel = popup.querySelector('#bulkDateMode');
      const allChk = popup.querySelector('#bulkAll');
      attachThaiDate(popup.querySelector('#bulkDate'));
      writeDateField('bulkDate', todayStr);

      const rowAmount = chk => Number(chk.closest('tr').querySelector('.bulk-amt').value) || 0;
      const refresh = () => {
        const sel = rows.filter(c => c.checked);
        const total = sel.reduce((sum, c) => sum + rowAmount(c), 0);
        btn.disabled = sel.length === 0;
        btn.textContent = sel.length
          ? `บันทึกรับที่เลือก ${sel.length} งวด (รวม ${fmtNum(total)} บาท)`
          : 'บันทึกรับที่เลือก';
      };

      rows.forEach(c => {
        c.addEventListener('change', refresh);
        c.closest('tr').querySelector('.bulk-amt').addEventListener('input', refresh);
      });
      if (allChk) {
        allChk.disabled = rows.length === 0;
        allChk.addEventListener('change', () => {
          rows.forEach(c => { c.checked = allChk.checked; });
          refresh();
        });
      }
      modeSel.addEventListener('change', () => {
        popup.querySelector('#bulkDateWrap').classList.toggle('hidden', modeSel.value !== 'same');
      });

      btn.addEventListener('click', async () => {
        msg.textContent = '';
        msg.classList.add('hidden');
        const sel = rows.filter(c => c.checked);
        if (!sel.length) return;
        const sameIso = readDateField('bulkDate');
        if (modeSel.value === 'same' && !sameIso) {
          msg.textContent = 'กรุณากรอกวันที่ให้ถูกต้อง เช่น 07/12/2568';
          msg.classList.remove('hidden');
          msg.scrollIntoView({ behavior: 'smooth', block: 'center' });
          return;
        }
        const note = popup.querySelector('#bulkNote').value.trim();
        const items = [];
        for (const c of sel) {
          const inst = schedule.find(x => x.period === c.dataset.period);
          const amount = rowAmount(c);
          if (!inst || amount <= 0) {
            msg.textContent = `ยอดเงินของงวด ${fmtPeriodTh(c.dataset.period)} ไม่ถูกต้อง`;
            msg.classList.remove('hidden');
            msg.scrollIntoView({ behavior: 'smooth', block: 'center' });
            return;
          }
          items.push({
            loanId: loan.id,
            amount,
            periodMonth: inst.period,
            txDate: modeSel.value === 'due' ? inst.dueDate : sameIso,
            note
          });
        }

        btn.disabled = true;
        btn.textContent = 'กำลังบันทึก...';
        let saved = 0;
        try {
          for (let i = 0; i < items.length; i += 100) {
            const chunk = items.slice(i, i + 100);
            await callAPI('addTransactionsBatch', { items: chunk });
            saved += chunk.length;
          }
        } catch (err) {
          const hint = String(err.message || '').includes('ไม่รองรับการทำงานนี้')
            ? ' (กรุณาวาง Code.gs ใหม่และกด Deploy New version ใน Apps Script)'
            : '';
          msg.textContent = `${saved ? `บันทึกสำเร็จแล้ว ${saved} งวด แต่` : ''}เกิดข้อผิดพลาด: ${err.message}${hint}`;
          msg.classList.remove('hidden');
          msg.scrollIntoView({ behavior: 'smooth', block: 'center' });
          btn.disabled = false;
          refresh();
          if (saved) loadDashboard();
          return;
        }
        await loadDashboard();
        openLoanHistory(loan.id, `บันทึกรับดอกเบี้ย ${saved} งวดเรียบร้อยแล้ว`);
      });

      popup.querySelectorAll('[data-edit-tx]').forEach(b => {
        b.addEventListener('click', async () => {
          const tx = txs.find(x => x.id === b.dataset.editTx);
          if (tx) await openEditTxModal(tx);
        });
      });
      popup.querySelectorAll('[data-del-tx]').forEach(b => {
        b.addEventListener('click', async () => {
          const tx = txs.find(x => x.id === b.dataset.delTx);
          if (tx) await deleteTransaction(tx);
        });
      });
    }
  });
}

function printLoanStatement(loan, txs) {
  const win = window.open('', '_blank', 'width=900,height=700');
  if (!win) {
    Swal.fire({ icon: 'warning', title: 'ไม่สามารถเปิดหน้าพิมพ์ได้', text: 'กรุณาอนุญาต Pop-up สำหรับเว็บไซต์นี้ แล้วลองใหม่อีกครั้ง' });
    return;
  }
  const statusLabel = loan.status === 'CLOSED' ? 'ปิดยอดแล้ว' : 'กำลังดำเนินการ';
  const schedRows = (loan.schedule || []).map(x => `
    <tr>
      <td>${escapeHtml(fmtPeriodTh(x.period))}</td>
      <td>${escapeHtml(fmtDateTh(x.dueDate))}</td>
      <td class="num">${fmtNum(x.principalBase)}</td>
      <td class="num">${fmtNum(x.interest)}</td>
      <td class="num">${fmtNum(x.received)}</td>
      <td class="ctr">${x.status === 'PAID' ? 'รับแล้ว' : x.status === 'PARTIAL' ? 'รับบางส่วน' : 'ยังไม่รับ'}</td>
    </tr>`).join('') || '<tr><td colspan="6" class="ctr muted">ไม่มีงวดดอกเบี้ย</td></tr>';

  const txRows = (txs || []).map(t => `
    <tr>
      <td>${escapeHtml(fmtDateTh(t.txDate))}</td>
      <td>${t.txType === 'REPAYMENT' ? 'คืนเงินต้น' : 'รับดอกเบี้ย'}</td>
      <td>${escapeHtml(t.periodMonth ? fmtPeriodTh(t.periodMonth) : '-')}</td>
      <td class="num">${fmtNum(t.amount)}</td>
      <td>${escapeHtml(t.note || '-')}</td>
    </tr>`).join('') || '<tr><td colspan="5" class="ctr muted">ไม่มีรายการบันทึก</td></tr>';

  const printedAt = new Date().toLocaleString('th-TH');
  win.document.write(`<!DOCTYPE html>
<html lang="th"><head><meta charset="UTF-8"><title>ใบสรุปสัญญา ${escapeHtml(loan.id)}</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Tahoma, sans-serif; color: #1e293b; margin: 24px; font-size: 12px; }
  h1 { font-size: 18px; margin: 0 0 4px; }
  h2 { font-size: 13px; margin: 18px 0 6px; border-bottom: 1px solid #cbd5e1; padding-bottom: 4px; }
  .meta { color: #64748b; font-size: 11px; margin-bottom: 14px; }
  .grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 8px; margin-bottom: 12px; }
  .box { border: 1px solid #e2e8f0; border-radius: 6px; padding: 8px; }
  .box .lbl { font-size: 10px; color: #64748b; }
  .box .val { font-size: 14px; font-weight: 700; margin-top: 2px; }
  table { width: 100%; border-collapse: collapse; margin-top: 6px; }
  th, td { border: 1px solid #e2e8f0; padding: 5px 7px; text-align: left; }
  th { background: #f8fafc; font-weight: 600; font-size: 11px; }
  .num { text-align: right; white-space: nowrap; }
  .ctr { text-align: center; }
  .muted { color: #94a3b8; }
  .actions { margin-bottom: 14px; }
  @media print { .actions { display: none; } body { margin: 10px; } }
</style></head><body>
  <div class="actions"><button onclick="window.print()">พิมพ์ / บันทึกเป็น PDF</button> <button onclick="window.close()">ปิด</button></div>
  <h1>ใบสรุปยอดสัญญาเงินกู้: ${escapeHtml(loan.contractName)}</h1>
  <div class="meta">รหัส: ${escapeHtml(loan.id)}${loan.debtorName ? ' · ลูกหนี้: ' + escapeHtml(loan.debtorName) : ''} · เริ่มสัญญา: ${escapeHtml(fmtDateTh(loan.startDate))} · ครบกำหนดทุกวันที่ ${loan.dueDay} · อัตราดอกเบี้ย: ${(loan.monthlyRate * 100).toFixed(2)}%/เดือน · สถานะ: ${statusLabel} · พิมพ์เมื่อ: ${escapeHtml(printedAt)}</div>
  <div class="grid">
    <div class="box"><div class="lbl">เงินต้นเริ่มต้น</div><div class="val">${fmtNum(loan.principal)}</div></div>
    <div class="box"><div class="lbl">คืนเงินต้นแล้ว</div><div class="val">${fmtNum(loan.repaid)}</div></div>
    <div class="box"><div class="lbl">เงินต้นคงเหลือ</div><div class="val">${fmtNum(loan.balance)}</div></div>
    <div class="box"><div class="lbl">ดอกเบี้ย/เดือน (ปัจจุบัน)</div><div class="val">${fmtNum(loan.currentMonthlyInterest)}</div></div>
    <div class="box"><div class="lbl">ดอกเบี้ยตามสัญญาสะสม</div><div class="val">${fmtNum(loan.interestAccrued)}</div></div>
    <div class="box"><div class="lbl">ดอกเบี้ยรับจริง</div><div class="val">${fmtNum(loan.interestReceived)}</div></div>
    <div class="box"><div class="lbl">ดอกเบี้ยค้างรับ</div><div class="val">${fmtNum(loan.interestOutstanding)}</div></div>
    <div class="box"><div class="lbl">จำนวนงวด</div><div class="val">${loan.installmentCount}</div></div>
  </div>
  <h2>ตารางงวดดอกเบี้ย</h2>
  <table><thead><tr><th>งวด</th><th>ครบกำหนด</th><th class="num">เงินต้นฐานคิด</th><th class="num">ดอกเบี้ย</th><th class="num">รับแล้ว</th><th class="ctr">สถานะ</th></tr></thead><tbody>${schedRows}</tbody></table>
  <h2>ประวัติการรับดอกเบี้ยและคืนเงินต้น</h2>
  <table><thead><tr><th>วันที่</th><th>ประเภท</th><th>งวด</th><th class="num">ยอดเงิน</th><th>หมายเหตุ</th></tr></thead><tbody>${txRows}</tbody></table>
</body></html>`);
  win.document.close();
  win.focus();
}

async function openEditTxModal(tx) {
  const { value: v } = await Swal.fire({
    title: `แก้ไขรายการ ${escapeHtml(tx.id)}`,
    html: `
      <div class="text-left space-y-3 text-sm">
        <div class="text-xs text-slate-500">สัญญา ${escapeHtml(tx.loanId)} — การแก้ไขยอดคืนเงินต้นหรือวันที่ จะคำนวณดอกเบี้ยและตารางสรุปใหม่อัตโนมัติ</div>
        <div>
          <label class="block text-xs font-medium mb-1">ประเภทรายการ</label>
          <select id="swalTxType" class="w-full border rounded-lg px-3 py-2">
            <option value="INTEREST" ${tx.txType === 'INTEREST' ? 'selected' : ''}>รับดอกเบี้ยรายเดือน</option>
            <option value="REPAYMENT" ${tx.txType === 'REPAYMENT' ? 'selected' : ''}>รับคืนเงินต้น</option>
          </select>
        </div>
        <div class="grid grid-cols-2 gap-3">
          <div>
            <label class="block text-xs font-medium mb-1">ยอดเงิน (บาท)</label>
            <input id="swalTxAmount" type="number" step="0.01" min="0.01" value="${escapeHtml(tx.amount)}" class="w-full border rounded-lg px-3 py-2" />
          </div>
          <div>
            <label class="block text-xs font-medium mb-1">วันที่</label>
            <input id="swalTxDate" type="text" value="${escapeHtml(isoToThaiInput(tx.txDate))}" class="w-full border rounded-lg px-3 py-2" />
          </div>
        </div>
        <div>
          <label class="block text-xs font-medium mb-1">งวดเดือน/ปี (เช่น 2569-12)</label>
          <input id="swalTxPeriod" type="text" value="${escapeHtml(tx.periodMonth)}" class="w-full border rounded-lg px-3 py-2" />
        </div>
        <div>
          <label class="block text-xs font-medium mb-1">หมายเหตุ</label>
          <input id="swalTxNote" type="text" value="${escapeHtml(stripTxNoteTags(tx.note))}" class="w-full border rounded-lg px-3 py-2" />
        </div>
      </div>`,
    showCancelButton: true,
    confirmButtonText: 'บันทึกการแก้ไข',
    cancelButtonText: 'ยกเลิก',
    didOpen: () => attachThaiDate(document.getElementById('swalTxDate')),
    preConfirm: () => {
      const amount = Number(document.getElementById('swalTxAmount').value);
      const txDate = readDateField('swalTxDate');
      if (!Number.isFinite(amount) || amount <= 0) {
        Swal.showValidationMessage('กรุณาระบุยอดเงินมากกว่า 0');
        return false;
      }
      if (!txDate) {
        Swal.showValidationMessage('กรุณาระบุวันที่ให้ถูกต้อง เช่น 07/12/2568');
        return false;
      }
      return {
        txId: tx.id,
        txType: document.getElementById('swalTxType').value,
        amount,
        txDate,
        periodMonth: document.getElementById('swalTxPeriod').value.trim(),
        note: document.getElementById('swalTxNote').value.trim()
      };
    }
  });
  if (!v) return;

  try {
    const res = await callAPI('updateTransaction', v);
    await Swal.fire({ icon: 'success', title: 'แก้ไขสำเร็จ', text: res.message });
    await loadDashboard();
  } catch (err) {
    Swal.fire({ icon: 'error', title: 'แก้ไขไม่สำเร็จ', text: err.message });
  }
}

async function deleteTransaction(tx) {
  const confirmRes = await Swal.fire({
    icon: 'warning',
    title: 'ยืนยันการลบรายการ?',
    text: `ต้องการลบรายการ ${tx.id} (${tx.txType === 'REPAYMENT' ? 'คืนเงินต้น' : 'รับดอกเบี้ย'} ${fmtNum(tx.amount)} บาท) หรือไม่`,
    showCancelButton: true,
    confirmButtonColor: '#e11d48',
    confirmButtonText: 'ลบรายการ',
    cancelButtonText: 'ยกเลิก'
  });
  if (!confirmRes.isConfirmed) return;

  try {
    const res = await callAPI('deleteTransaction', { txId: tx.id });
    await Swal.fire({ icon: 'success', title: 'ลบสำเร็จ', text: res.message });
    await loadDashboard();
  } catch (err) {
    Swal.fire({ icon: 'error', title: 'ลบไม่สำเร็จ', text: err.message });
  }
}

async function openAddUserModal() {
  const { value: formValues } = await Swal.fire({
    title: 'เพิ่มผู้ใช้งานใหม่',
    html: `
      <div class="text-left space-y-3 text-sm">
        <div>
          <label class="block text-xs font-medium mb-1">Username (ภาษาอังกฤษ/ตัวเลข 3-32 ตัว)</label>
          <input id="swalNewUsername" class="w-full border rounded-lg px-3 py-2" placeholder="เช่น staff01" />
        </div>
        <div>
          <label class="block text-xs font-medium mb-1">ชื่อที่แสดง (Display Name)</label>
          <input id="swalNewDisplayName" class="w-full border rounded-lg px-3 py-2" placeholder="เช่น พี่ปู / พนักงานบัญชี" />
        </div>
        <div>
          <label class="block text-xs font-medium mb-1">รหัสผ่าน (อย่างน้อย 8 ตัวอักษร)</label>
          <div class="relative">
            <input id="swalNewPassword" type="password" class="w-full border rounded-lg px-3 py-2 pr-14" />
            <button id="btnToggleNewUserPass" type="button" onclick="togglePasswordVisibility('swalNewPassword','btnToggleNewUserPass')"
                    class="absolute inset-y-0 right-0 px-3 text-xs font-medium text-slate-500 hover:text-slate-800">
              ดู
            </button>
          </div>
        </div>
        <div>
          <label class="block text-xs font-medium mb-1">สิทธิ์การใช้งาน (Role)</label>
          <select id="swalNewRole" class="w-full border rounded-lg px-3 py-2">
            <option value="USER" selected>USER (ผู้ใช้งานทั่วไป)</option>
            <option value="ADMIN">ADMIN (ผู้ดูแลระบบ)</option>
          </select>
        </div>
      </div>
    `,
    showCancelButton: true,
    confirmButtonText: 'สร้างผู้ใช้',
    cancelButtonText: 'ยกเลิก',
    preConfirm: () => {
      const username = document.getElementById('swalNewUsername').value.trim().toLowerCase();
      const displayName = document.getElementById('swalNewDisplayName').value.trim();
      const password = document.getElementById('swalNewPassword').value;
      const role = document.getElementById('swalNewRole').value;
      if (!/^[a-z0-9_.-]{3,32}$/.test(username)) {
        Swal.showValidationMessage('Username ต้องเป็นภาษาอังกฤษ/ตัวเลข 3-32 ตัวอักษร');
        return false;
      }
      if (password.length < 8) {
        Swal.showValidationMessage('รหัสผ่านต้องมีอย่างน้อย 8 ตัวอักษร');
        return false;
      }
      return { username, displayName, password, role };
    }
  });
  if (!formValues) return;

  try {
    const res = await callAPI('addUser', formValues);
    await Swal.fire({ icon: 'success', title: 'สำเร็จ', text: res.message });
    await loadUsers();
  } catch (err) {
    Swal.fire({ icon: 'error', title: 'เพิ่มผู้ใช้ไม่สำเร็จ', text: err.message });
  }
}

async function openEditUserModal(u) {
  const { value: formValues } = await Swal.fire({
    title: `แก้ไขผู้ใช้ ${escapeHtml(u.username)}`,
    html: `
      <div class="text-left space-y-3 text-sm">
        <div>
          <label class="block text-xs font-medium mb-1">ชื่อที่แสดง</label>
          <input id="swalEditDisplayName" class="w-full border rounded-lg px-3 py-2" value="${escapeHtml(u.displayName)}" />
        </div>
        <div>
          <label class="block text-xs font-medium mb-1">สิทธิ์ (Role)</label>
          <select id="swalEditRole" class="w-full border rounded-lg px-3 py-2">
            <option value="USER" ${u.role === 'USER' ? 'selected' : ''}>USER</option>
            <option value="ADMIN" ${u.role === 'ADMIN' ? 'selected' : ''}>ADMIN</option>
          </select>
        </div>
        <div>
          <label class="block text-xs font-medium mb-1">สถานะ</label>
          <select id="swalEditUserStatus" class="w-full border rounded-lg px-3 py-2">
            <option value="ACTIVE" ${u.status === 'ACTIVE' ? 'selected' : ''}>ACTIVE (ใช้งานอยู่)</option>
            <option value="DISABLED" ${u.status === 'DISABLED' ? 'selected' : ''}>DISABLED (ระงับการใช้งาน)</option>
          </select>
        </div>
      </div>
    `,
    showCancelButton: true,
    confirmButtonText: 'บันทึก',
    cancelButtonText: 'ยกเลิก',
    preConfirm: () => {
      const displayName = document.getElementById('swalEditDisplayName').value.trim();
      if (!displayName) {
        Swal.showValidationMessage('กรุณากรอกชื่อที่แสดง');
        return false;
      }
      return {
        userId: u.id,
        displayName,
        role: document.getElementById('swalEditRole').value,
        status: document.getElementById('swalEditUserStatus').value
      };
    }
  });
  if (!formValues) return;

  try {
    const res = await callAPI('updateUser', formValues);
    await Swal.fire({ icon: 'success', title: 'สำเร็จ', text: res.message });
    await loadUsers();
  } catch (err) {
    Swal.fire({ icon: 'error', title: 'อัปเดตไม่สำเร็จ', text: err.message });
  }
}

async function openResetPasswordModal(u) {
  const { value: newPassword } = await Swal.fire({
    title: `ตั้งรหัสผ่านใหม่ให้ ${escapeHtml(u.username)}`,
    input: 'password',
    inputPlaceholder: 'กรอกรหัสผ่านใหม่ (อย่างน้อย 8 ตัวอักษร)',
    inputValidator: val => (!val || val.length < 8) ? 'รหัสผ่านใหม่ต้องมีอย่างน้อย 8 ตัวอักษร' : undefined,
    showCancelButton: true,
    confirmButtonText: 'บันทึกรหัสผ่าน',
    cancelButtonText: 'ยกเลิก'
  });
  if (!newPassword) return;

  try {
    const res = await callAPI('resetUserPassword', { userId: u.id, newPassword });
    await Swal.fire({ icon: 'success', title: 'สำเร็จ', text: res.message });
  } catch (err) {
    Swal.fire({ icon: 'error', title: 'ตั้งรหัสผ่านไม่สำเร็จ', text: err.message });
  }
}

async function deleteUser(u) {
  const confirmRes = await Swal.fire({
    icon: 'warning',
    title: `ลบผู้ใช้ ${escapeHtml(u.username)}?`,
    text: 'ต้องการลบบัญชีผู้ใช้นี้ออกจากระบบหรือไม่',
    showCancelButton: true,
    confirmButtonColor: '#e11d48',
    confirmButtonText: 'ลบผู้ใช้',
    cancelButtonText: 'ยกเลิก'
  });
  if (!confirmRes.isConfirmed) return;

  try {
    const res = await callAPI('deleteUser', { userId: u.id });
    await Swal.fire({ icon: 'success', title: 'ลบสำเร็จ', text: res.message });
    await loadUsers();
  } catch (err) {
    Swal.fire({ icon: 'error', title: 'ลบไม่สำเร็จ', text: err.message });
  }
}

async function openEditLoanModal(loan) {
  const adminMode = isAdmin();
  const ownerOptionsHtml = (appState.users || []).map(u => {
    const label = `${escapeHtml(u.displayName || u.username)} (@${escapeHtml(u.username)} · ${escapeHtml(u.role)})`;
    return `<option value="${escapeHtml(u.id)}" ${loan.ownerUserId === u.id ? 'selected' : ''}>${label}</option>`;
  }).join('');
  const ownerFieldHtml = (adminMode && ownerOptionsHtml) ? `
        <div>
          <label class="block text-xs font-medium mb-1">เจ้าของสัญญา (เฉพาะ Admin)</label>
          <select id="swalOwnerUserId" class="w-full border rounded-lg px-3 py-2">
            <option value="" ${!loan.ownerUserId ? 'selected' : ''}>— ไม่ระบุ (เห็นเฉพาะ Admin) —</option>
            ${ownerOptionsHtml}
          </select>
        </div>` : '';

  const { value: formValues } = await Swal.fire({
    title: `แก้ไขสัญญา ${escapeHtml(loan.id)}`,
    html: `
      <div class="text-left space-y-3 text-sm">
        <div>
          <label class="block text-xs font-medium mb-1">ชื่อ/รายละเอียดสัญญา</label>
          <input id="swalContractName" class="w-full border rounded-lg px-3 py-2" value="${escapeHtml(loan.contractName)}" />
        </div>
        <div>
          <label class="block text-xs font-medium mb-1">ชื่อลูกหนี้ (หลายคนคั่นด้วย ,)</label>
          <input id="swalDebtor" class="w-full border rounded-lg px-3 py-2" value="${escapeHtml(loan.debtorName || '')}" />
        </div>
        ${ownerFieldHtml}
        <div class="grid grid-cols-2 gap-2">
          <div>
            <label class="block text-xs font-medium mb-1">เงินต้นเริ่มต้น (บาท)</label>
            <input id="swalPrincipal" type="number" min="1" class="w-full border rounded-lg px-3 py-2" value="${Number(loan.principal)}" />
          </div>
          <div>
            <label class="block text-xs font-medium mb-1">ดอกเบี้ย/เดือน (%)</label>
            <input id="swalRatePct" type="number" step="0.01" min="0.01" max="100" class="w-full border rounded-lg px-3 py-2" value="${(Number(loan.monthlyRate) * 100).toFixed(2)}" />
          </div>
        </div>
        <div class="grid grid-cols-2 gap-2">
          <div>
            <label class="block text-xs font-medium mb-1">วันครบกำหนด (1-31)</label>
            <input id="swalDueDay" type="number" min="1" max="31" class="w-full border rounded-lg px-3 py-2" value="${Number(loan.dueDay)}" />
          </div>
          <div>
            <label class="block text-xs font-medium mb-1">วันเริ่มสัญญา</label>
            <input id="swalStartDate" type="text" class="w-full border rounded-lg px-3 py-2" value="${escapeHtml(isoToThaiInput(loan.startDate))}" />
          </div>
        </div>
        <div>
          <label class="block text-xs font-medium mb-1">สถานะ</label>
          <select id="swalStatus" class="w-full border rounded-lg px-3 py-2">
            <option value="ACTIVE" ${loan.status === 'ACTIVE' ? 'selected' : ''}>ACTIVE (กำลังดำเนินการ)</option>
            <option value="CLOSED" ${loan.status === 'CLOSED' ? 'selected' : ''}>CLOSED (ปิดยอดแล้ว)</option>
          </select>
        </div>
      </div>
    `,
    focusConfirm: false,
    showCancelButton: true,
    confirmButtonText: 'บันทึกการแก้ไข',
    cancelButtonText: 'ยกเลิก',
    didOpen: () => attachThaiDate(document.getElementById('swalStartDate')),
    preConfirm: () => {
      const startDate = readDateField('swalStartDate');
      if (!startDate) {
        Swal.showValidationMessage('กรุณากรอกวันเริ่มสัญญาให้ถูกต้อง เช่น 07/09/2567');
        return false;
      }
      const data = {
        loanId: loan.id,
        debtorName: document.getElementById('swalDebtor').value.trim(),
        contractName: document.getElementById('swalContractName').value.trim(),
        principal: Number(document.getElementById('swalPrincipal').value),
        monthlyRate: Number(document.getElementById('swalRatePct').value) / 100,
        dueDay: Number(document.getElementById('swalDueDay').value),
        startDate,
        status: document.getElementById('swalStatus').value
      };
      const ownerEl = document.getElementById('swalOwnerUserId');
      if (ownerEl) data.ownerUserId = ownerEl.value;
      return data;
    }
  });

  if (!formValues) return;

  try {
    const res = await callAPI('updateLoan', formValues);
    await Swal.fire({ icon: 'success', title: 'อัปเดตสำเร็จ', text: res.message });
    await loadDashboard();
  } catch (err) {
    Swal.fire({ icon: 'error', title: 'อัปเดตไม่สำเร็จ', text: err.message });
  }
}

async function deleteLoan(loan) {
  const result = await Swal.fire({
    icon: 'warning',
    title: `ลบสัญญา ${escapeHtml(loan.id)}?`,
    text: `ต้องการลบ "${loan.contractName}" ออกจากฐานข้อมูลหรือไม่`,
    input: 'checkbox',
    inputPlaceholder: 'ลบประวัติธุรกรรมทั้งหมดของสัญญานี้ด้วย',
    showCancelButton: true,
    confirmButtonColor: '#e11d48',
    confirmButtonText: 'ยืนยันการลบ',
    cancelButtonText: 'ยกเลิก'
  });

  if (!result.isConfirmed) return;

  try {
    const res = await callAPI('deleteLoan', {
      loanId: loan.id,
      deleteTransactions: Boolean(result.value)
    });
    await Swal.fire({ icon: 'success', title: 'ลบสำเร็จ', text: res.message });
    await loadDashboard();
  } catch (err) {
    Swal.fire({ icon: 'error', title: 'ลบไม่สำเร็จ', text: err.message });
  }
}

async function initDatabase(seedDemo) {
  const confirmRes = await Swal.fire({
    icon: 'question',
    title: seedDemo ? 'นำเข้าข้อมูลเริ่มต้น 6 สัญญา?' : 'ตรวจสอบ / สร้างแท็บฐานข้อมูล?',
    text: seedDemo
      ? 'ระบบจะสร้างแท็บ Loans, Transactions, Users (ถ้ายังไม่มี) และเพิ่มสัญญา LN-001 ถึง LN-006 หากแท็บ Loans ยังว่างอยู่'
      : 'ระบบจะสร้างแท็บ Loans, Transactions และ Users พร้อมหัวคอลัมน์ให้อัตโนมัติ',
    showCancelButton: true,
    confirmButtonText: 'ดำเนินการ',
    cancelButtonText: 'ยกเลิก'
  });
  if (!confirmRes.isConfirmed) return;

  try {
    const res = await callAPI('initDatabase', { seedDemo });
    await Swal.fire({ icon: 'success', title: 'สำเร็จ', text: res.message });
    await loadDashboard();
    await loadUsers();
  } catch (err) {
    Swal.fire({ icon: 'error', title: 'ดำเนินการไม่สำเร็จ', text: err.message });
  }
}

function downloadCsv(filename, headers, rows) {
  const escapeCsv = val => {
    let s = String(val ?? '');
    if (typeof val !== 'number' && /^[=+\-@\t\r]/.test(s)) {
      s = "'" + s;
    }
    return `"${s.replace(/"/g, '""')}"`;
  };
  const lines = [
    headers.map(escapeCsv).join(','),
    ...rows.map(r => r.map(escapeCsv).join(','))
  ];
  const blob = new Blob(['\uFEFF' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

// ==================== EVENT LISTENERS ====================

document.getElementById('loginEnvSelect').addEventListener('change', (e) => {
  const env = e.target.value;
  document.getElementById('setupEnvLabel').textContent = env.toUpperCase();
  document.getElementById('setupGasUrl').value = getGasUrl(env);
});

document.getElementById('btnToggleLoginPass').addEventListener('click', () => {
  togglePasswordVisibility('loginPassword', 'btnToggleLoginPass');
});

document.getElementById('btnToggleSetup').addEventListener('click', () => {
  document.getElementById('firstTimeSetupBox').classList.toggle('hidden');
});

document.getElementById('btnSaveSetupUrl').addEventListener('click', () => {
  const env = document.getElementById('loginEnvSelect').value;
  const url = document.getElementById('setupGasUrl').value.trim();
  if (!url.startsWith('https://')) {
    Swal.fire({ icon: 'warning', title: 'URL ไม่ถูกต้อง', text: 'กรุณากรอก URL ที่ขึ้นต้นด้วย https://' });
    return;
  }
  localStorage.setItem(`gas_url_${env}`, url);
  Swal.fire({ icon: 'success', title: 'บันทึก URL แล้ว', text: `บันทึก Web App URL สำหรับ ${env.toUpperCase()} เรียบร้อย` });
});

document.getElementById('loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = document.getElementById('btnLoginSubmit');
  btn.disabled = true;
  btn.textContent = 'กำลังเข้าสู่ระบบ...';

  const env = document.getElementById('loginEnvSelect').value === 'production' ? 'production' : 'uat';
  const username = document.getElementById('loginUsername').value.trim();
  const password = document.getElementById('loginPassword').value;

  try {
    const res = await callAPI('login', { username, password }, { env, skipAuth: true });
    saveSession(env, res.data.sessionToken, res.data.user);
    document.getElementById('loginPassword').value = '';
    applyRoleUI();
    await loadDashboard();
  } catch (err) {
    Swal.fire({ icon: 'error', title: 'เข้าสู่ระบบไม่สำเร็จ', text: err.message });
  } finally {
    btn.disabled = false;
    btn.textContent = 'เข้าสู่ระบบ';
  }
});

document.getElementById('btnLogout').addEventListener('click', async () => {
  try {
    if (appState.sessionToken) {
      await callAPI('logout', {});
    }
  } catch (_) {}
  clearSession();
  showLoginScreen();
});

document.getElementById('btnChangeMyPass').addEventListener('click', async () => {
  const { value: formValues } = await Swal.fire({
    title: 'เปลี่ยนรหัสผ่านของฉัน',
    html: `
      <div class="text-left space-y-3 text-sm">
        <div>
          <label class="block text-xs font-medium mb-1">รหัสผ่านเดิม</label>
          <div class="relative">
            <input id="swalOldPass" type="password" class="w-full border rounded-lg px-3 py-2 pr-14" />
            <button id="btnToggleOldPass" type="button" onclick="togglePasswordVisibility('swalOldPass','btnToggleOldPass')"
                    class="absolute inset-y-0 right-0 px-3 text-xs font-medium text-slate-500 hover:text-slate-800">
              ดู
            </button>
          </div>
        </div>
        <div>
          <label class="block text-xs font-medium mb-1">รหัสผ่านใหม่ (อย่างน้อย 8 ตัวอักษร)</label>
          <div class="relative">
            <input id="swalMyNewPass" type="password" class="w-full border rounded-lg px-3 py-2 pr-14" />
            <button id="btnToggleMyNewPass" type="button" onclick="togglePasswordVisibility('swalMyNewPass','btnToggleMyNewPass')"
                    class="absolute inset-y-0 right-0 px-3 text-xs font-medium text-slate-500 hover:text-slate-800">
              ดู
            </button>
          </div>
        </div>
      </div>
    `,
    showCancelButton: true,
    confirmButtonText: 'บันทึกรหัสผ่าน',
    cancelButtonText: 'ยกเลิก',
    preConfirm: () => {
      const oldPassword = document.getElementById('swalOldPass').value;
      const newPassword = document.getElementById('swalMyNewPass').value;
      if (!oldPassword) {
        Swal.showValidationMessage('กรุณากรอกรหัสผ่านเดิม');
        return false;
      }
      if (newPassword.length < 8) {
        Swal.showValidationMessage('รหัสผ่านใหม่ต้องมีอย่างน้อย 8 ตัวอักษร');
        return false;
      }
      return { oldPassword, newPassword };
    }
  });
  if (!formValues) return;

  try {
    const res = await callAPI('changeMyPassword', formValues);
    await Swal.fire({ icon: 'success', title: 'สำเร็จ', text: res.message });
  } catch (err) {
    Swal.fire({ icon: 'error', title: 'เปลี่ยนรหัสผ่านไม่สำเร็จ', text: err.message });
  }
});

document.getElementById('tabBtnDashboard').addEventListener('click', () => switchTab('dashboard'));
document.getElementById('tabBtnAdmin').addEventListener('click', () => switchTab('admin'));

document.getElementById('btnSaveGasUrls').addEventListener('click', () => {
  const uatUrl = document.getElementById('adminUrlUat').value.trim();
  const prodUrl = document.getElementById('adminUrlProd').value.trim();
  const token = document.getElementById('adminMasterToken').value.trim();

  if (uatUrl && !uatUrl.startsWith('https://')) {
    Swal.fire({ icon: 'warning', title: 'URL ของ UAT ไม่ถูกต้อง', text: 'กรุณากรอก URL ที่ขึ้นต้นด้วย https://' });
    return;
  }
  if (prodUrl && !prodUrl.startsWith('https://')) {
    Swal.fire({ icon: 'warning', title: 'URL ของ Production ไม่ถูกต้อง', text: 'กรุณากรอก URL ที่ขึ้นต้นด้วย https://' });
    return;
  }
  if (uatUrl) localStorage.setItem('gas_url_uat', uatUrl);
  if (prodUrl) localStorage.setItem('gas_url_production', prodUrl);
  if (token) sessionStorage.setItem(`api_token_${getActiveEnv()}`, token);

  Swal.fire({ icon: 'success', title: 'บันทึกการตั้งค่าแล้ว', text: 'อัปเดต URL การเชื่อมต่อ Google Apps Script เรียบร้อย' });
});

document.getElementById('btnTestSheetConn').addEventListener('click', testGoogleSheetsConnection);
document.getElementById('btnAddUserModal').addEventListener('click', openAddUserModal);

document.getElementById('txLoanId').addEventListener('change', () => {
  suggestTxAmount();
  const sync = document.getElementById('syncFilterLoan');
  if (sync && sync.checked) {
    document.getElementById('filterTxLoan').value = document.getElementById('txLoanId').value || 'ALL';
    renderTransactionTable();
  }
});
const txShowClosedEl = document.getElementById('txShowClosedLoans');
if (txShowClosedEl) txShowClosedEl.addEventListener('change', populateTxLoanSelect);
document.getElementById('txType').addEventListener('change', suggestTxAmount);
document.getElementById('txDate').addEventListener('change', () => {
  if (document.getElementById('txType').value === 'REPAYMENT') {
    document.getElementById('txPeriod').value = periodFromDate(readDateField('txDate') || todayStr);
  }
  updateTxPreview();
});
document.getElementById('txAmount').addEventListener('input', updateTxPreview);
document.getElementById('txPeriod').addEventListener('input', updateTxPreview);

document.getElementById('btnClearTxFilter').addEventListener('click', () => {
  appState.txPage = 1;
  const sync = document.getElementById('syncFilterLoan');
  if (sync) sync.checked = false;
  document.getElementById('filterTxLoan').value = 'ALL';
  document.getElementById('filterTxType').value = 'ALL';
  document.getElementById('filterTxSearch').value = '';
  renderTransactionTable();
});

document.getElementById('filterLoanStatus').addEventListener('change', renderLoanTable);
const filterLoanSearchEl = document.getElementById('filterLoanSearch');
if (filterLoanSearchEl) filterLoanSearchEl.addEventListener('input', renderLoanTable);
const sortLoanByEl = document.getElementById('sortLoanBy');
if (sortLoanByEl) sortLoanByEl.addEventListener('change', renderLoanTable);
const chartRangeEl = document.getElementById('chartRange');
if (chartRangeEl) chartRangeEl.addEventListener('change', renderMonthlyChart);

document.getElementById('filterTxLoan').addEventListener('change', () => { appState.txPage = 1; renderTransactionTable(); });
document.getElementById('syncFilterLoan').addEventListener('change', (e) => {
  appState.txPage = 1;
  document.getElementById('filterTxLoan').value = e.target.checked ? (document.getElementById('txLoanId').value || 'ALL') : 'ALL';
  renderTransactionTable();
});
document.getElementById('filterTxType').addEventListener('change', () => { appState.txPage = 1; renderTransactionTable(); });
document.getElementById('filterTxSearch').addEventListener('input', () => { appState.txPage = 1; renderTransactionTable(); });
document.getElementById('txPageSize').addEventListener('change', () => { appState.txPage = 1; renderTransactionTable(); });

document.getElementById('btnInitSchema').addEventListener('click', () => initDatabase(false));
document.getElementById('btnSeedDemo').addEventListener('click', () => initDatabase(true));

function exportLoansCsv() {
  downloadCsv(
    `loans_${getActiveEnv()}_${todayStr}.csv`,
    ['ID', 'ContractName', 'DebtorName', 'Principal', 'MonthlyRate', 'DueDay', 'StartDate', 'Repaid', 'Balance', 'MonthlyInterest', 'InterestAccrued', 'InterestReceived', 'InterestOutstanding', 'InstallmentCount', 'Status'],
    appState.loans.map(l => [l.id, l.contractName, l.debtorName, l.principal, l.monthlyRate, l.dueDay, l.startDate, l.repaid, l.balance, l.currentMonthlyInterest, l.interestAccrued, l.interestReceived, l.interestOutstanding, l.installmentCount, l.status])
  );
}

function exportTxsCsv() {
  downloadCsv(
    `transactions_${getActiveEnv()}_${todayStr}.csv`,
    ['ID', 'LoanID', 'TxType', 'TxDate', 'PeriodMonth', 'Amount', 'Note'],
    appState.transactions.map(t => [t.id, t.loanId, t.txType, t.txDate, t.periodMonth, t.amount, t.note])
  );
}

document.getElementById('btnExportLoans').addEventListener('click', exportLoansCsv);
document.getElementById('btnExportTxs').addEventListener('click', exportTxsCsv);
const btnUserExportLoans = document.getElementById('btnUserExportLoans');
if (btnUserExportLoans) btnUserExportLoans.addEventListener('click', exportLoansCsv);
const btnUserExportTxs = document.getElementById('btnUserExportTxs');
if (btnUserExportTxs) btnUserExportTxs.addEventListener('click', exportTxsCsv);

async function loadAuditLogs() {
  if (!isAdmin()) return;
  const tbody = document.getElementById('auditLogTableBody');
  const btn = document.getElementById('btnLoadAuditLogs');
  if (!tbody) return;
  if (btn) { btn.disabled = true; btn.textContent = 'กำลังโหลด...'; }
  try {
    const res = await callAPI('getAuditLogs', {}, { method: 'GET' });
    const logs = (res.data && res.data.logs) || [];
    tbody.innerHTML = '';
    if (!logs.length) {
      tbody.innerHTML = '<tr><td colspan="6" class="p-6 text-center text-slate-400">ยังไม่มีประวัติการใช้งาน</td></tr>';
      return;
    }
    logs.forEach(log => {
      const tr = document.createElement('tr');
      const cells = [
        { text: log.timestamp, cls: 'p-3 whitespace-nowrap font-mono text-[11px] text-slate-600' },
        { text: log.username || log.userId, cls: 'p-3 whitespace-nowrap font-medium' },
        { text: log.role, cls: 'p-3 whitespace-nowrap text-slate-500' },
        { text: log.action, cls: 'p-3 whitespace-nowrap font-mono text-indigo-700' },
        { text: log.targetId || '-', cls: 'p-3 whitespace-nowrap font-mono text-slate-600' },
        { text: log.detail || '-', cls: 'p-3 text-slate-700 min-w-[200px]' }
      ];
      cells.forEach(c => {
        const td = document.createElement('td');
        td.className = c.cls;
        td.textContent = c.text;
        tr.appendChild(td);
      });
      tbody.appendChild(tr);
    });
  } catch (err) {
    tbody.innerHTML = '';
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 6;
    td.className = 'p-6 text-center text-rose-600';
    td.textContent = `โหลดประวัติไม่สำเร็จ: ${err.message}`;
    tr.appendChild(td);
    tbody.appendChild(tr);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = 'โหลดประวัติล่าสุด'; }
  }
}

const btnLoadAuditLogs = document.getElementById('btnLoadAuditLogs');
if (btnLoadAuditLogs) btnLoadAuditLogs.addEventListener('click', loadAuditLogs);

document.getElementById('txForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = document.getElementById('btnTxSubmit');
  btn.disabled = true;
  btn.textContent = 'กำลังบันทึก...';
  try {
    const txDateIso = readDateField('txDate');
    if (!txDateIso) throw new Error('กรุณากรอกวันที่รับเงินให้ถูกต้อง เช่น 07/12/2568');
    const selectedLoanId = document.getElementById('txLoanId').value;
    if (!selectedLoanId) throw new Error('กรุณาเลือกสัญญาเงินกู้ (หรือติ๊ก "แสดงสัญญาที่ปิดยอดแล้ว")');
    const payload = {
      loanId: selectedLoanId,
      txType: document.getElementById('txType').value,
      amount: Number(document.getElementById('txAmount').value),
      txDate: txDateIso,
      periodMonth: document.getElementById('txPeriod').value.trim(),
      note: document.getElementById('txNote').value.trim(),
      refCode: document.getElementById('txNote').value.trim()
    };
    const res = await callAPI('addTransaction', payload);
    await Swal.fire({
      icon: 'success',
      title: 'บันทึกสำเร็จ',
      text: payload.txType === 'REPAYMENT'
        ? `${res.message} (ระบบคำนวณเงินต้นคงเหลือและดอกเบี้ยใหม่แล้ว)`
        : res.message
    });
    document.getElementById('txAmount').value = '';
    document.getElementById('txNote').value = '';
    await loadDashboard();
  } catch (err) {
    Swal.fire({ icon: 'error', title: 'บันทึกไม่สำเร็จ', text: err.message });
  } finally {
    btn.disabled = false;
    btn.textContent = 'บันทึกรายการรับเงิน';
  }
});

document.getElementById('loanForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = document.getElementById('btnLoanSubmit');
  btn.disabled = true;
  btn.textContent = 'กำลังสร้างสัญญา...';
  try {
    const loanStartIso = readDateField('loanStartDate');
    if (!loanStartIso) throw new Error('กรุณากรอกวันที่เริ่มสัญญาให้ถูกต้อง เช่น 07/09/2567');
    const payload = {
      contractName: document.getElementById('loanName').value.trim(),
      debtorName: document.getElementById('loanDebtor').value.trim(),
      principal: Number(document.getElementById('loanPrincipal').value),
      monthlyRate: Number(document.getElementById('loanRatePct').value) / 100,
      dueDay: Number(document.getElementById('loanDueDay').value),
      startDate: loanStartIso
    };
    if (isAdmin()) {
      const ownerEl = document.getElementById('loanOwnerUserId');
      if (ownerEl && ownerEl.value) payload.ownerUserId = ownerEl.value;
    }
    const res = await callAPI('addLoan', payload);
    await Swal.fire({ icon: 'success', title: 'สร้างสัญญาสำเร็จ', text: res.message });
    e.target.reset();
    document.getElementById('loanRatePct').value = 3;
    document.getElementById('loanDueDay').value = 25;
    populateLoanOwnerSelect();
    writeDateField('loanStartDate', todayStr);
    await loadDashboard();
  } catch (err) {
    Swal.fire({ icon: 'error', title: 'สร้างสัญญาไม่สำเร็จ', text: err.message });
  } finally {
    btn.disabled = false;
    btn.textContent = 'สร้างสัญญาใหม่';
  }
});

['btnThemeLogin', 'btnThemeHeader', 'btnThemeHeaderMobile'].forEach(id => {
  const el = document.getElementById(id);
  if (el) el.addEventListener('click', toggleTheme);
});
updateThemeButtons();

document.getElementById('btnRefresh').addEventListener('click', loadDashboard);

// เริ่มต้นตรวจสอบ Session เมื่อโหลดหน้า
if (restoreSession()) {
  applyRoleUI();
  loadDashboard();
} else {
  showLoginScreen();
}

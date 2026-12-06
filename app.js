let appState = {
  env: 'UAT',
  currentPeriod: '',
  serverTime: '-',
  schemaReady: false,
  loans: [],
  transactions: [],
  transactionsCount: 0
};

const now = new Date();
const todayStr = now.toISOString().slice(0, 10);
const defaultThaiPeriod = `${now.getFullYear() + 543}-${String(now.getMonth() + 1).padStart(2, '0')}`;

document.getElementById('txDate').value = todayStr;
document.getElementById('txPeriod').value = defaultThaiPeriod;
document.getElementById('loanStartDate').value = todayStr;

function getActiveEnv() {
  return document.getElementById('envSelect').value === 'production' ? 'production' : 'uat';
}

function getApiToken() {
  const env = getActiveEnv();
  const inputVal = document.getElementById('tokenInput').value.trim();
  if (inputVal) {
    sessionStorage.setItem(`api_token_${env}`, inputVal);
    return inputVal;
  }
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

function switchTab(tab) {
  const isDash = tab === 'dashboard';
  document.getElementById('panelDashboard').classList.toggle('hidden', !isDash);
  document.getElementById('panelAdmin').classList.toggle('hidden', isDash);

  const btnDash = document.getElementById('tabBtnDashboard');
  const btnAdmin = document.getElementById('tabBtnAdmin');

  if (isDash) {
    btnDash.className = 'px-4 py-2 text-sm font-semibold rounded-t-lg bg-white text-blue-700 border border-b-0 border-slate-200';
    btnAdmin.className = 'px-4 py-2 text-sm font-semibold rounded-t-lg text-slate-600 hover:text-slate-900 hover:bg-slate-200/60';
  } else {
    btnAdmin.className = 'px-4 py-2 text-sm font-semibold rounded-t-lg bg-white text-blue-700 border border-b-0 border-slate-200';
    btnDash.className = 'px-4 py-2 text-sm font-semibold rounded-t-lg text-slate-600 hover:text-slate-900 hover:bg-slate-200/60';
  }
}

async function callAPI(action, payload = {}, options = {}) {
  const env = getActiveEnv();
  const cfg = ENV_CONFIG[env];
  const token = getApiToken();

  if (!cfg || !cfg.url.startsWith('https://') || cfg.url.includes('REPLACE_WITH_')) {
    throw new Error(`กรุณาใส่ Web App URL ของโหมด ${env.toUpperCase()} ใน config.js ก่อนใช้งาน`);
  }
  if (!token) {
    throw new Error(`กรุณากรอก API Token ของโหมด ${env.toUpperCase()}`);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs || 15000);

  try {
    let res;
    if (options.method === 'GET') {
      const qs = new URLSearchParams({ action, env, token, ...payload });
      res = await fetch(`${cfg.url}?${qs.toString()}`, { method: 'GET', signal: controller.signal });
    } else {
      res = await fetch(cfg.url, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({ action, env, token, payload }),
        signal: controller.signal
      });
    }

    if (!res.ok) throw new Error(`เซิร์ฟเวอร์ตอบกลับผิดพลาด (HTTP ${res.status})`);

    let json;
    try {
      json = JSON.parse(await res.text());
    } catch (_) {
      throw new Error('ข้อมูลตอบกลับจากเซิร์ฟเวอร์ไม่ใช่ JSON ที่ถูกต้อง');
    }

    if (!json.ok) throw new Error(json.error || 'ไม่สามารถดำเนินการได้');
    return json;
  } catch (err) {
    if (err.name === 'AbortError') {
      throw new Error('การเชื่อมต่อหมดเวลา กรุณาลองใหม่อีกครั้ง');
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
  if (!loan) return;

  if (txType === 'INTEREST' && loan.currentMonthlyInterest > 0) {
    document.getElementById('txAmount').value = loan.currentMonthlyInterest;
  }
}

function renderDueAlerts() {
  const box = document.getElementById('dueAlertBox');
  const list = document.getElementById('dueAlertList');
  const periodSpan = document.getElementById('dueAlertPeriod');

  const currentPeriod = appState.currentPeriod || defaultThaiPeriod;
  periodSpan.textContent = currentPeriod;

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
    card.className = 'bg-white border border-amber-200 rounded-lg p-3 flex items-center justify-between gap-3';

    const info = document.createElement('div');
    const title = document.createElement('div');
    title.className = 'text-sm font-semibold text-slate-900';
    title.textContent = `${item.id} - ${item.contractName}`;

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
    btn.className = 'shrink-0 bg-blue-600 text-white text-xs px-3 py-1.5 rounded-lg hover:bg-blue-700';
    btn.textContent = 'บันทึกรับดอกเบี้ย';
    btn.addEventListener('click', () => {
      document.getElementById('txLoanId').value = item.id;
      document.getElementById('txType').value = 'INTEREST';
      document.getElementById('txAmount').value = item.currentMonthlyInterest;
      document.getElementById('txPeriod').value = currentPeriod;
      document.getElementById('txForm').scrollIntoView({ behavior: 'smooth', block: 'center' });
    });

    card.append(info, btn);
    list.appendChild(card);
  });
}

function renderLoanTable() {
  const statusFilter = document.getElementById('filterLoanStatus').value;
  const loans = appState.loans.filter(l => statusFilter === 'ALL' || l.status === statusFilter);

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
      { text: item.id, cls: 'p-3 font-mono text-xs text-slate-600' },
      { text: item.contractName, cls: 'p-3 font-medium' },
      { text: fmtNum(item.balance), cls: 'p-3 text-right' },
      { text: fmtNum(item.currentMonthlyInterest), cls: 'p-3 text-right' },
      { text: fmtNum(item.interestReceived), cls: 'p-3 text-right' },
      { text: `วันที่ ${item.dueDay}`, cls: 'p-3 text-center text-xs text-slate-600' }
    ];
    cells.forEach(c => {
      const td = document.createElement('td');
      td.className = c.cls;
      td.textContent = c.text;
      tr.appendChild(td);
    });

    const tdStatus = document.createElement('td');
    tdStatus.className = 'p-3 text-center';
    const badge = document.createElement('span');
    badge.className = `px-2.5 py-0.5 rounded-full text-xs font-medium ${isClosed ? 'bg-slate-200 text-slate-700' : 'bg-emerald-100 text-emerald-800'}`;
    badge.textContent = isClosed ? 'ปิดยอดแล้ว' : 'กำลังดำเนินการ';
    tdStatus.appendChild(badge);
    tr.appendChild(tdStatus);

    const tdAct = document.createElement('td');
    tdAct.className = 'p-3 text-center';
    const wrap = document.createElement('div');
    wrap.className = 'flex items-center justify-center gap-1.5';

    const btnHistory = document.createElement('button');
    btnHistory.type = 'button';
    btnHistory.className = 'text-xs px-2 py-1 rounded border border-blue-200 text-blue-700 hover:bg-blue-50';
    btnHistory.textContent = 'ดูประวัติ';
    btnHistory.addEventListener('click', () => {
      document.getElementById('filterTxLoan').value = item.id;
      renderTransactionTable();
      document.getElementById('txTableBody').scrollIntoView({ behavior: 'smooth', block: 'start' });
    });

    const btnStatus = document.createElement('button');
    btnStatus.type = 'button';
    btnStatus.className = 'text-xs px-2 py-1 rounded border hover:bg-slate-100';
    btnStatus.textContent = isClosed ? 'เปิดใหม่' : 'ปิดยอด';
    btnStatus.addEventListener('click', () => toggleStatus(item.id, isClosed ? 'ACTIVE' : 'CLOSED'));

    wrap.append(btnHistory, btnStatus);
    tdAct.appendChild(wrap);
    tr.appendChild(tdAct);

    loanBody.appendChild(tr);
  });
}

function renderTransactionTable() {
  const loanFilter = document.getElementById('filterTxLoan').value;
  const typeFilter = document.getElementById('filterTxType').value;
  const search = document.getElementById('filterTxSearch').value.trim().toLowerCase();

  const txs = appState.transactions.filter(t => {
    if (loanFilter !== 'ALL' && t.loanId !== loanFilter) return false;
    if (typeFilter !== 'ALL' && t.txType !== typeFilter) return false;
    if (search) {
      const hay = `${t.loanId} ${t.periodMonth} ${t.note} ${t.txDate}`.toLowerCase();
      if (!hay.includes(search)) return false;
    }
    return true;
  });

  const txBody = document.getElementById('txTableBody');
  txBody.innerHTML = '';

  if (txs.length === 0) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 7;
    td.className = 'p-6 text-center text-slate-400';
    td.textContent = 'ไม่พบประวัติรายการตามเงื่อนไขที่เลือก';
    tr.appendChild(td);
    txBody.appendChild(tr);
    return;
  }

  txs.forEach(t => {
    const tr = document.createElement('tr');
    const typeLabel = t.txType === 'REPAYMENT' ? 'คืนเงินต้น' : 'รับดอกเบี้ย';
    [
      { text: t.txDate, cls: 'p-3 whitespace-nowrap' },
      { text: t.loanId, cls: 'p-3 font-mono text-xs' },
      { text: typeLabel, cls: `p-3 font-medium ${t.txType === 'REPAYMENT' ? 'text-blue-700' : 'text-emerald-700'}` },
      { text: t.periodMonth || '-', cls: 'p-3' },
      { text: fmtNum(t.amount), cls: 'p-3 text-right font-semibold' },
      { text: t.note || '-', cls: 'p-3 text-slate-500' }
    ].forEach(c => {
      const td = document.createElement('td');
      td.className = c.cls;
      td.textContent = c.text;
      tr.appendChild(td);
    });

    const tdAct = document.createElement('td');
    tdAct.className = 'p-3 text-center';
    const btnDel = document.createElement('button');
    btnDel.type = 'button';
    btnDel.className = 'text-xs px-2 py-1 rounded border border-rose-200 text-rose-600 hover:bg-rose-50';
    btnDel.textContent = 'ลบ';
    btnDel.addEventListener('click', () => deleteTransaction(t));
    tdAct.appendChild(btnDel);
    tr.appendChild(tdAct);

    txBody.appendChild(tr);
  });
}

function renderAdminPanel() {
  document.getElementById('adminEnvTag').textContent = appState.env || '-';
  document.getElementById('adminSchemaStatus').textContent = appState.schemaReady ? 'พร้อมใช้งาน (Loans & Transactions)' : 'ยังไม่พบแท็บฐานข้อมูล';
  document.getElementById('adminCounts').textContent = `${appState.loans.length} สัญญา / ${appState.transactionsCount} รายการ`;
  document.getElementById('adminServerTime').textContent = appState.serverTime || '-';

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
      { text: item.id, cls: 'p-3 font-mono text-xs text-slate-600' },
      { text: item.contractName, cls: 'p-3 font-medium' },
      { text: fmtNum(item.principal), cls: 'p-3 text-right' },
      { text: `${(item.monthlyRate * 100).toFixed(2)}%`, cls: 'p-3 text-right' },
      { text: `ทุกวันที่ ${item.dueDay}`, cls: 'p-3 text-center text-xs' },
      { text: item.startDate || '-', cls: 'p-3 text-center text-xs whitespace-nowrap' }
    ].forEach(c => {
      const td = document.createElement('td');
      td.className = c.cls;
      td.textContent = c.text;
      tr.appendChild(td);
    });

    const tdStatus = document.createElement('td');
    tdStatus.className = 'p-3 text-center';
    const badge = document.createElement('span');
    badge.className = `px-2.5 py-0.5 rounded-full text-xs font-medium ${isClosed ? 'bg-slate-200 text-slate-700' : 'bg-emerald-100 text-emerald-800'}`;
    badge.textContent = isClosed ? 'CLOSED' : 'ACTIVE';
    tdStatus.appendChild(badge);
    tr.appendChild(tdStatus);

    const tdAct = document.createElement('td');
    tdAct.className = 'p-3 text-center';
    const wrap = document.createElement('div');
    wrap.className = 'flex items-center justify-center gap-1.5';

    const btnEdit = document.createElement('button');
    btnEdit.type = 'button';
    btnEdit.className = 'text-xs px-2.5 py-1 rounded border border-slate-300 hover:bg-slate-100';
    btnEdit.textContent = 'แก้ไข';
    btnEdit.addEventListener('click', () => openEditLoanModal(item));

    const btnDel = document.createElement('button');
    btnDel.type = 'button';
    btnDel.className = 'text-xs px-2.5 py-1 rounded border border-rose-200 text-rose-600 hover:bg-rose-50';
    btnDel.textContent = 'ลบ';
    btnDel.addEventListener('click', () => deleteLoan(item));

    wrap.append(btnEdit, btnDel);
    tdAct.appendChild(wrap);
    tr.appendChild(tdAct);

    adminBody.appendChild(tr);
  });
}

function renderAll(data) {
  appState = {
    env: data.env || getActiveEnv().toUpperCase(),
    currentPeriod: data.currentPeriod || defaultThaiPeriod,
    serverTime: data.serverTime || '-',
    schemaReady: Boolean(data.schemaReady),
    loans: data.loans || [],
    transactions: data.recentTransactions || [],
    transactionsCount: data.transactionsCount ?? (data.recentTransactions || []).length
  };

  const loans = appState.loans;
  const totalBal = loans.reduce((s, x) => s + Number(x.balance || 0), 0);
  const totalMonthInt = loans.reduce((s, x) => s + Number(x.currentMonthlyInterest || 0), 0);
  const totalRecInt = loans.reduce((s, x) => s + Number(x.interestReceived || 0), 0);
  const activeCount = loans.filter(x => x.status === 'ACTIVE').length;

  document.getElementById('kpiBalance').textContent = `${fmtNum(totalBal)} บาท`;
  document.getElementById('kpiMonthlyInt').textContent = `${fmtNum(totalMonthInt)} บาท`;
  document.getElementById('kpiReceivedInt').textContent = `${fmtNum(totalRecInt)} บาท`;
  document.getElementById('kpiActiveCount').textContent = `${activeCount} สัญญา`;

  // เติม Dropdown สัญญาในฟอร์ม และตัวกรองประวัติ
  const select = document.getElementById('txLoanId');
  const filterSelect = document.getElementById('filterTxLoan');
  const prevFilter = filterSelect.value;

  select.innerHTML = '';
  filterSelect.innerHTML = '<option value="ALL">ทุกสัญญา</option>';

  loans.forEach(item => {
    const opt = document.createElement('option');
    opt.value = item.id;
    opt.textContent = `${item.id} - ${item.contractName} (คงเหลือ ${fmtNum(item.balance)} บ.)`;
    select.appendChild(opt);

    const fOpt = document.createElement('option');
    fOpt.value = item.id;
    fOpt.textContent = `${item.id} - ${item.contractName}`;
    filterSelect.appendChild(fOpt);
  });

  if ([...filterSelect.options].some(o => o.value === prevFilter)) {
    filterSelect.value = prevFilter;
  }

  renderDueAlerts();
  renderLoanTable();
  renderTransactionTable();
  renderAdminPanel();
  suggestTxAmount();
}

async function loadDashboard() {
  const btn = document.getElementById('btnRefresh');
  btn.disabled = true;
  btn.textContent = 'กำลังโหลด...';
  try {
    const res = await callAPI('getDashboard', {}, { method: 'GET' });
    renderAll(res.data);
  } catch (err) {
    Swal.fire({ icon: 'warning', title: 'แจ้งเตือน', text: escapeHtml(err.message) });
  } finally {
    btn.disabled = false;
    btn.textContent = 'เชื่อมต่อ / รีเฟรช';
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
    Swal.fire({ icon: 'error', title: 'อัปเดตไม่สำเร็จ', text: escapeHtml(err.message) });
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
    Swal.fire({ icon: 'error', title: 'ลบไม่สำเร็จ', text: escapeHtml(err.message) });
  }
}

async function openEditLoanModal(loan) {
  const { value: formValues } = await Swal.fire({
    title: `แก้ไขสัญญา ${escapeHtml(loan.id)}`,
    html: `
      <div class="text-left space-y-3 text-sm">
        <div>
          <label class="block text-xs font-medium mb-1">ชื่อ/รายละเอียดสัญญา</label>
          <input id="swalContractName" class="w-full border rounded-lg px-3 py-2" value="${escapeHtml(loan.contractName)}" />
        </div>
        <div class="grid grid-cols-2 gap-2">
          <div>
            <label class="block text-xs font-medium mb-1">เงินต้นเริ่มต้น (บาท)</label>
            <input id="swalPrincipal" type="number" min="1" class="w-full border rounded-lg px-3 py-2" value="${Number(loan.principal)}" />
          </div>
          <div>
            <label class="block text-xs font-medium mb-1">ดอกเบี้ย/เดือน (%)</label>
            <input id="swalRatePct" type="number" step="0.1" min="0.1" max="100" class="w-full border rounded-lg px-3 py-2" value="${(Number(loan.monthlyRate) * 100).toFixed(2)}" />
          </div>
        </div>
        <div class="grid grid-cols-2 gap-2">
          <div>
            <label class="block text-xs font-medium mb-1">วันครบกำหนด (1-31)</label>
            <input id="swalDueDay" type="number" min="1" max="31" class="w-full border rounded-lg px-3 py-2" value="${Number(loan.dueDay)}" />
          </div>
          <div>
            <label class="block text-xs font-medium mb-1">วันเริ่มสัญญา</label>
            <input id="swalStartDate" type="text" class="w-full border rounded-lg px-3 py-2" value="${escapeHtml(loan.startDate)}" />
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
    preConfirm: () => {
      return {
        loanId: loan.id,
        contractName: document.getElementById('swalContractName').value.trim(),
        principal: Number(document.getElementById('swalPrincipal').value),
        monthlyRate: Number(document.getElementById('swalRatePct').value) / 100,
        dueDay: Number(document.getElementById('swalDueDay').value),
        startDate: document.getElementById('swalStartDate').value.trim(),
        status: document.getElementById('swalStatus').value
      };
    }
  });

  if (!formValues) return;

  try {
    const res = await callAPI('updateLoan', formValues);
    await Swal.fire({ icon: 'success', title: 'อัปเดตสำเร็จ', text: res.message });
    await loadDashboard();
  } catch (err) {
    Swal.fire({ icon: 'error', title: 'อัปเดตไม่สำเร็จ', text: escapeHtml(err.message) });
  }
}

async function deleteLoan(loan) {
  const result = await Swal.fire({
    icon: 'warning',
    title: `ลบสัญญา ${loan.id}?`,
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
    Swal.fire({ icon: 'error', title: 'ลบไม่สำเร็จ', text: escapeHtml(err.message) });
  }
}

async function initDatabase(seedDemo) {
  const confirmRes = await Swal.fire({
    icon: 'question',
    title: seedDemo ? 'นำเข้าข้อมูลเริ่มต้น 6 สัญญา?' : 'ตรวจสอบ / สร้างแท็บฐานข้อมูล?',
    text: seedDemo
      ? 'ระบบจะสร้างแท็บ Loans & Transactions (ถ้ายังไม่มี) และเพิ่มสัญญา LN-001 ถึง LN-006 หากแท็บ Loans ยังว่างอยู่'
      : 'ระบบจะสร้างแท็บ Loans และ Transactions พร้อมหัวคอลัมน์ให้อัตโนมัติ',
    showCancelButton: true,
    confirmButtonText: 'ดำเนินการ',
    cancelButtonText: 'ยกเลิก'
  });
  if (!confirmRes.isConfirmed) return;

  try {
    const res = await callAPI('initDatabase', { seedDemo });
    await Swal.fire({ icon: 'success', title: 'สำเร็จ', text: res.message });
    await loadDashboard();
  } catch (err) {
    Swal.fire({ icon: 'error', title: 'ดำเนินการไม่สำเร็จ', text: escapeHtml(err.message) });
  }
}

function downloadCsv(filename, headers, rows) {
  const escapeCsv = val => `"${String(val ?? '').replace(/"/g, '""')}"`;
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

// Event Listeners
document.getElementById('tabBtnDashboard').addEventListener('click', () => switchTab('dashboard'));
document.getElementById('tabBtnAdmin').addEventListener('click', () => switchTab('admin'));

document.getElementById('txLoanId').addEventListener('change', suggestTxAmount);
document.getElementById('txType').addEventListener('change', suggestTxAmount);

document.getElementById('filterLoanStatus').addEventListener('change', renderLoanTable);
document.getElementById('filterTxLoan').addEventListener('change', renderTransactionTable);
document.getElementById('filterTxType').addEventListener('change', renderTransactionTable);
document.getElementById('filterTxSearch').addEventListener('input', renderTransactionTable);

document.getElementById('btnInitSchema').addEventListener('click', () => initDatabase(false));
document.getElementById('btnSeedDemo').addEventListener('click', () => initDatabase(true));

document.getElementById('btnExportLoans').addEventListener('click', () => {
  downloadCsv(
    `loans_${getActiveEnv()}_${todayStr}.csv`,
    ['ID', 'ContractName', 'Principal', 'MonthlyRate', 'DueDay', 'StartDate', 'Repaid', 'Balance', 'MonthlyInterest', 'InterestReceived', 'Status'],
    appState.loans.map(l => [l.id, l.contractName, l.principal, l.monthlyRate, l.dueDay, l.startDate, l.repaid, l.balance, l.currentMonthlyInterest, l.interestReceived, l.status])
  );
});

document.getElementById('btnExportTxs').addEventListener('click', () => {
  downloadCsv(
    `transactions_${getActiveEnv()}_${todayStr}.csv`,
    ['ID', 'LoanID', 'TxType', 'TxDate', 'PeriodMonth', 'Amount', 'Note'],
    appState.transactions.map(t => [t.id, t.loanId, t.txType, t.txDate, t.periodMonth, t.amount, t.note])
  );
});

document.getElementById('txForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = document.getElementById('btnTxSubmit');
  btn.disabled = true;
  btn.textContent = 'กำลังบันทึก...';
  try {
    const payload = {
      loanId: document.getElementById('txLoanId').value,
      txType: document.getElementById('txType').value,
      amount: Number(document.getElementById('txAmount').value),
      txDate: document.getElementById('txDate').value,
      periodMonth: document.getElementById('txPeriod').value.trim(),
      note: document.getElementById('txNote').value.trim(),
      refCode: document.getElementById('txNote').value.trim()
    };
    const res = await callAPI('addTransaction', payload);
    await Swal.fire({ icon: 'success', title: 'บันทึกสำเร็จ', text: res.message });
    document.getElementById('txAmount').value = '';
    document.getElementById('txNote').value = '';
    await loadDashboard();
  } catch (err) {
    Swal.fire({ icon: 'error', title: 'บันทึกไม่สำเร็จ', text: escapeHtml(err.message) });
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
    const payload = {
      contractName: document.getElementById('loanName').value.trim(),
      principal: Number(document.getElementById('loanPrincipal').value),
      monthlyRate: Number(document.getElementById('loanRatePct').value) / 100,
      dueDay: Number(document.getElementById('loanDueDay').value),
      startDate: document.getElementById('loanStartDate').value
    };
    const res = await callAPI('addLoan', payload);
    await Swal.fire({ icon: 'success', title: 'สร้างสัญญาสำเร็จ', text: res.message });
    e.target.reset();
    document.getElementById('loanRatePct').value = 3;
    document.getElementById('loanDueDay').value = 25;
    document.getElementById('loanStartDate').value = todayStr;
    await loadDashboard();
  } catch (err) {
    Swal.fire({ icon: 'error', title: 'สร้างสัญญาไม่สำเร็จ', text: escapeHtml(err.message) });
  } finally {
    btn.disabled = false;
    btn.textContent = 'สร้างสัญญาใหม่';
  }
});

document.getElementById('envSelect').addEventListener('change', () => {
  const env = getActiveEnv();
  document.getElementById('tokenInput').value = sessionStorage.getItem(`api_token_${env}`) || '';
});
document.getElementById('btnRefresh').addEventListener('click', loadDashboard);

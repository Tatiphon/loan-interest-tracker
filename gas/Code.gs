/**
 * ระบบหลังบ้านจัดการสัญญาเงินกู้และดอกเบี้ยรับ (Google Apps Script)
 * รองรับ:
 * - แยกสภาพแวดล้อม UAT / Production ผ่าน ScriptProperties
 * - ตรวจ API Token, ป้องกัน Formula Injection, SHA-256 RefHash, LockService
 * - CRUD สัญญาเงินกู้ (addLoan, updateLoan, deleteLoan, updateLoanStatus)
 * - CRUD ธุรกรรม (addTransaction, deleteTransaction)
 * - ระบบจัดการหลังบ้าน (initDatabase สำหรับสร้างชีตและนำเข้าข้อมูลตั้งต้น)
 */

const ALLOWED_GET_ACTIONS = ['getDashboard'];
const ALLOWED_POST_ACTIONS = [
  'addLoan',
  'updateLoan',
  'deleteLoan',
  'updateLoanStatus',
  'addTransaction',
  'deleteTransaction',
  'initDatabase'
];
const MAX_PAYLOAD_BYTES = 50000;

const LOAN_HEADERS = ['ID', 'ContractName', 'Principal', 'MonthlyRate', 'DueDay', 'StartDate', 'Status'];
const TX_HEADERS = ['ID', 'Env', 'LoanID', 'TxType', 'TxDate', 'PeriodMonth', 'Amount', 'Note', 'RefHash'];

function getEnvConfig_(envKey) {
  const env = String(envKey || 'uat').toLowerCase() === 'production' ? 'production' : 'uat';
  const props = PropertiesService.getScriptProperties();
  const sheetId = props.getProperty(env === 'production' ? 'SHEET_ID_PROD' : 'SHEET_ID_UAT');
  const apiToken = props.getProperty(env === 'production' ? 'API_TOKEN_PROD' : 'API_TOKEN_UAT');

  if (!sheetId || !apiToken) {
    const err = new Error('ยังไม่ได้ตั้งค่า Script Properties ของสภาพแวดล้อมนี้');
    err.code = 'ERR_CONFIG';
    throw err;
  }
  return { env, envTag: env === 'production' ? 'PROD' : 'UAT', sheetId, apiToken };
}

function verifyToken_(providedToken, expectedToken) {
  if (!providedToken || !expectedToken || String(providedToken) !== String(expectedToken)) {
    const err = new Error('รหัสยืนยันตัวตน (API Token) ไม่ถูกต้อง');
    err.code = 'UNAUTHORIZED';
    throw err;
  }
}

// ป้องกัน CSV/Formula Injection ก่อนบันทึกลง Google Sheets
function sanitizeCell_(val, maxLen) {
  if (val === null || val === undefined) return '';
  let str = String(val).trim();
  if (/^[=+\-@\t\r]/.test(str)) {
    str = "'" + str;
  }
  return str.slice(0, maxLen || 300);
}

// แฮชข้อมูลอ้างอิงที่อ่อนไหวด้วย SHA-256
function hashSensitive_(text) {
  if (!text) return '';
  const bytes = Utilities.computeDigest(
    Utilities.DigestAlgorithm.SHA_256,
    String(text),
    Utilities.Charset.UTF_8
  );
  return bytes.map(b => ('0' + ((b < 0 ? b + 256 : b).toString(16))).slice(-2)).join('');
}

function jsonResponse_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function formatDateCell_(val) {
  if (!val) return '';
  if (val instanceof Date) {
    return Utilities.formatDate(val, Session.getScriptTimeZone(), 'yyyy-MM-dd');
  }
  return String(val);
}

function validationError_(message) {
  const err = new Error(message);
  err.code = 'ERR_VALIDATION';
  return err;
}

function notFoundError_(message) {
  const err = new Error(message);
  err.code = 'ERR_NOT_FOUND';
  return err;
}

function doGet(e) {
  try {
    const params = (e && e.parameter) || {};
    const action = String(params.action || '');
    if (!ALLOWED_GET_ACTIONS.includes(action)) {
      return jsonResponse_({ ok: false, code: 'ERR_ACTION', error: 'ไม่รองรับคำสั่งที่ร้องขอ' });
    }

    const cfg = getEnvConfig_(params.env);
    verifyToken_(params.token, cfg.apiToken);

    const data = handleGetDashboard_(cfg.sheetId, cfg.envTag);
    return jsonResponse_({ ok: true, code: 'OK', data: data, message: 'ดึงข้อมูลสำเร็จ' });
  } catch (err) {
    console.error('doGet error:', err);
    return jsonResponse_({
      ok: false,
      code: err.code || 'ERR_SERVER',
      error: err.code === 'UNAUTHORIZED' || err.code === 'ERR_CONFIG'
        ? err.message
        : 'ไม่สามารถดึงข้อมูลได้ กรุณาลองใหม่อีกครั้ง'
    });
  }
}

function doPost(e) {
  const lock = LockService.getScriptLock();
  try {
    if (!e || !e.postData || !e.postData.contents) {
      return jsonResponse_({ ok: false, code: 'ERR_EMPTY', error: 'ไม่พบข้อมูลที่ส่งมา' });
    }
    if (e.postData.contents.length > MAX_PAYLOAD_BYTES) {
      return jsonResponse_({ ok: false, code: 'ERR_SIZE', error: 'ขนาดข้อมูลเกินขีดจำกัดที่กำหนด' });
    }

    const body = JSON.parse(e.postData.contents);
    const action = String(body.action || '');
    if (!ALLOWED_POST_ACTIONS.includes(action)) {
      return jsonResponse_({ ok: false, code: 'ERR_ACTION', error: 'ไม่รองรับการทำงานนี้' });
    }

    const cfg = getEnvConfig_(body.env);
    verifyToken_(body.token, cfg.apiToken);

    if (!lock.tryLock(10000)) {
      return jsonResponse_({ ok: false, code: 'ERR_BUSY', error: 'ระบบกำลังบันทึกรายการอื่นอยู่ กรุณาลองใหม่' });
    }

    let result;
    let message = 'บันทึกข้อมูลเรียบร้อยแล้ว';
    const payload = body.payload || {};

    switch (action) {
      case 'addLoan':
        result = handleAddLoan_(cfg.sheetId, payload);
        message = 'สร้างสัญญาเงินกู้เรียบร้อยแล้ว';
        break;
      case 'updateLoan':
        result = handleUpdateLoan_(cfg.sheetId, payload);
        message = 'อัปเดตข้อมูลสัญญาเรียบร้อยแล้ว';
        break;
      case 'deleteLoan':
        result = handleDeleteLoan_(cfg.sheetId, cfg.envTag, payload);
        message = 'ลบสัญญาเรียบร้อยแล้ว';
        break;
      case 'updateLoanStatus':
        result = handleUpdateLoanStatus_(cfg.sheetId, payload);
        message = 'เปลี่ยนสถานะสัญญาเรียบร้อยแล้ว';
        break;
      case 'addTransaction':
        result = handleAddTransaction_(cfg.sheetId, cfg.envTag, payload);
        message = 'บันทึกรายการรับเงินเรียบร้อยแล้ว';
        break;
      case 'deleteTransaction':
        result = handleDeleteTransaction_(cfg.sheetId, cfg.envTag, payload);
        message = 'ลบรายการธุรกรรมเรียบร้อยแล้ว';
        break;
      case 'initDatabase':
        result = handleInitDatabase_(cfg.sheetId, cfg.envTag, payload);
        message = result.seeded
          ? 'ตั้งค่าฐานข้อมูลและนำเข้าข้อมูลเริ่มต้นเรียบร้อยแล้ว'
          : 'ตรวจสอบและเตรียมโครงสร้างฐานข้อมูลเรียบร้อยแล้ว';
        break;
    }

    return jsonResponse_({ ok: true, code: 'OK', data: result, message });
  } catch (err) {
    console.error('doPost error:', err);
    const safeCodes = ['UNAUTHORIZED', 'ERR_CONFIG', 'ERR_VALIDATION', 'ERR_NOT_FOUND'];
    return jsonResponse_({
      ok: false,
      code: err.code || 'ERR_REQUEST',
      error: safeCodes.includes(err.code) ? err.message : 'เกิดข้อผิดพลาดในการบันทึกข้อมูล'
    });
  } finally {
    try { lock.releaseLock(); } catch (_) {}
  }
}

function getCurrentThaiPeriod_() {
  const now = new Date();
  const tz = Session.getScriptTimeZone();
  const yearCE = Number(Utilities.formatDate(now, tz, 'yyyy'));
  const month = Utilities.formatDate(now, tz, 'MM');
  return `${yearCE + 543}-${month}`;
}

function handleGetDashboard_(sheetId, envTag) {
  const ss = SpreadsheetApp.openById(sheetId);
  const loansSheet = ss.getSheetByName('Loans');
  const txSheet = ss.getSheetByName('Transactions');

  const loanRows = loansSheet && loansSheet.getLastRow() > 1
    ? loansSheet.getRange(2, 1, loansSheet.getLastRow() - 1, 7).getValues()
    : [];
  const txRows = txSheet && txSheet.getLastRow() > 1
    ? txSheet.getRange(2, 1, txSheet.getLastRow() - 1, 9).getValues()
    : [];

  // กรองธุรกรรมเฉพาะสภาพแวดล้อมที่เลือก
  const envTxs = txRows.filter(r => String(r[1]).toUpperCase() === envTag);
  const currentPeriod = getCurrentThaiPeriod_();

  const loans = loanRows.map(r => {
    const id = String(r[0]);
    const principal = Number(r[2]) || 0;
    const monthlyRate = Number(r[3]) || 0;
    const dueDay = Number(r[4]) || 1;
    const repaid = envTxs
      .filter(t => String(t[2]) === id && String(t[3]).toUpperCase() === 'REPAYMENT')
      .reduce((sum, t) => sum + (Number(t[6]) || 0), 0);
    const interestReceived = envTxs
      .filter(t => String(t[2]) === id && String(t[3]).toUpperCase() === 'INTEREST')
      .reduce((sum, t) => sum + (Number(t[6]) || 0), 0);
    const paidThisPeriod = envTxs.some(
      t => String(t[2]) === id &&
        String(t[3]).toUpperCase() === 'INTEREST' &&
        String(t[5]).trim() === currentPeriod
    );
    const balance = Math.max(0, principal - repaid);
    const status = String(r[6] || 'ACTIVE').toUpperCase();

    return {
      id,
      contractName: String(r[1]),
      principal,
      monthlyRate,
      dueDay,
      startDate: formatDateCell_(r[5]),
      repaid,
      balance,
      currentMonthlyInterest: status === 'CLOSED' ? 0 : balance * monthlyRate,
      interestReceived,
      paidThisPeriod,
      status
    };
  });

  // ส่งประวัติธุรกรรมล่าสุด 200 รายการ (ไม่ส่ง RefHash กลับไปแสดง)
  const transactions = envTxs
    .slice(-200)
    .reverse()
    .map(t => ({
      id: String(t[0]),
      loanId: String(t[2]),
      txType: String(t[3]),
      txDate: formatDateCell_(t[4]),
      periodMonth: String(t[5]),
      amount: Number(t[6]) || 0,
      note: String(t[7] || '')
    }));

  return {
    env: envTag,
    currentPeriod,
    serverTime: Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd HH:mm:ss'),
    schemaReady: Boolean(loansSheet && txSheet),
    loans,
    recentTransactions: transactions,
    transactionsCount: envTxs.length
  };
}

function validateLoanPayload_(payload) {
  const contractName = sanitizeCell_(payload.contractName, 120);
  const principal = Number(payload.principal);
  const monthlyRate = Number(payload.monthlyRate);
  const dueDay = Number(payload.dueDay);
  const startDate = sanitizeCell_(payload.startDate, 20) ||
    Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd');

  if (!contractName || !Number.isFinite(principal) || principal <= 0 || principal > 100000000) {
    throw validationError_('กรุณาระบุชื่อสัญญาและยอดเงินต้นให้ถูกต้อง');
  }
  if (!Number.isFinite(monthlyRate) || monthlyRate <= 0 || monthlyRate > 1) {
    throw validationError_('อัตราดอกเบี้ยไม่ถูกต้อง (เช่น 0.03 สำหรับ 3%)');
  }
  if (!Number.isInteger(dueDay) || dueDay < 1 || dueDay > 31) {
    throw validationError_('วันครบกำหนดชำระต้องอยู่ระหว่างวันที่ 1 - 31');
  }

  return { contractName, principal, monthlyRate, dueDay, startDate };
}

function handleAddLoan_(sheetId, payload) {
  const v = validateLoanPayload_(payload);
  const ss = SpreadsheetApp.openById(sheetId);
  const loansSheet = ss.getSheetByName('Loans');
  if (!loansSheet) throw notFoundError_('ไม่พบแท็บ Loans กรุณากดตั้งค่าฐานข้อมูลในหน้าจัดการหลังบ้าน');

  const id = 'LN-' + Utilities.getUuid().slice(0, 6).toUpperCase();
  loansSheet.appendRow([id, v.contractName, v.principal, v.monthlyRate, v.dueDay, v.startDate, 'ACTIVE']);
  return { id, contractName: v.contractName, principal: v.principal };
}

function handleUpdateLoan_(sheetId, payload) {
  const loanId = String(payload.loanId || '').trim();
  if (!loanId) throw validationError_('กรุณาระบุรหัสสัญญา');

  const v = validateLoanPayload_(payload);
  const status = String(payload.status || 'ACTIVE').toUpperCase();
  if (!['ACTIVE', 'CLOSED'].includes(status)) {
    throw validationError_('สถานะสัญญาต้องเป็น ACTIVE หรือ CLOSED เท่านั้น');
  }

  const ss = SpreadsheetApp.openById(sheetId);
  const loansSheet = ss.getSheetByName('Loans');
  if (!loansSheet) throw notFoundError_('ไม่พบแท็บ Loans');

  const rows = loansSheet.getDataRange().getValues();
  for (let i = 1; i < rows.length; i++) {
    if (String(rows[i][0]) === loanId) {
      loansSheet.getRange(i + 1, 2, 1, 6).setValues([[
        v.contractName,
        v.principal,
        v.monthlyRate,
        v.dueDay,
        v.startDate,
        status
      ]]);
      return { id: loanId, contractName: v.contractName, status };
    }
  }
  throw notFoundError_('ไม่พบรหัสสัญญาที่ต้องการแก้ไข');
}

function handleDeleteLoan_(sheetId, envTag, payload) {
  const loanId = String(payload.loanId || '').trim();
  const deleteTransactions = Boolean(payload.deleteTransactions);
  if (!loanId) throw validationError_('กรุณาระบุรหัสสัญญา');

  const ss = SpreadsheetApp.openById(sheetId);
  const loansSheet = ss.getSheetByName('Loans');
  const txSheet = ss.getSheetByName('Transactions');
  if (!loansSheet) throw notFoundError_('ไม่พบแท็บ Loans');

  let deleted = false;
  const loanRows = loansSheet.getDataRange().getValues();
  for (let i = loanRows.length - 1; i >= 1; i--) {
    if (String(loanRows[i][0]) === loanId) {
      loansSheet.deleteRow(i + 1);
      deleted = true;
      break;
    }
  }
  if (!deleted) throw notFoundError_('ไม่พบรหัสสัญญาที่ต้องการลบ');

  let deletedTxCount = 0;
  if (deleteTransactions && txSheet && txSheet.getLastRow() > 1) {
    const txRows = txSheet.getDataRange().getValues();
    for (let i = txRows.length - 1; i >= 1; i--) {
      if (String(txRows[i][1]).toUpperCase() === envTag && String(txRows[i][2]) === loanId) {
        txSheet.deleteRow(i + 1);
        deletedTxCount++;
      }
    }
  }

  return { id: loanId, deletedTxCount };
}

function handleUpdateLoanStatus_(sheetId, payload) {
  const loanId = String(payload.loanId || '').trim();
  const status = String(payload.status || '').toUpperCase();
  if (!loanId || !['ACTIVE', 'CLOSED'].includes(status)) {
    throw validationError_('สถานะสัญญาต้องเป็น ACTIVE หรือ CLOSED เท่านั้น');
  }

  const ss = SpreadsheetApp.openById(sheetId);
  const loansSheet = ss.getSheetByName('Loans');
  if (!loansSheet) throw notFoundError_('ไม่พบแท็บ Loans');

  const rows = loansSheet.getDataRange().getValues();
  for (let i = 1; i < rows.length; i++) {
    if (String(rows[i][0]) === loanId) {
      loansSheet.getRange(i + 1, 7).setValue(status);
      return { id: loanId, status };
    }
  }

  throw notFoundError_('ไม่พบรหัสสัญญาที่ต้องการอัปเดต');
}

function handleAddTransaction_(sheetId, envTag, payload) {
  const loanId = sanitizeCell_(payload.loanId, 40);
  const txType = String(payload.txType || '').toUpperCase();
  const txDate = sanitizeCell_(payload.txDate, 20) ||
    Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd');
  const periodMonth = sanitizeCell_(payload.periodMonth, 20);
  const amount = Number(payload.amount);
  const note = sanitizeCell_(payload.note, 200);
  const refRaw = String(payload.refCode || '').trim();

  if (!loanId || !['INTEREST', 'REPAYMENT'].includes(txType)) {
    throw validationError_('ข้อมูลสัญญาหรือประเภทรายการไม่ถูกต้อง');
  }
  if (!Number.isFinite(amount) || amount <= 0 || amount > 100000000) {
    throw validationError_('ยอดเงินต้องมากกว่า 0 บาท');
  }

  const ss = SpreadsheetApp.openById(sheetId);
  const txSheet = ss.getSheetByName('Transactions');
  if (!txSheet) throw notFoundError_('ไม่พบแท็บ Transactions กรุณากดตั้งค่าฐานข้อมูลในหน้าจัดการหลังบ้าน');

  const id = 'TX-' + Utilities.getUuid().slice(0, 8).toUpperCase();
  txSheet.appendRow([
    id,
    envTag,
    loanId,
    txType,
    txDate,
    periodMonth,
    amount,
    note,
    hashSensitive_(refRaw)
  ]);

  return { id, loanId, txType, amount };
}

function handleDeleteTransaction_(sheetId, envTag, payload) {
  const txId = String(payload.txId || '').trim();
  if (!txId) throw validationError_('กรุณาระบุรหัสรายการ');

  const ss = SpreadsheetApp.openById(sheetId);
  const txSheet = ss.getSheetByName('Transactions');
  if (!txSheet) throw notFoundError_('ไม่พบแท็บ Transactions');

  const rows = txSheet.getDataRange().getValues();
  for (let i = rows.length - 1; i >= 1; i--) {
    if (String(rows[i][0]) === txId && String(rows[i][1]).toUpperCase() === envTag) {
      txSheet.deleteRow(i + 1);
      return { id: txId };
    }
  }
  throw notFoundError_('ไม่พบรายการธุรกรรมที่ต้องการลบ');
}

function handleInitDatabase_(sheetId, envTag, payload) {
  const ss = SpreadsheetApp.openById(sheetId);
  let loansSheet = ss.getSheetByName('Loans');
  if (!loansSheet) {
    loansSheet = ss.insertSheet('Loans');
    loansSheet.appendRow(LOAN_HEADERS);
    loansSheet.getRange(1, 1, 1, LOAN_HEADERS.length).setFontWeight('bold');
  } else if (loansSheet.getLastRow() === 0) {
    loansSheet.appendRow(LOAN_HEADERS);
    loansSheet.getRange(1, 1, 1, LOAN_HEADERS.length).setFontWeight('bold');
  }

  let txSheet = ss.getSheetByName('Transactions');
  if (!txSheet) {
    txSheet = ss.insertSheet('Transactions');
    txSheet.appendRow(TX_HEADERS);
    txSheet.getRange(1, 1, 1, TX_HEADERS.length).setFontWeight('bold');
  } else if (txSheet.getLastRow() === 0) {
    txSheet.appendRow(TX_HEADERS);
    txSheet.getRange(1, 1, 1, TX_HEADERS.length).setFontWeight('bold');
  }

  let seeded = false;
  if (Boolean(payload.seedDemo) && loansSheet.getLastRow() <= 1) {
    const initialLoans = [
      ['LN-001', 'รายการที่ 1 (สัญญาเงินกู้ 150,000 บ.)', 150000, 0.03, 7, '2567-09-07', 'ACTIVE'],
      ['LN-002', 'รายการที่ 2 (สัญญาเงินกู้ 50,000 บ.)', 50000, 0.03, 25, '2568-06-25', 'CLOSED'],
      ['LN-003', 'รายการที่ 3 (สัญญาเงินกู้ 50,000 บ.)', 50000, 0.03, 30, '2568-10-30', 'CLOSED'],
      ['LN-004', 'รายการที่ 4 (สัญญาเงินกู้ 40,000 บ.)', 40000, 0.03, 25, '2569-02-25', 'CLOSED'],
      ['LN-005', 'รายการที่ 5 (สัญญาเงินกู้ 30,000 บ.)', 30000, 0.03, 25, '2569-06-25', 'CLOSED'],
      ['LN-006', 'รายการที่ 6 (สัญญาเงินกู้ 200,000 บ.)', 200000, 0.03, 29, '2569-11-29', 'ACTIVE']
    ];
    loansSheet.getRange(2, 1, initialLoans.length, 7).setValues(initialLoans);

    const initialTxs = [
      ['TX-REP001', envTag, 'LN-001', 'REPAYMENT', '2568-07-07', '2568-07', 50000, 'พี่ปูคืนเงินต้นบางส่วน', ''],
      ['TX-REP002', envTag, 'LN-002', 'REPAYMENT', '2569-08-25', '2569-08', 50000, 'พี่ปูคืนเงินต้นครบสัญญา', ''],
      ['TX-REP003', envTag, 'LN-003', 'REPAYMENT', '2569-04-30', '2569-04', 50000, 'พี่ปูคืนเงินต้นครบสัญญา', ''],
      ['TX-REP004', envTag, 'LN-004', 'REPAYMENT', '2569-08-25', '2569-08', 40000, 'พี่ปูคืนเงินต้นครบสัญญา', ''],
      ['TX-REP005', envTag, 'LN-005', 'REPAYMENT', '2569-08-25', '2569-08', 30000, 'พี่ปูคืนเงินต้นครบสัญญา', '']
    ];
    const startRow = txSheet.getLastRow() + 1;
    txSheet.getRange(startRow, 1, initialTxs.length, 9).setValues(initialTxs);
    seeded = true;
  }

  return { schemaReady: true, seeded };
}

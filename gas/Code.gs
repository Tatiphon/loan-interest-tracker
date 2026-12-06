/**
 * ระบบหลังบ้านจัดการสัญญาเงินกู้ ดอกเบี้ยรับ และผู้ใช้งาน (Google Apps Script)
 * รองรับ:
 * - แยกสภาพแวดล้อม UAT / Production ผ่าน ScriptProperties
 * - ระบบ Login (Username + Salted SHA-256 Password) และ Session Token (CacheService)
 * - Role-Based Access Control (ADMIN / USER) และ Master API Token
 * - ตรวจสอบการเชื่อมต่อ Google Sheets จริง (checkConnection)
 * - จัดการผู้ใช้งานและรหัสผ่าน (getUsers, addUser, updateUser, resetUserPassword, deleteUser)
 * - CRUD สัญญาเงินกู้ & ธุรกรรม + ป้องกัน Formula Injection + LockService
 */

const ALLOWED_GET_ACTIONS = ['getDashboard', 'getUsers', 'checkConnection'];
const ALLOWED_POST_ACTIONS = [
  'login',
  'logout',
  'changeMyPassword',
  'addUser',
  'updateUser',
  'resetUserPassword',
  'deleteUser',
  'addLoan',
  'updateLoan',
  'deleteLoan',
  'updateLoanStatus',
  'addTransaction',
  'deleteTransaction',
  'initDatabase'
];
const MAX_PAYLOAD_BYTES = 50000;
const SESSION_TTL_SECONDS = 21600; // 6 ชั่วโมง

const LOAN_HEADERS = ['ID', 'ContractName', 'Principal', 'MonthlyRate', 'DueDay', 'StartDate', 'Status'];
const TX_HEADERS = ['ID', 'Env', 'LoanID', 'TxType', 'TxDate', 'PeriodMonth', 'Amount', 'Note', 'RefHash'];
const USER_HEADERS = ['ID', 'Username', 'PasswordHash', 'Salt', 'DisplayName', 'Role', 'Status', 'CreatedAt'];

function extractSheetId_(raw) {
  const val = String(raw || '').trim();
  const match = val.match(/\/d\/([a-zA-Z0-9-_]+)/);
  return match ? match[1] : val;
}

function getEnvConfig_(envKey) {
  const env = String(envKey || 'uat').toLowerCase() === 'production' ? 'production' : 'uat';
  const props = PropertiesService.getScriptProperties();
  const sheetId = extractSheetId_(props.getProperty(env === 'production' ? 'SHEET_ID_PROD' : 'SHEET_ID_UAT'));
  const apiToken = String(props.getProperty(env === 'production' ? 'API_TOKEN_PROD' : 'API_TOKEN_UAT') || '').trim();

  if (!sheetId || !apiToken) {
    const err = new Error('ยังไม่ได้ตั้งค่า Script Properties (SHEET_ID / API_TOKEN) ของสภาพแวดล้อมนี้');
    err.code = 'ERR_CONFIG';
    throw err;
  }
  return { env, envTag: env === 'production' ? 'PROD' : 'UAT', sheetId, apiToken };
}

function openSpreadsheet_(sheetId) {
  try {
    return SpreadsheetApp.openById(sheetId);
  } catch (e) {
    const err = new Error('ไม่สามารถเปิด Google Sheet ได้ กรุณาตรวจสอบ SHEET_ID และสิทธิ์แก้ไขไฟล์ของบัญชีที่ Deploy (' + e.message + ')');
    err.code = 'ERR_CONFIG';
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

function sha256Hex_(text) {
  if (!text) return '';
  const bytes = Utilities.computeDigest(
    Utilities.DigestAlgorithm.SHA_256,
    String(text),
    Utilities.Charset.UTF_8
  );
  return bytes.map(b => ('0' + ((b < 0 ? b + 256 : b).toString(16))).slice(-2)).join('');
}

function hashPassword_(password, salt) {
  return sha256Hex_(`${salt}:${password}`);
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

function unauthorizedError_(message) {
  const err = new Error(message || 'กรุณาเข้าสู่ระบบใหม่อีกครั้ง');
  err.code = 'UNAUTHORIZED';
  return err;
}

function forbiddenError_(message) {
  const err = new Error(message || 'คุณไม่มีสิทธิ์ใช้งานส่วนนี้ (สำหรับ Admin เท่านั้น)');
  err.code = 'FORBIDDEN';
  return err;
}

/**
 * ตรวจสอบสิทธิ์จาก sessionToken (ของผู้ใช้ที่ Login) หรือ Master API Token (สำหรับ Admin Setup)
 */
function authenticateRequest_(paramsOrBody, cfg) {
  const sessionToken = String(paramsOrBody.sessionToken || '').trim();
  const apiToken = String(paramsOrBody.token || '').trim();

  if (sessionToken) {
    const cache = CacheService.getScriptCache();
    const raw = cache.get(`sess_${sessionToken}`);
    if (!raw) {
      throw unauthorizedError_('เซสชันหมดอายุ กรุณาเข้าสู่ระบบใหม่');
    }
    const session = JSON.parse(raw);
    if (session.envTag !== cfg.envTag) {
      throw unauthorizedError_('เซสชันไม่ตรงกับสภาพแวดล้อมที่เลือก กรุณาเข้าสู่ระบบใหม่');
    }
    return {
      mode: 'SESSION',
      sessionToken,
      userId: session.userId,
      username: session.username,
      displayName: session.displayName,
      role: session.role
    };
  }

  if (apiToken && apiToken === String(cfg.apiToken)) {
    return {
      mode: 'MASTER_TOKEN',
      userId: 'MASTER',
      username: 'master-admin',
      displayName: 'Master Admin (API Token)',
      role: 'ADMIN'
    };
  }

  throw unauthorizedError_('กรุณาเข้าสู่ระบบหรือระบุ API Token ให้ถูกต้อง');
}

function requireAdmin_(auth) {
  if (!auth || auth.role !== 'ADMIN') {
    throw forbiddenError_();
  }
}

function doGet(e) {
  try {
    const params = (e && e.parameter) || {};
    const action = String(params.action || '');
    if (!ALLOWED_GET_ACTIONS.includes(action)) {
      return jsonResponse_({ ok: false, code: 'ERR_ACTION', error: 'ไม่รองรับคำสั่งที่ร้องขอ' });
    }

    const cfg = getEnvConfig_(params.env);
    const auth = authenticateRequest_(params, cfg);

    let data;
    switch (action) {
      case 'getDashboard':
        data = handleGetDashboard_(cfg.sheetId, cfg.envTag, auth);
        break;
      case 'getUsers':
        requireAdmin_(auth);
        data = handleGetUsers_(cfg.sheetId);
        break;
      case 'checkConnection':
        requireAdmin_(auth);
        data = handleCheckConnection_(cfg.sheetId, cfg.envTag);
        break;
    }

    return jsonResponse_({ ok: true, code: 'OK', data: data, message: 'ดึงข้อมูลสำเร็จ' });
  } catch (err) {
    console.error('doGet error:', err);
    const safeCodes = ['UNAUTHORIZED', 'FORBIDDEN', 'ERR_CONFIG', 'ERR_VALIDATION', 'ERR_NOT_FOUND'];
    return jsonResponse_({
      ok: false,
      code: err.code || 'ERR_SERVER',
      error: safeCodes.includes(err.code) ? err.message : 'ไม่สามารถดึงข้อมูลได้ กรุณาลองใหม่อีกครั้ง'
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
    const payload = body.payload || {};

    // login / logout ไม่ต้องใช้ sessionToken ก่อนหน้า
    if (action === 'login') {
      if (!lock.tryLock(10000)) {
        return jsonResponse_({ ok: false, code: 'ERR_BUSY', error: 'ระบบกำลังประมวลผล กรุณาลองใหม่' });
      }
      const loginData = handleLogin_(cfg.sheetId, cfg.envTag, payload);
      return jsonResponse_({ ok: true, code: 'OK', data: loginData, message: 'เข้าสู่ระบบสำเร็จ' });
    }

    if (action === 'logout') {
      const token = String(body.sessionToken || '').trim();
      if (token) CacheService.getScriptCache().remove(`sess_${token}`);
      return jsonResponse_({ ok: true, code: 'OK', data: {}, message: 'ออกจากระบบเรียบร้อยแล้ว' });
    }

    const auth = authenticateRequest_(body, cfg);

    if (!lock.tryLock(10000)) {
      return jsonResponse_({ ok: false, code: 'ERR_BUSY', error: 'ระบบกำลังบันทึกรายการอื่นอยู่ กรุณาลองใหม่' });
    }

    let result;
    let message = 'บันทึกข้อมูลเรียบร้อยแล้ว';

    switch (action) {
      case 'changeMyPassword':
        result = handleChangeMyPassword_(cfg.sheetId, auth, payload);
        message = 'เปลี่ยนรหัสผ่านเรียบร้อยแล้ว';
        break;
      case 'addUser':
        requireAdmin_(auth);
        result = handleAddUser_(cfg.sheetId, payload);
        message = 'เพิ่มผู้ใช้งานเรียบร้อยแล้ว';
        break;
      case 'updateUser':
        requireAdmin_(auth);
        result = handleUpdateUser_(cfg.sheetId, payload);
        message = 'อัปเดตข้อมูลผู้ใช้งานเรียบร้อยแล้ว';
        break;
      case 'resetUserPassword':
        requireAdmin_(auth);
        result = handleResetUserPassword_(cfg.sheetId, payload);
        message = 'รีเซ็ตรหัสผ่านเรียบร้อยแล้ว';
        break;
      case 'deleteUser':
        requireAdmin_(auth);
        result = handleDeleteUser_(cfg.sheetId, auth, payload);
        message = 'ลบผู้ใช้งานเรียบร้อยแล้ว';
        break;
      case 'addLoan':
        requireAdmin_(auth);
        result = handleAddLoan_(cfg.sheetId, payload);
        message = 'สร้างสัญญาเงินกู้เรียบร้อยแล้ว';
        break;
      case 'updateLoan':
        requireAdmin_(auth);
        result = handleUpdateLoan_(cfg.sheetId, payload);
        message = 'อัปเดตข้อมูลสัญญาเรียบร้อยแล้ว';
        break;
      case 'deleteLoan':
        requireAdmin_(auth);
        result = handleDeleteLoan_(cfg.sheetId, cfg.envTag, payload);
        message = 'ลบสัญญาเรียบร้อยแล้ว';
        break;
      case 'updateLoanStatus':
        requireAdmin_(auth);
        result = handleUpdateLoanStatus_(cfg.sheetId, payload);
        message = 'เปลี่ยนสถานะสัญญาเรียบร้อยแล้ว';
        break;
      case 'addTransaction':
        result = handleAddTransaction_(cfg.sheetId, cfg.envTag, payload, auth);
        message = 'บันทึกรายการรับเงินเรียบร้อยแล้ว';
        break;
      case 'deleteTransaction':
        requireAdmin_(auth);
        result = handleDeleteTransaction_(cfg.sheetId, cfg.envTag, payload);
        message = 'ลบรายการธุรกรรมเรียบร้อยแล้ว';
        break;
      case 'initDatabase':
        requireAdmin_(auth);
        result = handleInitDatabase_(cfg.sheetId, cfg.envTag, payload);
        message = result.seeded
          ? 'ตั้งค่าฐานข้อมูลและนำเข้าข้อมูลเริ่มต้นเรียบร้อยแล้ว'
          : 'ตรวจสอบและเตรียมโครงสร้างฐานข้อมูลเรียบร้อยแล้ว';
        break;
    }

    return jsonResponse_({ ok: true, code: 'OK', data: result, message });
  } catch (err) {
    console.error('doPost error:', err);
    const safeCodes = ['UNAUTHORIZED', 'FORBIDDEN', 'ERR_CONFIG', 'ERR_VALIDATION', 'ERR_NOT_FOUND'];
    return jsonResponse_({
      ok: false,
      code: err.code || 'ERR_REQUEST',
      error: safeCodes.includes(err.code)
        ? err.message
        : `เกิดข้อผิดพลาดในการบันทึกข้อมูล (${err.message || 'Unknown error'})`
    });
  } finally {
    try { lock.releaseLock(); } catch (_) {}
  }
}

/* ==================== USER & AUTH HANDLERS ==================== */

function ensureUsersSheetWithDefaultAdmin_(ss) {
  let usersSheet = ss.getSheetByName('Users');
  if (!usersSheet) {
    usersSheet = ss.insertSheet('Users');
    usersSheet.appendRow(USER_HEADERS);
    usersSheet.getRange(1, 1, 1, USER_HEADERS.length).setFontWeight('bold');
  } else if (usersSheet.getLastRow() === 0) {
    usersSheet.appendRow(USER_HEADERS);
    usersSheet.getRange(1, 1, 1, USER_HEADERS.length).setFontWeight('bold');
  }

  // ถ้ายังไม่มีผู้ใช้เลย ให้สร้างบัญชี Admin เริ่มต้น (tatiphon) ให้อัตโนมัติ (เก็บเฉพาะค่า Hash)
  if (usersSheet.getLastRow() <= 1) {
    const customDefaultPass = PropertiesService.getScriptProperties().getProperty('ADMIN_DEFAULT_PASS');
    const nowStr = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd HH:mm:ss');
    let salt = '9bda1a8f0721';
    let passHash = '8a074b57d6adbc0f3d5b34e720b737d599a879aaad1d773d8767caa9588dc9a9';
    if (customDefaultPass) {
      salt = Utilities.getUuid().slice(0, 12);
      passHash = hashPassword_(customDefaultPass, salt);
    }
    usersSheet.appendRow([
      'USR-001',
      'tatiphon',
      passHash,
      salt,
      'Tatiphon (Admin)',
      'ADMIN',
      'ACTIVE',
      nowStr
    ]);
  }
  return usersSheet;
}

function handleLogin_(sheetId, envTag, payload) {
  const username = String(payload.username || '').trim().toLowerCase();
  const password = String(payload.password || '');
  if (!username || !password) {
    throw validationError_('กรุณากรอกชื่อผู้ใช้และรหัสผ่าน');
  }

  const ss = openSpreadsheet_(sheetId);
  const usersSheet = ensureUsersSheetWithDefaultAdmin_(ss);
  const rows = usersSheet.getDataRange().getValues();

  let matched = null;
  for (let i = 1; i < rows.length; i++) {
    const rowUser = String(rows[i][1] || '').trim().toLowerCase();
    if (rowUser === username) {
      matched = {
        id: String(rows[i][0]),
        username: String(rows[i][1]),
        passwordHash: String(rows[i][2]),
        salt: String(rows[i][3]),
        displayName: String(rows[i][4] || rows[i][1]),
        role: String(rows[i][5] || 'USER').toUpperCase(),
        status: String(rows[i][6] || 'ACTIVE').toUpperCase()
      };
      break;
    }
  }

  if (!matched) {
    throw unauthorizedError_('ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง');
  }
  if (matched.status !== 'ACTIVE') {
    throw unauthorizedError_('บัญชีผู้ใช้นี้ถูกระงับการใช้งาน กรุณาติดต่อ Admin');
  }

  const computedHash = hashPassword_(password, matched.salt);
  if (computedHash !== matched.passwordHash) {
    throw unauthorizedError_('ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง');
  }

  const sessionToken = 'SESS-' + Utilities.getUuid().replace(/-/g, '');
  const sessionData = {
    userId: matched.id,
    username: matched.username,
    displayName: matched.displayName,
    role: matched.role,
    envTag
  };
  CacheService.getScriptCache().put(`sess_${sessionToken}`, JSON.stringify(sessionData), SESSION_TTL_SECONDS);

  return {
    sessionToken,
    user: {
      id: matched.id,
      username: matched.username,
      displayName: matched.displayName,
      role: matched.role
    }
  };
}

function handleGetUsers_(sheetId) {
  const ss = openSpreadsheet_(sheetId);
  const usersSheet = ensureUsersSheetWithDefaultAdmin_(ss);
  const rows = usersSheet.getLastRow() > 1
    ? usersSheet.getRange(2, 1, usersSheet.getLastRow() - 1, 8).getValues()
    : [];

  return {
    users: rows.map(r => ({
      id: String(r[0]),
      username: String(r[1]),
      displayName: String(r[4]),
      role: String(r[5] || 'USER').toUpperCase(),
      status: String(r[6] || 'ACTIVE').toUpperCase(),
      createdAt: formatDateCell_(r[7])
    }))
  };
}

function handleAddUser_(sheetId, payload) {
  const username = sanitizeCell_(payload.username, 40).toLowerCase();
  const password = String(payload.password || '');
  const displayName = sanitizeCell_(payload.displayName, 80) || username;
  const role = String(payload.role || 'USER').toUpperCase();

  if (!username || !/^[a-z0-9_.-]{3,32}$/.test(username)) {
    throw validationError_('Username ต้องเป็นภาษาอังกฤษ/ตัวเลข 3-32 ตัวอักษร');
  }
  if (password.length < 4) {
    throw validationError_('รหัสผ่านต้องมีอย่างน้อย 4 ตัวอักษร');
  }
  if (!['ADMIN', 'USER'].includes(role)) {
    throw validationError_('สิทธิ์ต้องเป็น ADMIN หรือ USER เท่านั้น');
  }

  const ss = openSpreadsheet_(sheetId);
  const usersSheet = ensureUsersSheetWithDefaultAdmin_(ss);
  const rows = usersSheet.getDataRange().getValues();
  for (let i = 1; i < rows.length; i++) {
    if (String(rows[i][1] || '').trim().toLowerCase() === username) {
      throw validationError_('Username นี้มีอยู่ในระบบแล้ว');
    }
  }

  const id = 'USR-' + Utilities.getUuid().slice(0, 6).toUpperCase();
  const salt = Utilities.getUuid().slice(0, 12);
  const nowStr = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd HH:mm:ss');

  usersSheet.appendRow([id, username, hashPassword_(password, salt), salt, displayName, role, 'ACTIVE', nowStr]);
  return { id, username, displayName, role };
}

function handleUpdateUser_(sheetId, payload) {
  const userId = String(payload.userId || '').trim();
  const displayName = sanitizeCell_(payload.displayName, 80);
  const role = String(payload.role || 'USER').toUpperCase();
  const status = String(payload.status || 'ACTIVE').toUpperCase();

  if (!userId || !displayName) throw validationError_('กรุณาระบุข้อมูลผู้ใช้ให้ครบถ้วน');
  if (!['ADMIN', 'USER'].includes(role)) throw validationError_('Role ไม่ถูกต้อง');
  if (!['ACTIVE', 'DISABLED'].includes(status)) throw validationError_('Status ไม่ถูกต้อง');

  const ss = openSpreadsheet_(sheetId);
  const usersSheet = ensureUsersSheetWithDefaultAdmin_(ss);
  const rows = usersSheet.getDataRange().getValues();
  for (let i = 1; i < rows.length; i++) {
    if (String(rows[i][0]) === userId) {
      usersSheet.getRange(i + 1, 5, 1, 3).setValues([[displayName, role, status]]);
      return { id: userId, displayName, role, status };
    }
  }
  throw notFoundError_('ไม่พบผู้ใช้งานที่ต้องการแก้ไข');
}

function handleResetUserPassword_(sheetId, payload) {
  const userId = String(payload.userId || '').trim();
  const newPassword = String(payload.newPassword || '');
  if (!userId || newPassword.length < 4) {
    throw validationError_('รหัสผ่านใหม่ต้องมีอย่างน้อย 4 ตัวอักษร');
  }

  const ss = openSpreadsheet_(sheetId);
  const usersSheet = ensureUsersSheetWithDefaultAdmin_(ss);
  const rows = usersSheet.getDataRange().getValues();
  for (let i = 1; i < rows.length; i++) {
    if (String(rows[i][0]) === userId) {
      const salt = Utilities.getUuid().slice(0, 12);
      usersSheet.getRange(i + 1, 3, 1, 2).setValues([[hashPassword_(newPassword, salt), salt]]);
      return { id: userId };
    }
  }
  throw notFoundError_('ไม่พบผู้ใช้งานที่ต้องการรีเซ็ตรหัสผ่าน');
}

function handleChangeMyPassword_(sheetId, auth, payload) {
  if (auth.mode !== 'SESSION') {
    throw validationError_('กรุณาเข้าสู่ระบบด้วยบัญชีผู้ใช้เพื่อเปลี่ยนรหัสผ่าน');
  }
  const oldPassword = String(payload.oldPassword || '');
  const newPassword = String(payload.newPassword || '');
  if (!oldPassword || newPassword.length < 4) {
    throw validationError_('กรุณากรอกรหัสผ่านเดิม และรหัสผ่านใหม่อย่างน้อย 4 ตัวอักษร');
  }

  const ss = openSpreadsheet_(sheetId);
  const usersSheet = ensureUsersSheetWithDefaultAdmin_(ss);
  const rows = usersSheet.getDataRange().getValues();
  for (let i = 1; i < rows.length; i++) {
    if (String(rows[i][0]) === auth.userId) {
      const currentHash = String(rows[i][2]);
      const currentSalt = String(rows[i][3]);
      if (hashPassword_(oldPassword, currentSalt) !== currentHash) {
        throw unauthorizedError_('รหัสผ่านเดิมไม่ถูกต้อง');
      }
      const newSalt = Utilities.getUuid().slice(0, 12);
      usersSheet.getRange(i + 1, 3, 1, 2).setValues([[hashPassword_(newPassword, newSalt), newSalt]]);
      return { id: auth.userId };
    }
  }
  throw notFoundError_('ไม่พบบัญชีผู้ใช้งาน');
}

function handleDeleteUser_(sheetId, auth, payload) {
  const userId = String(payload.userId || '').trim();
  if (!userId) throw validationError_('กรุณาระบุรหัสผู้ใช้');
  if (auth.userId === userId) {
    throw validationError_('ไม่สามารถลบบัญชีที่กำลังใช้งานอยู่ได้');
  }

  const ss = openSpreadsheet_(sheetId);
  const usersSheet = ensureUsersSheetWithDefaultAdmin_(ss);
  const rows = usersSheet.getDataRange().getValues();
  for (let i = rows.length - 1; i >= 1; i--) {
    if (String(rows[i][0]) === userId) {
      usersSheet.deleteRow(i + 1);
      return { id: userId };
    }
  }
  throw notFoundError_('ไม่พบผู้ใช้งานที่ต้องการลบ');
}

/* ==================== CONNECTION CHECK & DASHBOARD ==================== */

function handleCheckConnection_(sheetId, envTag) {
  const started = Date.now();
  const ss = openSpreadsheet_(sheetId);
  const getSheetInfo = name => {
    const sh = ss.getSheetByName(name);
    return sh
      ? { exists: true, rows: Math.max(0, sh.getLastRow() - 1) }
      : { exists: false, rows: 0 };
  };

  return {
    connected: true,
    env: envTag,
    spreadsheetName: ss.getName(),
    spreadsheetIdMasked: `${sheetId.slice(0, 6)}...${sheetId.slice(-4)}`,
    latencyMs: Date.now() - started,
    sheets: {
      Loans: getSheetInfo('Loans'),
      Transactions: getSheetInfo('Transactions'),
      Users: getSheetInfo('Users')
    },
    checkedAt: Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd HH:mm:ss')
  };
}

function getCurrentThaiPeriod_() {
  const now = new Date();
  const tz = Session.getScriptTimeZone();
  const yearCE = Number(Utilities.formatDate(now, tz, 'yyyy'));
  const month = Utilities.formatDate(now, tz, 'MM');
  return `${yearCE + 543}-${month}`;
}

function handleGetDashboard_(sheetId, envTag, auth) {
  const ss = openSpreadsheet_(sheetId);
  const loansSheet = ss.getSheetByName('Loans');
  const txSheet = ss.getSheetByName('Transactions');
  const usersSheet = ss.getSheetByName('Users');

  const loanRows = loansSheet && loansSheet.getLastRow() > 1
    ? loansSheet.getRange(2, 1, loansSheet.getLastRow() - 1, 7).getValues()
    : [];
  const txRows = txSheet && txSheet.getLastRow() > 1
    ? txSheet.getRange(2, 1, txSheet.getLastRow() - 1, 9).getValues()
    : [];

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
    spreadsheetName: ss.getName(),
    schemaReady: Boolean(loansSheet && txSheet && usersSheet),
    user: {
      id: auth.userId,
      username: auth.username,
      displayName: auth.displayName,
      role: auth.role
    },
    loans,
    recentTransactions: transactions,
    transactionsCount: envTxs.length
  };
}

/* ==================== LOAN & TRANSACTION HANDLERS ==================== */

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
  const ss = openSpreadsheet_(sheetId);
  const loansSheet = ss.getSheetByName('Loans');
  if (!loansSheet) throw notFoundError_('ไม่พบแท็บ Loans กรุณากดตั้งค่าฐานข้อมูลในหน้า Admin');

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

  const ss = openSpreadsheet_(sheetId);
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

  const ss = openSpreadsheet_(sheetId);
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

  const ss = openSpreadsheet_(sheetId);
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

function handleAddTransaction_(sheetId, envTag, payload, auth) {
  const loanId = sanitizeCell_(payload.loanId, 40);
  const txType = String(payload.txType || '').toUpperCase();
  const txDate = sanitizeCell_(payload.txDate, 20) ||
    Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd');
  const periodMonth = sanitizeCell_(payload.periodMonth, 20);
  const amount = Number(payload.amount);
  const rawNote = sanitizeCell_(payload.note, 160);
  const note = auth && auth.username ? `${rawNote ? rawNote + ' ' : ''}[โดย ${auth.username}]` : rawNote;
  const refRaw = String(payload.refCode || '').trim();

  if (!loanId || !['INTEREST', 'REPAYMENT'].includes(txType)) {
    throw validationError_('ข้อมูลสัญญาหรือประเภทรายการไม่ถูกต้อง');
  }
  if (!Number.isFinite(amount) || amount <= 0 || amount > 100000000) {
    throw validationError_('ยอดเงินต้องมากกว่า 0 บาท');
  }

  const ss = openSpreadsheet_(sheetId);
  const txSheet = ss.getSheetByName('Transactions');
  if (!txSheet) throw notFoundError_('ไม่พบแท็บ Transactions กรุณากดตั้งค่าฐานข้อมูลในหน้า Admin');

  const id = 'TX-' + Utilities.getUuid().slice(0, 8).toUpperCase();
  txSheet.appendRow([
    id,
    envTag,
    loanId,
    txType,
    txDate,
    periodMonth,
    amount,
    sanitizeCell_(note, 200),
    sha256Hex_(refRaw)
  ]);

  return { id, loanId, txType, amount };
}

function handleDeleteTransaction_(sheetId, envTag, payload) {
  const txId = String(payload.txId || '').trim();
  if (!txId) throw validationError_('กรุณาระบุรหัสรายการ');

  const ss = openSpreadsheet_(sheetId);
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
  const ss = openSpreadsheet_(sheetId);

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

  ensureUsersSheetWithDefaultAdmin_(ss);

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

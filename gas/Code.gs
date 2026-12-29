/**
 * ระบบหลังบ้านจัดการสัญญาเงินกู้ ดอกเบี้ยรับ และผู้ใช้งาน (Google Apps Script)
 * รองรับ:
 * - แยกสภาพแวดล้อม UAT / Production ผ่าน ScriptProperties
 * - ระบบ Login (Username + Salted SHA-256 Password) และ Session Token (CacheService)
 * - Role-Based Access Control (ADMIN / USER) และ Master API Token
 * - ตรวจสอบการเชื่อมต่อ Google Sheets จริง (checkConnection)
 * - ตารางงวดดอกเบี้ย (schedule) คำนวณตามยอดคืนเงินต้นแต่ละช่วงวันที่ + แก้ไขรายการ (updateTransaction)
 * - จัดการผู้ใช้งานและรหัสผ่าน (getUsers, addUser, updateUser, resetUserPassword, deleteUser)
 * - CRUD สัญญาเงินกู้ & ธุรกรรม + ป้องกัน Formula Injection + LockService
 */

const ALLOWED_GET_ACTIONS = ['getDashboard', 'getUsers', 'checkConnection', 'getAuditLogs'];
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
  'addTransactionsBatch',
  'updateTransaction',
  'deleteTransaction',
  'initDatabase'
];
const MAX_PAYLOAD_BYTES = 50000;
const SESSION_TTL_SECONDS = 21600; // 6 ชั่วโมง
const USER_AUTH_CACHE_TTL = 300; // 5 นาที (ล้างทันทีเมื่อมีการแก้ไข/ลบ/ลดสิทธิ์ผู้ใช้)
const MIN_PASSWORD_LENGTH = 8;
const LOGIN_MAX_FAILS = 5;
const LOGIN_LOCK_SECONDS = 900; // 15 นาที

const LOAN_HEADERS = ['ID', 'ContractName', 'Principal', 'MonthlyRate', 'DueDay', 'StartDate', 'Status', 'DebtorName', 'OwnerUserId'];
const LOG_HEADERS = ['Timestamp', 'Env', 'UserId', 'Username', 'Role', 'Action', 'TargetId', 'Detail'];
const MAX_BATCH_ITEMS = 120;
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

function formatDateTimeCell_(val) {
  if (!val) return '';
  if (val instanceof Date) {
    return Utilities.formatDate(val, Session.getScriptTimeZone(), 'yyyy-MM-dd HH:mm:ss');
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

function configError_(message) {
  const err = new Error(message || 'ยังไม่ได้ตั้งค่าระบบให้ครบถ้วน');
  err.code = 'ERR_CONFIG';
  return err;
}

function invalidateUserCache_(envTag, userId) {
  if (!userId) return;
  try {
    CacheService.getScriptCache().remove(`uauth_${envTag}_${userId}`);
  } catch (_) {}
}

function ensureLogsSheet_(ss) {
  let logsSheet = ss.getSheetByName('Logs');
  if (!logsSheet) {
    logsSheet = ss.insertSheet('Logs');
    logsSheet.appendRow(LOG_HEADERS);
    logsSheet.getRange(1, 1, 1, LOG_HEADERS.length).setFontWeight('bold');
  } else if (logsSheet.getLastRow() === 0) {
    logsSheet.appendRow(LOG_HEADERS);
    logsSheet.getRange(1, 1, 1, LOG_HEADERS.length).setFontWeight('bold');
  }
  return logsSheet;
}

function writeAuditLog_(sheetId, envTag, auth, action, targetId, detail) {
  try {
    const ss = openSpreadsheet_(sheetId);
    const logsSheet = ensureLogsSheet_(ss);
    const nowStr = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd HH:mm:ss');
    logsSheet.appendRow([
      nowStr,
      envTag,
      sanitizeCell_(auth && auth.userId, 40),
      sanitizeCell_(auth && auth.username, 60),
      sanitizeCell_(auth && auth.role, 20),
      sanitizeCell_(action, 40),
      sanitizeCell_(targetId, 60),
      sanitizeCell_(detail, 240)
    ]);
  } catch (err) {
    console.error('writeAuditLog_ error:', err);
  }
}

function handleGetAuditLogs_(sheetId, envTag) {
  const ss = openSpreadsheet_(sheetId);
  const logsSheet = ss.getSheetByName('Logs');
  if (!logsSheet || logsSheet.getLastRow() <= 1) {
    return { logs: [] };
  }
  const rows = logsSheet.getRange(2, 1, logsSheet.getLastRow() - 1, LOG_HEADERS.length).getValues();
  const logs = [];
  for (let i = rows.length - 1; i >= 0 && logs.length < 100; i--) {
    const r = rows[i];
    if (String(r[1] || '').toUpperCase() !== envTag) continue;
    logs.push({
      timestamp: formatDateTimeCell_(r[0]),
      env: String(r[1] || ''),
      userId: String(r[2] || ''),
      username: String(r[3] || ''),
      role: String(r[4] || ''),
      action: String(r[5] || ''),
      targetId: String(r[6] || ''),
      detail: String(r[7] || '')
    });
  }
  return { logs };
}

/**
 * ตรวจสอบสิทธิ์จาก sessionToken (ของผู้ใช้ที่ Login) หรือ Master API Token (เฉพาะ POST เท่านั้น)
 */
function authenticateRequest_(paramsOrBody, cfg, allowMasterToken) {
  const sessionToken = String(paramsOrBody.sessionToken || '').trim();
  const apiToken = String(paramsOrBody.token || '').trim();

  if (sessionToken) {
    const cache = CacheService.getScriptCache();
    const raw = cache.get(`sess_${sessionToken}`);
    if (!raw) {
      throw unauthorizedError_('เซสชันหมดอายุ กรุณาเข้าสู่ระบบใหม่');
    }
    let session;
    try {
      session = JSON.parse(raw);
    } catch (_) {
      cache.remove(`sess_${sessionToken}`);
      throw unauthorizedError_('เซสชันไม่ถูกต้อง กรุณาเข้าสู่ระบบใหม่');
    }
    if (!session || session.envTag !== cfg.envTag) {
      throw unauthorizedError_('เซสชันไม่ตรงกับสภาพแวดล้อมที่เลือก กรุณาเข้าสู่ระบบใหม่');
    }

    const uCacheKey = `uauth_${cfg.envTag}_${session.userId}`;
    let liveUser = null;
    const cachedUser = cache.get(uCacheKey);
    if (cachedUser) {
      try {
        liveUser = JSON.parse(cachedUser);
      } catch (_) {
        liveUser = null;
      }
    }

    if (!liveUser) {
      const ss = openSpreadsheet_(cfg.sheetId);
      const usersSheet = ss.getSheetByName('Users');
      if (!usersSheet || usersSheet.getLastRow() <= 1) {
        cache.remove(`sess_${sessionToken}`);
        throw unauthorizedError_('ไม่พบบัญชีผู้ใช้งาน กรุณาเข้าสู่ระบบใหม่');
      }
      const userRows = usersSheet.getRange(2, 1, usersSheet.getLastRow() - 1, 7).getValues();
      for (let i = 0; i < userRows.length; i++) {
        if (String(userRows[i][0]) === session.userId) {
          liveUser = {
            userId: String(userRows[i][0]),
            username: String(userRows[i][1]),
            displayName: String(userRows[i][4] || userRows[i][1]),
            role: String(userRows[i][5] || 'USER').toUpperCase(),
            status: String(userRows[i][6] || 'ACTIVE').toUpperCase()
          };
          break;
        }
      }
      if (liveUser && liveUser.status === 'ACTIVE') {
        cache.put(uCacheKey, JSON.stringify(liveUser), USER_AUTH_CACHE_TTL);
      }
    }

    if (!liveUser || liveUser.status !== 'ACTIVE') {
      cache.remove(`sess_${sessionToken}`);
      cache.remove(uCacheKey);
      throw unauthorizedError_('บัญชีผู้ใช้นี้ถูกระงับหรือถูกลบ กรุณาเข้าสู่ระบบใหม่');
    }

    return {
      mode: 'SESSION',
      sessionToken,
      userId: liveUser.userId,
      username: liveUser.username,
      displayName: liveUser.displayName,
      role: liveUser.role
    };
  }

  if (allowMasterToken && apiToken && apiToken === String(cfg.apiToken)) {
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
    // ไม่รับ Master API Token ทาง URL query ของ GET เพื่อป้องกัน Token รั่วใน log
    const auth = authenticateRequest_(params, cfg, false);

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
      case 'getAuditLogs':
        requireAdmin_(auth);
        data = handleGetAuditLogs_(cfg.sheetId, cfg.envTag);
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

    const auth = authenticateRequest_(body, cfg, true);

    if (!lock.tryLock(10000)) {
      return jsonResponse_({ ok: false, code: 'ERR_BUSY', error: 'ระบบกำลังบันทึกรายการอื่นอยู่ กรุณาลองใหม่' });
    }

    let result;
    let message = 'บันทึกข้อมูลเรียบร้อยแล้ว';
    let logTarget = '';
    let logDetail = '';

    switch (action) {
      case 'changeMyPassword':
        result = handleChangeMyPassword_(cfg.sheetId, auth, payload);
        invalidateUserCache_(cfg.envTag, auth.userId);
        logTarget = auth.userId;
        logDetail = 'เปลี่ยนรหัสผ่านของตัวเอง';
        message = 'เปลี่ยนรหัสผ่านเรียบร้อยแล้ว';
        break;
      case 'addUser':
        requireAdmin_(auth);
        result = handleAddUser_(cfg.sheetId, payload);
        logTarget = result.id;
        logDetail = `เพิ่มผู้ใช้ ${result.username} (${result.role})`;
        message = 'เพิ่มผู้ใช้งานเรียบร้อยแล้ว';
        break;
      case 'updateUser':
        requireAdmin_(auth);
        result = handleUpdateUser_(cfg.sheetId, auth, payload);
        invalidateUserCache_(cfg.envTag, result.id);
        logTarget = result.id;
        logDetail = `อัปเดตผู้ใช้ ${result.displayName} role=${result.role} status=${result.status}`;
        message = 'อัปเดตข้อมูลผู้ใช้งานเรียบร้อยแล้ว';
        break;
      case 'resetUserPassword':
        requireAdmin_(auth);
        result = handleResetUserPassword_(cfg.sheetId, payload);
        invalidateUserCache_(cfg.envTag, result.id);
        logTarget = result.id;
        logDetail = 'รีเซ็ตรหัสผ่านผู้ใช้';
        message = 'รีเซ็ตรหัสผ่านเรียบร้อยแล้ว';
        break;
      case 'deleteUser':
        requireAdmin_(auth);
        result = handleDeleteUser_(cfg.sheetId, auth, payload);
        invalidateUserCache_(cfg.envTag, result.id);
        logTarget = result.id;
        logDetail = 'ลบผู้ใช้งาน';
        message = 'ลบผู้ใช้งานเรียบร้อยแล้ว';
        break;
      case 'addLoan':
        result = handleAddLoan_(cfg.sheetId, payload, auth);
        logTarget = result.id;
        logDetail = `สร้างสัญญา ${result.contractName} เงินต้น ${result.principal}`;
        message = 'สร้างสัญญาเงินกู้เรียบร้อยแล้ว';
        break;
      case 'updateLoan':
        result = handleUpdateLoan_(cfg.sheetId, payload, auth);
        logTarget = result.id;
        logDetail = `แก้ไขสัญญา ${result.contractName} status=${result.status} owner=${result.ownerUserId}`;
        message = 'อัปเดตข้อมูลสัญญาเรียบร้อยแล้ว';
        break;
      case 'deleteLoan':
        result = handleDeleteLoan_(cfg.sheetId, cfg.envTag, payload, auth);
        logTarget = result.id;
        logDetail = `ลบสัญญา (ลบธุรกรรม ${result.deletedTxCount} รายการ)`;
        message = 'ลบสัญญาเรียบร้อยแล้ว';
        break;
      case 'updateLoanStatus':
        result = handleUpdateLoanStatus_(cfg.sheetId, payload, auth);
        logTarget = result.id || payload.loanId || '';
        logDetail = `เปลี่ยนสถานะเป็น ${result.status}`;
        message = 'เปลี่ยนสถานะสัญญาเรียบร้อยแล้ว';
        break;
      case 'addTransaction':
        result = handleAddTransaction_(cfg.sheetId, cfg.envTag, payload, auth);
        logTarget = result.id;
        logDetail = `${result.txType} สัญญา ${result.loanId} จำนวน ${result.amount}`;
        message = 'บันทึกรายการรับเงินเรียบร้อยแล้ว';
        break;
      case 'addTransactionsBatch':
        result = handleAddTransactionsBatch_(cfg.sheetId, cfg.envTag, payload, auth);
        logTarget = 'BATCH';
        logDetail = `บันทึกรับดอกเบี้ยแบบกลุ่ม ${result.count} งวด รวม ${result.total}`;
        message = `บันทึกรับดอกเบี้ย ${result.count} งวดเรียบร้อยแล้ว`;
        break;
      case 'updateTransaction':
        result = handleUpdateTransaction_(cfg.sheetId, cfg.envTag, payload, auth);
        logTarget = result.id;
        logDetail = `แก้ไข ${result.txType} สัญญา ${result.loanId} จำนวน ${result.amount}`;
        message = 'แก้ไขรายการธุรกรรมและคำนวณดอกเบี้ยใหม่เรียบร้อยแล้ว';
        break;
      case 'deleteTransaction':
        result = handleDeleteTransaction_(cfg.sheetId, cfg.envTag, payload, auth);
        logTarget = result.id;
        logDetail = 'ลบรายการธุรกรรม';
        message = 'ลบรายการธุรกรรมเรียบร้อยแล้ว';
        break;
      case 'initDatabase':
        requireAdmin_(auth);
        result = handleInitDatabase_(cfg.sheetId, cfg.envTag, payload);
        logTarget = 'SCHEMA';
        logDetail = result.seeded ? 'ตั้งค่าฐานข้อมูลและนำเข้าข้อมูลเริ่มต้น' : 'เตรียมโครงสร้างฐานข้อมูล';
        message = result.seeded
          ? 'ตั้งค่าฐานข้อมูลและนำเข้าข้อมูลเริ่มต้นเรียบร้อยแล้ว'
          : 'ตรวจสอบและเตรียมโครงสร้างฐานข้อมูลเรียบร้อยแล้ว';
        break;
    }

    writeAuditLog_(cfg.sheetId, cfg.envTag, auth, action, logTarget, logDetail);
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

  // ถ้ายังไม่มีผู้ใช้เลย ให้สร้างบัญชี Admin เริ่มต้น (tatiphon) จาก Script Property ADMIN_DEFAULT_PASS (ไม่ฝัง Hash ตายตัวในโค้ด)
  if (usersSheet.getLastRow() <= 1) {
    const customDefaultPass = String(PropertiesService.getScriptProperties().getProperty('ADMIN_DEFAULT_PASS') || '');
    if (customDefaultPass.length < MIN_PASSWORD_LENGTH) {
      throw configError_(`กรุณาตั้งค่า Script Property ADMIN_DEFAULT_PASS (อย่างน้อย ${MIN_PASSWORD_LENGTH} ตัวอักษร) เพื่อสร้างบัญชี Admin เริ่มต้น`);
    }
    const nowStr = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd HH:mm:ss');
    const salt = Utilities.getUuid().slice(0, 12);
    const passHash = hashPassword_(customDefaultPass, salt);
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

  const cache = CacheService.getScriptCache();
  const failKey = `login_fail_${envTag}_${username}`;
  const failCount = Number(cache.get(failKey) || 0);
  if (failCount >= LOGIN_MAX_FAILS) {
    throw unauthorizedError_('ลองเข้าสู่ระบบผิดเกินกำหนด กรุณารอ 15 นาทีแล้วลองใหม่อีกครั้ง');
  }

  const recordFail_ = () => {
    cache.put(failKey, String(failCount + 1), LOGIN_LOCK_SECONDS);
  };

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
    recordFail_();
    throw unauthorizedError_('ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง');
  }
  if (matched.status !== 'ACTIVE') {
    throw unauthorizedError_('บัญชีผู้ใช้นี้ถูกระงับการใช้งาน กรุณาติดต่อ Admin');
  }

  const computedHash = hashPassword_(password, matched.salt);
  if (computedHash !== matched.passwordHash) {
    recordFail_();
    throw unauthorizedError_('ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง');
  }

  cache.remove(failKey);

  const sessionToken = 'SESS-' + Utilities.getUuid().replace(/-/g, '');
  const sessionData = {
    userId: matched.id,
    username: matched.username,
    displayName: matched.displayName,
    role: matched.role,
    envTag
  };
  cache.put(`sess_${sessionToken}`, JSON.stringify(sessionData), SESSION_TTL_SECONDS);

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
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw validationError_(`รหัสผ่านต้องมีอย่างน้อย ${MIN_PASSWORD_LENGTH} ตัวอักษร`);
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

function handleUpdateUser_(sheetId, auth, payload) {
  const userId = String(payload.userId || '').trim();
  const displayName = sanitizeCell_(payload.displayName, 80);
  const role = String(payload.role || 'USER').toUpperCase();
  const status = String(payload.status || 'ACTIVE').toUpperCase();

  if (!userId || !displayName) throw validationError_('กรุณาระบุข้อมูลผู้ใช้ให้ครบถ้วน');
  if (!['ADMIN', 'USER'].includes(role)) throw validationError_('Role ไม่ถูกต้อง');
  if (!['ACTIVE', 'DISABLED'].includes(status)) throw validationError_('Status ไม่ถูกต้อง');

  if (auth && auth.userId === userId && (role !== 'ADMIN' || status !== 'ACTIVE')) {
    throw validationError_('ไม่สามารถลดสิทธิ์หรือระงับบัญชีของตัวเองที่กำลังใช้งานอยู่ได้');
  }

  const ss = openSpreadsheet_(sheetId);
  const usersSheet = ensureUsersSheetWithDefaultAdmin_(ss);
  const rows = usersSheet.getDataRange().getValues();
  let activeAdminCount = 0;
  for (let i = 1; i < rows.length; i++) {
    if (String(rows[i][5] || '').toUpperCase() === 'ADMIN' && String(rows[i][6] || '').toUpperCase() === 'ACTIVE') {
      activeAdminCount++;
    }
  }

  for (let i = 1; i < rows.length; i++) {
    if (String(rows[i][0]) === userId) {
      const wasActiveAdmin = String(rows[i][5] || '').toUpperCase() === 'ADMIN' && String(rows[i][6] || '').toUpperCase() === 'ACTIVE';
      const willBeActiveAdmin = role === 'ADMIN' && status === 'ACTIVE';
      if (wasActiveAdmin && !willBeActiveAdmin && activeAdminCount <= 1) {
        throw validationError_('ไม่สามารถลดสิทธิ์หรือระงับผู้ดูแลระบบคนสุดท้ายของระบบได้');
      }
      usersSheet.getRange(i + 1, 5, 1, 3).setValues([[displayName, role, status]]);
      return { id: userId, displayName, role, status };
    }
  }
  throw notFoundError_('ไม่พบผู้ใช้งานที่ต้องการแก้ไข');
}

function handleResetUserPassword_(sheetId, payload) {
  const userId = String(payload.userId || '').trim();
  const newPassword = String(payload.newPassword || '');
  if (!userId || newPassword.length < MIN_PASSWORD_LENGTH) {
    throw validationError_(`รหัสผ่านใหม่ต้องมีอย่างน้อย ${MIN_PASSWORD_LENGTH} ตัวอักษร`);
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
  if (!oldPassword || newPassword.length < MIN_PASSWORD_LENGTH) {
    throw validationError_(`กรุณากรอกรหัสผ่านเดิม และรหัสผ่านใหม่อย่างน้อย ${MIN_PASSWORD_LENGTH} ตัวอักษร`);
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
  const loansSheet = ss.getSheetByName('Loans');
  if (loansSheet && loansSheet.getLastRow() > 1) {
    const loanRows = loansSheet.getDataRange().getValues();
    let ownedCount = 0;
    for (let i = 1; i < loanRows.length; i++) {
      if (String(loanRows[i][8] || '').trim() === userId) {
        ownedCount++;
      }
    }
    if (ownedCount > 0) {
      throw validationError_(`ไม่สามารถลบผู้ใช้ได้ เนื่องจากยังมีสัญญาในความดูแล ${ownedCount} รายการ กรุณาโอนสัญญาให้ผู้ใช้อื่นก่อน`);
    }
  }

  const usersSheet = ensureUsersSheetWithDefaultAdmin_(ss);
  const rows = usersSheet.getDataRange().getValues();
  let activeAdminCount = 0;
  for (let i = 1; i < rows.length; i++) {
    if (String(rows[i][5] || '').toUpperCase() === 'ADMIN' && String(rows[i][6] || '').toUpperCase() === 'ACTIVE') {
      activeAdminCount++;
    }
  }
  for (let i = rows.length - 1; i >= 1; i--) {
    if (String(rows[i][0]) === userId) {
      const wasActiveAdmin = String(rows[i][5] || '').toUpperCase() === 'ADMIN' && String(rows[i][6] || '').toUpperCase() === 'ACTIVE';
      if (wasActiveAdmin && activeAdminCount <= 1) {
        throw validationError_('ไม่สามารถลบผู้ดูแลระบบคนสุดท้ายของระบบได้');
      }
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

/* ==================== DATE & SCHEDULE HELPERS ==================== */

function pad2_(n) {
  return (n < 10 ? '0' : '') + n;
}

function daysInMonth_(y, m) {
  return new Date(y, m, 0).getDate();
}

/**
 * แปลงค่าวันที่ (Date จาก Sheets / สตริง YYYY-MM-DD แบบ ค.ศ. หรือ พ.ศ.) เป็น {y,m,d} (ค.ศ.)
 * ปี > 2400 ถือเป็น พ.ศ. และหัก 543
 */
function parseFlexDate_(val) {
  if (val === null || val === undefined || val === '') return null;
  let s;
  if (val instanceof Date) {
    s = Utilities.formatDate(val, Session.getScriptTimeZone(), 'yyyy-MM-dd');
  } else {
    s = String(val).trim();
  }
  const m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (!m) return null;
  let y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  if (y > 2400) y -= 543;
  const check = new Date(y, mo - 1, d);
  if (check.getFullYear() !== y || check.getMonth() !== mo - 1 || check.getDate() !== d) return null;
  return { y, m: mo, d };
}

function dateKey_(dt) {
  return dt.y * 10000 + dt.m * 100 + dt.d;
}

function ymdString_(dt) {
  return `${dt.y}-${pad2_(dt.m)}-${pad2_(dt.d)}`;
}

/** แปลงงวดเดือนเป็นรูปแบบ พ.ศ. 'YYYY-MM' เสมอ (รองรับ Date และสตริง) */
function normPeriod_(val) {
  if (val === null || val === undefined || val === '') return '';
  let s;
  if (val instanceof Date) {
    s = Utilities.formatDate(val, Session.getScriptTimeZone(), 'yyyy-MM');
  } else {
    s = String(val).trim();
  }
  const m = s.match(/^(\d{4})-(\d{1,2})/);
  if (!m) return s;
  let y = Number(m[1]);
  if (y < 2400) y += 543;
  return `${y}-${pad2_(Number(m[2]))}`;
}

function getTodayParts_() {
  const tz = Session.getScriptTimeZone();
  const now = new Date();
  return {
    y: Number(Utilities.formatDate(now, tz, 'yyyy')),
    m: Number(Utilities.formatDate(now, tz, 'MM')),
    d: Number(Utilities.formatDate(now, tz, 'dd'))
  };
}

/** ตรวจให้แท็บ Loans มีคอลัมน์ครบตาม LOAN_HEADERS (รวม DebtorName และ OwnerUserId) สำหรับชีตเดิม */
function ensureLoanColumns_(loansSheet) {
  if (!loansSheet) return;
  const need = LOAN_HEADERS.length;
  if (loansSheet.getMaxColumns() < need) {
    loansSheet.insertColumnsAfter(loansSheet.getMaxColumns(), need - loansSheet.getMaxColumns());
  }
  if (loansSheet.getLastRow() >= 1) {
    for (let col = 8; col <= need; col++) {
      const cell = loansSheet.getRange(1, col);
      if (String(cell.getValue()).trim() !== LOAN_HEADERS[col - 1]) {
        cell.setValue(LOAN_HEADERS[col - 1]).setFontWeight('bold');
      }
    }
  }
}

/** บังคับคอลัมน์วันที่/งวดให้เป็นข้อความ เพื่อกัน Google Sheets แปลงเป็น Date อัตโนมัติ */
function applyTextFormats_(loansSheet, txSheet) {
  try {
    if (loansSheet && loansSheet.getMaxRows() > 1) {
      loansSheet.getRange(2, 6, loansSheet.getMaxRows() - 1, 1).setNumberFormat('@');
    }
    if (txSheet && txSheet.getMaxRows() > 1) {
      txSheet.getRange(2, 5, txSheet.getMaxRows() - 1, 2).setNumberFormat('@');
    }
  } catch (e) {
    console.warn('applyTextFormats_ failed:', e);
  }
}

/**
 * สร้างตารางงวดดอกเบี้ยของสัญญา
 * - งวดแรก = เดือนถัดจากเดือนเริ่มสัญญา ตรงวันครบกำหนด (dueDay)
 * - ฐานคิดดอกเบี้ย ณ วันครบกำหนด = เงินต้น - ยอดคืนเงินต้นที่ลงวันที่ "ก่อน" วันครบกำหนดนั้น
 * - หยุดเมื่อฐาน <= 0 หรือเลยวันนี้ (สัญญา CLOSED หยุดที่วันที่ล่าสุดของรายการในสัญญา)
 */
function buildSchedule_(loan, loanTxs, status) {
  const start = parseFlexDate_(loan.startDate);
  if (!start) return [];
  const today = getTodayParts_();
  let limitKey = dateKey_(today);

  const repayments = loanTxs
    .filter(t => t.txType === 'REPAYMENT' && t.dateParts)
    .map(t => ({ key: dateKey_(t.dateParts), amount: t.amount }));

  if (status === 'CLOSED') {
    const keys = loanTxs.filter(t => t.dateParts).map(t => dateKey_(t.dateParts));
    if (keys.length) {
      limitKey = Math.min(limitKey, Math.max.apply(null, keys));
    }
  }

  const interestTxs = loanTxs.filter(t => t.txType === 'INTEREST');
  const schedule = [];
  let y = start.y;
  let m = start.m;
  for (let i = 0; i < 600; i++) {
    m += 1;
    if (m > 12) { m = 1; y += 1; }
    const d = Math.min(loan.dueDay, daysInMonth_(y, m));
    const due = { y, m, d };
    const dueKey = dateKey_(due);
    if (dueKey > limitKey) break;

    const repaidBefore = repayments
      .filter(r => r.key < dueKey)
      .reduce((s, r) => s + r.amount, 0);
    const base = loan.principal - repaidBefore;
    if (base <= 0) break;

    const period = `${y + 543}-${pad2_(m)}`;
    const interest = Math.round(base * loan.monthlyRate * 100) / 100;
    const received = interestTxs
      .filter(t => t.periodMonth === period)
      .reduce((s, t) => s + t.amount, 0);
    const status2 = received >= interest - 0.005 ? 'PAID' : (received > 0 ? 'PARTIAL' : 'UNPAID');
    schedule.push({
      period,
      dueDate: ymdString_(due),
      principalBase: base,
      interest,
      received,
      status: status2
    });
  }
  return schedule;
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

  ensureLoanColumns_(loansSheet);
  const loanRows = loansSheet && loansSheet.getLastRow() > 1
    ? loansSheet.getRange(2, 1, loansSheet.getLastRow() - 1, LOAN_HEADERS.length).getValues()
    : [];
  const txRows = txSheet && txSheet.getLastRow() > 1
    ? txSheet.getRange(2, 1, txSheet.getLastRow() - 1, 9).getValues()
    : [];

  const userDisplayMap = {};
  if (usersSheet && usersSheet.getLastRow() > 1) {
    usersSheet.getRange(2, 1, usersSheet.getLastRow() - 1, 8).getValues().forEach(u => {
      const uid = String(u[0] || '').trim();
      if (uid) userDisplayMap[uid] = String(u[4] || u[1] || uid);
    });
  }

  const isAdminUser = auth && auth.role === 'ADMIN';
  const visibleLoanRows = isAdminUser
    ? loanRows
    : loanRows.filter(r => String(r[8] || '').trim() === auth.userId);

  const envTxs = txRows
    .filter(r => String(r[1]).toUpperCase() === envTag)
    .map(r => {
      const dateParts = parseFlexDate_(r[4]);
      return {
        id: String(r[0]),
        loanId: String(r[2]),
        txType: String(r[3]).toUpperCase(),
        txDate: dateParts ? ymdString_(dateParts) : formatDateCell_(r[4]),
        dateParts,
        periodMonth: normPeriod_(r[5]),
        amount: Number(r[6]) || 0,
        note: String(r[7] || '')
      };
    });
  const currentPeriod = getCurrentThaiPeriod_();

  const loans = visibleLoanRows.map(r => {
    const id = String(r[0]);
    const ownerUserId = String(r[8] || '').trim();
    const principal = Number(r[2]) || 0;
    const monthlyRate = Number(r[3]) || 0;
    const dueDay = Number(r[4]) || 1;
    const status = String(r[6] || 'ACTIVE').toUpperCase();
    const startParts = parseFlexDate_(r[5]);
    const loanTxs = envTxs.filter(t => t.loanId === id);

    const repaid = loanTxs
      .filter(t => t.txType === 'REPAYMENT')
      .reduce((sum, t) => sum + t.amount, 0);
    const interestReceived = loanTxs
      .filter(t => t.txType === 'INTEREST')
      .reduce((sum, t) => sum + t.amount, 0);
    const paidThisPeriod = loanTxs.some(
      t => t.txType === 'INTEREST' && t.periodMonth === currentPeriod
    );
    const balance = Math.max(0, principal - repaid);

    const schedule = buildSchedule_(
      { startDate: r[5], principal, monthlyRate, dueDay },
      loanTxs,
      status
    );
    const interestAccrued = schedule.reduce((s, x) => s + x.interest, 0);

    return {
      id,
      contractName: String(r[1]),
      debtorName: String(r[7] || ''),
      ownerUserId,
      ownerDisplayName: ownerUserId ? (userDisplayMap[ownerUserId] || ownerUserId) : '',
      principal,
      monthlyRate,
      dueDay,
      startDate: startParts ? ymdString_(startParts) : formatDateCell_(r[5]),
      repaid,
      balance,
      currentMonthlyInterest: status === 'CLOSED' ? 0 : Math.round(balance * monthlyRate * 100) / 100,
      interestAccrued: Math.round(interestAccrued * 100) / 100,
      interestReceived: Math.round(interestReceived * 100) / 100,
      interestOutstanding: Math.round(Math.max(0, interestAccrued - interestReceived) * 100) / 100,
      installmentCount: schedule.length,
      schedule,
      paidThisPeriod,
      status
    };
  });

  const visibleLoanIds = {};
  loans.forEach(l => { visibleLoanIds[l.id] = true; });

  const transactions = envTxs
    .filter(t => isAdminUser || visibleLoanIds[t.loanId])
    .sort((a, b) => {
      const ka = a.dateParts ? dateKey_(a.dateParts) : 0;
      const kb = b.dateParts ? dateKey_(b.dateParts) : 0;
      return kb - ka;
    })
    .map(t => ({
      id: t.id,
      loanId: t.loanId,
      txType: t.txType,
      txDate: t.txDate,
      periodMonth: t.periodMonth,
      amount: t.amount,
      note: t.note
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
    transactionsCount: transactions.length
  };
}

/* ==================== LOAN & TRANSACTION HANDLERS ==================== */

function validateLoanPayload_(payload) {
  const contractName = sanitizeCell_(payload.contractName, 120);
  const principal = Number(payload.principal);
  const monthlyRate = Number(payload.monthlyRate);
  const dueDay = Number(payload.dueDay);
  const debtorName = sanitizeCell_(payload.debtorName, 200);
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
  if (!parseFlexDate_(startDate)) {
    throw validationError_('รูปแบบวันที่เริ่มสัญญาไม่ถูกต้อง (ต้องเป็น YYYY-MM-DD)');
  }

  return { contractName, debtorName, principal, monthlyRate, dueDay, startDate };
}

function handleAddLoan_(sheetId, payload, auth) {
  const v = validateLoanPayload_(payload);
  const ss = openSpreadsheet_(sheetId);
  const loansSheet = ss.getSheetByName('Loans');
  if (!loansSheet) throw notFoundError_('ไม่พบแท็บ Loans กรุณากดตั้งค่าฐานข้อมูลในหน้า Admin');

  const isAdminUser = auth && auth.role === 'ADMIN';
  const requestedOwner = sanitizeCell_(payload.ownerUserId, 40);
  const ownerUserId = (isAdminUser && requestedOwner) ? requestedOwner : (auth ? auth.userId : '');

  const id = 'LN-' + Utilities.getUuid().slice(0, 6).toUpperCase();
  const newRow = loansSheet.getLastRow() + 1;
  loansSheet.getRange(newRow, 6).setNumberFormat('@');
  ensureLoanColumns_(loansSheet);
  loansSheet.getRange(newRow, 1, 1, LOAN_HEADERS.length).setValues([[
    id,
    v.contractName,
    v.principal,
    v.monthlyRate,
    v.dueDay,
    v.startDate,
    'ACTIVE',
    v.debtorName,
    ownerUserId
  ]]);
  return { id, contractName: v.contractName, principal: v.principal, ownerUserId };
}

function handleUpdateLoan_(sheetId, payload, auth) {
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

  const isAdminUser = auth && auth.role === 'ADMIN';
  const rows = loansSheet.getDataRange().getValues();
  for (let i = 1; i < rows.length; i++) {
    if (String(rows[i][0]) === loanId) {
      const currentOwnerId = String(rows[i][8] || '').trim();
      if (!isAdminUser && currentOwnerId !== auth.userId) {
        throw forbiddenError_('คุณไม่มีสิทธิ์แก้ไขสัญญานี้');
      }
      const requestedOwner = payload.ownerUserId !== undefined ? sanitizeCell_(payload.ownerUserId, 40) : currentOwnerId;
      const nextOwnerId = isAdminUser ? requestedOwner : currentOwnerId;

      loansSheet.getRange(i + 1, 6).setNumberFormat('@');
      ensureLoanColumns_(loansSheet);
      loansSheet.getRange(i + 1, 2, 1, LOAN_HEADERS.length - 1).setValues([[
        v.contractName,
        v.principal,
        v.monthlyRate,
        v.dueDay,
        v.startDate,
        status,
        v.debtorName,
        nextOwnerId
      ]]);
      return { id: loanId, contractName: v.contractName, status, ownerUserId: nextOwnerId };
    }
  }
  throw notFoundError_('ไม่พบรหัสสัญญาที่ต้องการแก้ไข');
}

function handleDeleteLoan_(sheetId, envTag, payload, auth) {
  const loanId = String(payload.loanId || '').trim();
  const deleteTransactions = Boolean(payload.deleteTransactions);
  if (!loanId) throw validationError_('กรุณาระบุรหัสสัญญา');

  const ss = openSpreadsheet_(sheetId);
  const loansSheet = ss.getSheetByName('Loans');
  const txSheet = ss.getSheetByName('Transactions');
  if (!loansSheet) throw notFoundError_('ไม่พบแท็บ Loans');

  const isAdminUser = auth && auth.role === 'ADMIN';
  let deleted = false;
  const loanRows = loansSheet.getDataRange().getValues();
  for (let i = loanRows.length - 1; i >= 1; i--) {
    if (String(loanRows[i][0]) === loanId) {
      const currentOwnerId = String(loanRows[i][8] || '').trim();
      if (!isAdminUser && currentOwnerId !== auth.userId) {
        throw forbiddenError_('คุณไม่มีสิทธิ์ลบสัญญานี้');
      }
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

function handleUpdateLoanStatus_(sheetId, payload, auth) {
  const loanId = String(payload.loanId || '').trim();
  const status = String(payload.status || '').toUpperCase();
  if (!loanId || !['ACTIVE', 'CLOSED'].includes(status)) {
    throw validationError_('สถานะสัญญาต้องเป็น ACTIVE หรือ CLOSED เท่านั้น');
  }

  const ss = openSpreadsheet_(sheetId);
  const loansSheet = ss.getSheetByName('Loans');
  if (!loansSheet) throw notFoundError_('ไม่พบแท็บ Loans');

  const isAdminUser = auth && auth.role === 'ADMIN';
  const rows = loansSheet.getDataRange().getValues();
  for (let i = 1; i < rows.length; i++) {
    if (String(rows[i][0]) === loanId) {
      const currentOwnerId = String(rows[i][8] || '').trim();
      if (!isAdminUser && currentOwnerId !== auth.userId) {
        throw forbiddenError_('คุณไม่มีสิทธิ์เปลี่ยนสถานะสัญญานี้');
      }
      loansSheet.getRange(i + 1, 7).setValue(status);
      return { id: loanId, status };
    }
  }

  throw notFoundError_('ไม่พบรหัสสัญญาที่ต้องการอัปเดต');
}

/** คำนวณยอดคืนเงินต้นรวมของสัญญา (เฉพาะ env นี้) โดยไม่นับ txId ที่ระบุ */
function sumRepaymentsExcluding_(txRows, envTag, loanId, excludeTxId) {
  let sum = 0;
  for (let i = 1; i < txRows.length; i++) {
    const r = txRows[i];
    if (String(r[1]).toUpperCase() !== envTag) continue;
    if (String(r[2]) !== loanId) continue;
    if (String(r[3]).toUpperCase() !== 'REPAYMENT') continue;
    if (excludeTxId && String(r[0]) === excludeTxId) continue;
    sum += Number(r[6]) || 0;
  }
  return sum;
}

function findLoanRow_(loansSheet, loanId) {
  const rows = loansSheet.getDataRange().getValues();
  for (let i = 1; i < rows.length; i++) {
    if (String(rows[i][0]) === loanId) {
      return {
        rowIndex: i + 1,
        principal: Number(rows[i][2]) || 0,
        status: String(rows[i][6] || 'ACTIVE').toUpperCase(),
        ownerUserId: String(rows[i][8] || '').trim()
      };
    }
  }
  return null;
}

/**
 * ซิงก์สถานะสัญญาตามเงินต้นคงเหลือ
 * - เงินต้นคงเหลือ <= 0 → CLOSED
 * - เงินต้นคงเหลือ > 0 และสัญญาเคย CLOSED → ACTIVE (กรณีแก้ไข/ลบรายการคืนเงินต้น)
 */
function syncLoanStatus_(ss, envTag, loanId) {
  const loansSheet = ss.getSheetByName('Loans');
  const txSheet = ss.getSheetByName('Transactions');
  if (!loansSheet || !txSheet) return null;
  const loan = findLoanRow_(loansSheet, loanId);
  if (!loan) return null;
  const txRows = txSheet.getDataRange().getValues();
  const repaid = sumRepaymentsExcluding_(txRows, envTag, loanId, '');
  const balance = loan.principal - repaid;
  let newStatus = loan.status;
  if (balance <= 0) newStatus = 'CLOSED';
  else if (loan.status === 'CLOSED') newStatus = 'ACTIVE';
  if (newStatus !== loan.status) {
    loansSheet.getRange(loan.rowIndex, 7).setValue(newStatus);
  }
  return newStatus;
}

function normalizeTxInput_(payload, requireDateParse) {
  const txType = String(payload.txType || '').toUpperCase();
  const amount = Number(payload.amount);
  const txDateRaw = sanitizeCell_(payload.txDate, 20) ||
    Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd');
  const dateParts = parseFlexDate_(txDateRaw);
  if (!['INTEREST', 'REPAYMENT'].includes(txType)) {
    throw validationError_('ประเภทรายการไม่ถูกต้อง');
  }
  if (!Number.isFinite(amount) || amount <= 0 || amount > 100000000) {
    throw validationError_('ยอดเงินต้องมากกว่า 0 บาท');
  }
  if (!dateParts) {
    throw validationError_('รูปแบบวันที่ไม่ถูกต้อง (ต้องเป็น YYYY-MM-DD)');
  }
  const rawPeriod = sanitizeCell_(payload.periodMonth, 20);
  let periodMonth = normPeriod_(rawPeriod);
  if (rawPeriod && !/^\d{4}-(0[1-9]|1[0-2])$/.test(periodMonth)) {
    throw validationError_('รูปแบบงวดเดือนไม่ถูกต้อง (เช่น 2569-12)');
  }
  if (!periodMonth) periodMonth = `${dateParts.y + 543}-${pad2_(dateParts.m)}`;
  return { txType, amount, txDate: txDateRaw, periodMonth };
}

function handleAddTransaction_(sheetId, envTag, payload, auth) {
  const loanId = sanitizeCell_(payload.loanId, 40);
  const v = normalizeTxInput_(payload);
  const rawNote = sanitizeCell_(payload.note, 160);
  const note = auth && auth.username ? `${rawNote ? rawNote + ' ' : ''}[โดย ${auth.username}]` : rawNote;
  const refRaw = String(payload.refCode || '').trim();

  if (!loanId) throw validationError_('กรุณาระบุสัญญาเงินกู้');

  const ss = openSpreadsheet_(sheetId);
  const loansSheet = ss.getSheetByName('Loans');
  const txSheet = ss.getSheetByName('Transactions');
  if (!loansSheet || !txSheet) throw notFoundError_('ไม่พบแท็บ Loans/Transactions กรุณากดตั้งค่าฐานข้อมูลในหน้า Admin');

  const loan = findLoanRow_(loansSheet, loanId);
  if (!loan) throw notFoundError_('ไม่พบสัญญาเงินกู้ที่เลือก');
  const isAdminUser = auth && auth.role === 'ADMIN';
  if (!isAdminUser && loan.ownerUserId !== auth.userId) {
    throw forbiddenError_('คุณไม่มีสิทธิ์บันทึกรายการในสัญญานี้');
  }

  if (v.txType === 'REPAYMENT') {
    const repaid = sumRepaymentsExcluding_(txSheet.getDataRange().getValues(), envTag, loanId, '');
    const remaining = loan.principal - repaid;
    if (v.amount > remaining + 0.005) {
      throw validationError_(`ยอดคืนเงินต้นเกินเงินต้นคงเหลือ (คงเหลือ ${remaining.toLocaleString('en-US')} บาท)`);
    }
  }

  const id = 'TX-' + Utilities.getUuid().slice(0, 8).toUpperCase();
  const newRow = txSheet.getLastRow() + 1;
  if (newRow > txSheet.getMaxRows()) {
    txSheet.insertRowsAfter(txSheet.getMaxRows(), newRow - txSheet.getMaxRows());
  }
  txSheet.getRange(newRow, 5, 1, 2).setNumberFormat('@');
  txSheet.getRange(newRow, 1, 1, 9).setValues([[
    id,
    envTag,
    loanId,
    v.txType,
    v.txDate,
    v.periodMonth,
    v.amount,
    sanitizeCell_(note, 200),
    sha256Hex_(refRaw)
  ]]);

  let loanStatus = loan.status;
  if (v.txType === 'REPAYMENT') {
    loanStatus = syncLoanStatus_(ss, envTag, loanId) || loan.status;
  }

  return { id, loanId, txType: v.txType, amount: v.amount, loanStatus };
}

/** บันทึกรับดอกเบี้ยหลายงวดในครั้งเดียว (เขียนชีตครั้งเดียว เร็วกว่าบันทึกทีละรายการมาก) */
function handleAddTransactionsBatch_(sheetId, envTag, payload, auth) {
  const items = Array.isArray(payload.items) ? payload.items : [];
  if (!items.length) throw validationError_('ไม่มีรายการที่ต้องการบันทึก');
  if (items.length > MAX_BATCH_ITEMS) {
    throw validationError_(`บันทึกได้ครั้งละไม่เกิน ${MAX_BATCH_ITEMS} รายการ`);
  }

  const ss = openSpreadsheet_(sheetId);
  const loansSheet = ss.getSheetByName('Loans');
  const txSheet = ss.getSheetByName('Transactions');
  if (!loansSheet || !txSheet) throw notFoundError_('ไม่พบแท็บ Loans/Transactions กรุณากดตั้งค่าฐานข้อมูลในหน้า Admin');

  const isAdminUser = auth && auth.role === 'ADMIN';
  const loanOwners = {};
  loansSheet.getDataRange().getValues().slice(1).forEach(r => {
    loanOwners[String(r[0])] = String(r[8] || '').trim();
  });

  const userTag = auth && auth.username ? ` [โดย ${auth.username}]` : '';
  const rows = items.map((it, idx) => {
    const loanId = sanitizeCell_(it.loanId, 40);
    if (!loanId || !(loanId in loanOwners)) {
      throw validationError_(`รายการที่ ${idx + 1}: ไม่พบสัญญาเงินกู้`);
    }
    if (!isAdminUser && loanOwners[loanId] !== auth.userId) {
      throw forbiddenError_(`รายการที่ ${idx + 1}: คุณไม่มีสิทธิ์บันทึกรายการในสัญญานี้`);
    }
    let v;
    try {
      v = normalizeTxInput_({
        txType: 'INTEREST',
        amount: it.amount,
        txDate: it.txDate,
        periodMonth: it.periodMonth
      });
    } catch (e) {
      throw validationError_(`รายการที่ ${idx + 1}: ${e.message}`);
    }
    const note = sanitizeCell_(sanitizeCell_(it.note, 160) + userTag, 200);
    return [
      'TX-' + Utilities.getUuid().slice(0, 8).toUpperCase(),
      envTag,
      loanId,
      v.txType,
      v.txDate,
      v.periodMonth,
      v.amount,
      note,
      ''
    ];
  });

  const startRow = txSheet.getLastRow() + 1;
  const needLastRow = startRow + rows.length - 1;
  if (needLastRow > txSheet.getMaxRows()) {
    txSheet.insertRowsAfter(txSheet.getMaxRows(), needLastRow - txSheet.getMaxRows());
  }
  txSheet.getRange(startRow, 5, rows.length, 2).setNumberFormat('@');
  txSheet.getRange(startRow, 1, rows.length, 9).setValues(rows);
  return { count: rows.length, total: rows.reduce((s, r) => s + r[6], 0) };
}

function handleUpdateTransaction_(sheetId, envTag, payload, auth) {
  const txId = String(payload.txId || '').trim();
  if (!txId) throw validationError_('กรุณาระบุรหัสรายการ');
  const v = normalizeTxInput_(payload);

  const ss = openSpreadsheet_(sheetId);
  const loansSheet = ss.getSheetByName('Loans');
  const txSheet = ss.getSheetByName('Transactions');
  if (!loansSheet || !txSheet) throw notFoundError_('ไม่พบแท็บ Loans/Transactions');

  const rows = txSheet.getDataRange().getValues();
  for (let i = 1; i < rows.length; i++) {
    if (String(rows[i][0]) === txId && String(rows[i][1]).toUpperCase() === envTag) {
      const loanId = String(rows[i][2]);
      const loan = findLoanRow_(loansSheet, loanId);
      if (!loan) throw notFoundError_('ไม่พบสัญญาเงินกู้ของรายการนี้');
      const isAdminUser = auth && auth.role === 'ADMIN';
      if (!isAdminUser && loan.ownerUserId !== auth.userId) {
        throw forbiddenError_('คุณไม่มีสิทธิ์แก้ไขรายการของสัญญานี้');
      }

      if (v.txType === 'REPAYMENT') {
        const others = sumRepaymentsExcluding_(rows, envTag, loanId, txId);
        const remaining = loan.principal - others;
        if (v.amount > remaining + 0.005) {
          throw validationError_(`ยอดคืนเงินต้นเกินเงินต้นคงเหลือ (คงเหลือ ${remaining.toLocaleString('en-US')} บาท)`);
        }
      }

      const baseNote = sanitizeCell_(payload.note, 160)
        .replace(/\s*\[(โดย|แก้ไขโดย)[^\]]*\]/g, '')
        .trim();
      const note = auth && auth.username
        ? `${baseNote ? baseNote + ' ' : ''}[แก้ไขโดย ${auth.username}]`
        : baseNote;

      const rowNo = i + 1;
      txSheet.getRange(rowNo, 5, 1, 2).setNumberFormat('@');
      txSheet.getRange(rowNo, 4, 1, 6).setValues([[
        v.txType,
        v.txDate,
        v.periodMonth,
        v.amount,
        sanitizeCell_(note, 200),
        rows[i][8]
      ]]);

      const loanStatus = syncLoanStatus_(ss, envTag, loanId) || loan.status;
      return { id: txId, loanId, txType: v.txType, amount: v.amount, loanStatus };
    }
  }
  throw notFoundError_('ไม่พบรายการธุรกรรมที่ต้องการแก้ไข');
}

function handleDeleteTransaction_(sheetId, envTag, payload, auth) {
  const txId = String(payload.txId || '').trim();
  if (!txId) throw validationError_('กรุณาระบุรหัสรายการ');

  const ss = openSpreadsheet_(sheetId);
  const loansSheet = ss.getSheetByName('Loans');
  const txSheet = ss.getSheetByName('Transactions');
  if (!txSheet) throw notFoundError_('ไม่พบแท็บ Transactions');

  const isAdminUser = auth && auth.role === 'ADMIN';
  const rows = txSheet.getDataRange().getValues();
  for (let i = rows.length - 1; i >= 1; i--) {
    if (String(rows[i][0]) === txId && String(rows[i][1]).toUpperCase() === envTag) {
      const loanId = String(rows[i][2]);
      if (!isAdminUser) {
        const loan = loansSheet ? findLoanRow_(loansSheet, loanId) : null;
        if (!loan || loan.ownerUserId !== auth.userId) {
          throw forbiddenError_('คุณไม่มีสิทธิ์ลบรายการของสัญญานี้');
        }
      }
      const wasRepayment = String(rows[i][3]).toUpperCase() === 'REPAYMENT';
      txSheet.deleteRow(i + 1);
      if (wasRepayment) syncLoanStatus_(ss, envTag, loanId);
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

  ensureLoanColumns_(loansSheet);
  ensureUsersSheetWithDefaultAdmin_(ss);
  ensureLogsSheet_(ss);
  applyTextFormats_(loansSheet, txSheet);

  let seeded = false;
  if (Boolean(payload.seedDemo) && loansSheet.getLastRow() <= 1) {
    const initialLoans = [
      ['LN-001', 'รายการที่ 1 (สัญญาเงินกู้ 150,000 บ.)', 150000, 0.03, 7, '2567-09-07', 'ACTIVE', 'พี่ปู', 'USR-001'],
      ['LN-002', 'รายการที่ 2 (สัญญาเงินกู้ 50,000 บ.)', 50000, 0.03, 25, '2568-06-25', 'CLOSED', 'พี่ปู', 'USR-001'],
      ['LN-003', 'รายการที่ 3 (สัญญาเงินกู้ 50,000 บ.)', 50000, 0.03, 30, '2568-10-30', 'CLOSED', 'พี่ปู', 'USR-001'],
      ['LN-004', 'รายการที่ 4 (สัญญาเงินกู้ 40,000 บ.)', 40000, 0.03, 25, '2569-02-25', 'CLOSED', 'พี่ปู', 'USR-001'],
      ['LN-005', 'รายการที่ 5 (สัญญาเงินกู้ 30,000 บ.)', 30000, 0.03, 25, '2569-06-25', 'CLOSED', 'พี่ปู', 'USR-001'],
      ['LN-006', 'รายการที่ 6 (สัญญาเงินกู้ 200,000 บ.)', 200000, 0.03, 29, '2569-11-29', 'ACTIVE', 'พี่ปู', 'USR-001']
    ];
    loansSheet.getRange(2, 1, initialLoans.length, LOAN_HEADERS.length).setValues(initialLoans);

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

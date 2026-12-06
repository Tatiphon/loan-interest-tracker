# SYSTEM_SPEC: ระบบจัดการสัญญาเงินกู้และดอกเบี้ยรับ (Loan & Monthly Interest Tracker)

## 1. Architecture & Tech Stack
- **Frontend:** HTML5, Tailwind CSS (CDN), Vanilla JavaScript, SweetAlert2
  - `index.html`: โครงสร้างหน้าเว็บหลัก แบ่งเป็น 2 แท็บ (`ภาพรวม & บันทึกรายการ` และ `จัดการหลังบ้าน (Admin)`)
  - `config.js`: ตั้งค่า Web App URL สำหรับแยกสภาพแวดล้อม `uat` และ `production`
  - `app.js`: ลอจิกฝั่ง Frontend (API, แจ้งเตือนครบกำหนดชำระ, ตัวกรองสัญญา/ธุรกรรม, Export CSV, จัดการหลังบ้าน CRUD)
- **Backend API:** Google Apps Script (`gas/Code.gs`) Deploy เป็น Web App (HTTPS)
- **Database:** Google Sheets (แยกแท็บ `Loans` และ `Transactions`)
- **Hosting / Deployment:** GitHub (`uat` / `main`) + Vercel

## 2. Google Sheets Database Schema
### Tab: `Loans` (Row 1 Headers)
| Column | Type | Description |
|---|---|---|
| `ID` | String | รหัสสัญญา เช่น `LN-001` หรือ `LN-XXXXXX` |
| `ContractName` | String | ชื่อ/รายละเอียดสัญญา |
| `Principal` | Number | เงินต้นเริ่มต้น (บาท) |
| `MonthlyRate` | Number | อัตราดอกเบี้ยต่อเดือน เช่น `0.03` (สำหรับ 3%) |
| `DueDay` | Number | วันครบกำหนดชำระทุกเดือน (`1` - `31`) |
| `StartDate` | String (`YYYY-MM-DD`) | วันที่เริ่มสัญญา |
| `Status` | String | `ACTIVE` หรือ `CLOSED` |

### Tab: `Transactions` (Row 1 Headers)
| Column | Type | Description |
|---|---|---|
| `ID` | String | รหัสธุรกรรม เช่น `TX-XXXXXXXX` |
| `Env` | String | `UAT` หรือ `PROD` |
| `LoanID` | String | รหัสสัญญาที่อ้างอิง (`Loans.ID`) |
| `TxType` | String | `INTEREST` (รับดอกเบี้ย) หรือ `REPAYMENT` (คืนเงินต้น) |
| `TxDate` | String (`YYYY-MM-DD`) | วันที่รับเงิน |
| `PeriodMonth` | String | งวดเดือน/ปี เช่น `2569-12` |
| `Amount` | Number | จำนวนเงิน (บาท) |
| `Note` | String | หมายเหตุ |
| `RefHash` | String | SHA-256 hash ของรหัสอ้างอิงที่อ่อนไหว (ไม่ส่งกลับ Frontend) |

## 3. Supported API Actions (`gas/Code.gs`)
- **GET (`doGet`):**
  - `getDashboard`: ดึงข้อมูลสรุปสัญญา ประวัติธุรกรรมล่าสุด 200 รายการ สถานะการจ่ายดอกเบี้ยงวดปัจจุบัน และสถานะระบบ
- **POST (`doPost`):**
  - `addLoan`: สร้างสัญญาเงินกู้ใหม่
  - `updateLoan`: แก้ไขรายละเอียดสัญญา (ชื่อสัญญา, เงินต้น, อัตราดอกเบี้ย, วันครบกำหนด, วันเริ่มสัญญา, สถานะ)
  - `deleteLoan`: ลบสัญญา (เลือกได้ว่าลบธุรกรรมที่เกี่ยวข้องด้วยหรือไม่)
  - `updateLoanStatus`: เปลี่ยนสถานะ `ACTIVE` / `CLOSED`
  - `addTransaction`: บันทึกรับดอกเบี้ยหรือคืนเงินต้น
  - `deleteTransaction`: ลบรายการธุรกรรมที่บันทึกผิด
  - `initDatabase`: สร้างแท็บ `Loans` และ `Transactions` บน Google Sheets อัตโนมัติ (รองรับ `seedDemo: true` เพื่อนำเข้าข้อมูลตั้งต้น 6 สัญญา)

## 4. Google Apps Script Configuration (`Script Properties`)
ตั้งค่าใน `Project Settings > Script Properties` ของ Google Apps Script:
- `SHEET_ID_UAT` — Google Sheet ID สำหรับสภาพแวดล้อมทดสอบ
- `SHEET_ID_PROD` — Google Sheet ID สำหรับใช้งานจริง
- `API_TOKEN_UAT` — API Token สำหรับ UAT
- `API_TOKEN_PROD` — API Token สำหรับ Production

## 5. Coding & Security Rules
- ค่าเริ่มต้นของสภาพแวดล้อมในหน้าเว็บต้องเป็น `uat` เสมอ
- ห้าม Hardcode API Token หรือ Secret ไว้ในโค้ด Frontend; ให้อ่านจาก Input ของผู้ใช้และเก็บชั่วคราวใน `sessionStorage` แยกตาม Environment
- ป้องกัน XSS โดยใช้ `textContent` ในการสร้าง DOM แทน `innerHTML` เมื่อแสดงข้อมูลจากผู้ใช้/ชีต
- Backend (`gas/Code.gs`) ต้องตรวจสอบ `API_TOKEN` ผ่าน `ScriptProperties`, ป้องกัน Formula Injection (`=`, `+`, `-`, `@`, `\t`, `\r`) ก่อนเขียนลงชีต, และใช้ `LockService` ป้องกัน Race Condition ใน `doPost`

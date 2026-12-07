# SYSTEM_SPEC: ระบบจัดการสัญญาเงินกู้และดอกเบี้ยรับ (Loan & Monthly Interest Tracker)

## 1. Architecture & Tech Stack
- **Frontend:** HTML5, Tailwind CSS (CDN), Vanilla JavaScript, SweetAlert2 (Hosted on GitHub Pages)
  - `index.html`: หน้า Login, หน้า Dashboard แยกสิทธิ์ User/Admin, และแท็บจัดการหลังบ้าน (Admin)
  - `config.js`: ตั้งค่า Web App URL เริ่มต้นสำหรับ `uat` และ `production` (สามารถ override ได้จากหน้า Admin)
  - `app.js`: ลอจิกฝั่ง Frontend (Authentication, Role-Based UI, แจ้งเตือนครบกำหนดชำระ, ตัวกรอง, Export CSV, จัดการผู้ใช้/สัญญา, ทดสอบเชื่อมต่อ Google Sheets)
- **Backend API:** Google Apps Script (`gas/Code.gs`) Deploy เป็น Web App (HTTPS)
- **Database:** Google Sheets (แท็บ `Loans`, `Transactions`, และ `Users`)

## 2. Google Sheets Database Schema
### Tab: `Loans` (Row 1 Headers)
`ID` | `ContractName` | `Principal` | `MonthlyRate` | `DueDay` | `StartDate` | `Status` (`ACTIVE` / `CLOSED`) | `DebtorName` | `OwnerUserId`

### Tab: `Transactions` (Row 1 Headers)
`ID` | `Env` (`UAT` / `PROD`) | `LoanID` | `TxType` (`INTEREST` / `REPAYMENT`) | `TxDate` | `PeriodMonth` | `Amount` | `Note` | `RefHash`

### Tab: `Users` (Row 1 Headers)
`ID` | `Username` | `PasswordHash` (Salted SHA-256) | `Salt` | `DisplayName` | `Role` (`ADMIN` / `USER`) | `Status` (`ACTIVE` / `DISABLED`) | `CreatedAt`

## 3. Role-Based Access Control (RBAC)
- **`USER` Dashboard:** เห็นเฉพาะสัญญาและธุรกรรมของตนเอง (`OwnerUserId`), สร้าง/แก้ไข/ปิดยอด/ลบสัญญาของตนเอง, ดู KPI, แจ้งเตือนครบกำหนดชำระ, บันทึกรับดอกเบี้ย/คืนเงินต้นในสัญญาของตนเอง, เปลี่ยนรหัสผ่านตนเอง
- **`ADMIN` Dashboard + Admin Panel:**
  - เห็นสัญญาและธุรกรรมทั้งหมดในระบบ, กำหนด/โอนย้ายเจ้าของสัญญา (`OwnerUserId`), แก้ไข/ลบธุรกรรม
  - เชื่อมต่อและทดสอบ Google Sheets จริง (`checkConnection`), สร้างแท็บฐานข้อมูล (`initDatabase`), นำเข้าข้อมูลตั้งต้น
  - จัดการผู้ใช้งานและรหัสผ่าน (`getUsers`, `addUser`, `updateUser`, `resetUserPassword`, `deleteUser`)

## 4. Google Apps Script Configuration (`Script Properties`)
- `SHEET_ID_UAT`, `SHEET_ID_PROD` — Google Sheet ID ของ UAT และ Production
- `API_TOKEN_UAT`, `API_TOKEN_PROD` — Master API Token สำหรับ Admin Setup/Recovery
- `ADMIN_DEFAULT_PASS` *(ไม่บังคับ)* — รหัสผ่านเริ่มต้นของ `admin` เมื่อสร้างแท็บ `Users` ครั้งแรก (ค่าเริ่มต้นคือ `admin1234`)

## การคำนวณดอกเบี้ยตามการคืนเงินต้น (schedule)

- งวดดอกเบี้ยแรก = เดือนถัดจากเดือนเริ่มสัญญา ตรงวันครบกำหนด (`DueDay`) แล้วทุกเดือนจนถึงวันนี้
  (สัญญา `CLOSED` นับถึงวันที่ล่าสุดของรายการในสัญญานั้น)
- ฐานคิดดอกเบี้ยของงวดวันที่ D = เงินต้น − ผลรวมรายการ `REPAYMENT` ที่ลงวันที่ **ก่อน** D
  (คืนเงินต้นวันเดียวกับวันครบกำหนดยังไม่ลดดอกเบี้ยของงวดนั้น) และหยุดเมื่อฐาน ≤ 0
- `getDashboard` คืนต่อสัญญา: `schedule[]` (period, dueDate, principalBase, interest, received, status),
  `interestAccrued` (ตามสัญญา), `interestReceived` (ที่บันทึกจริง), `interestOutstanding` (ค้างรับ), `installmentCount`
- วันที่รองรับทั้ง ค.ศ. และ พ.ศ. (ปี > 2400 ถือเป็น พ.ศ.); `PeriodMonth` normalize เป็น พ.ศ. `YYYY-MM`
- คอลัมน์ `StartDate`, `TxDate`, `PeriodMonth` ถูกตั้งเป็นข้อความ (`@`) กัน Google Sheets แปลงเป็น Date

## Action เพิ่มเติม

| Action | สิทธิ์ | รายละเอียด |
|---|---|---|
| `addTransaction` | USER/ADMIN | ตรวจว่าสัญญามีอยู่ และยอดคืนเงินต้น ≤ เงินต้นคงเหลือ; คืนครบ → สัญญา `CLOSED` อัตโนมัติ |
| `updateTransaction` | ADMIN | แก้ประเภท/ยอด/วันที่/งวด/หมายเหตุ แล้วคำนวณสถานะสัญญาใหม่ |
| `deleteTransaction` | ADMIN | ลบรายการ และซิงก์สถานะสัญญา (ถ้าเป็นรายการคืนเงินต้น) |

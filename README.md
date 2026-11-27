# 🏆 SportScore Pro - ระบบรายงานผลคะแนนและการจัดการแข่งขันกีฬานักเรียนออนไลน์

ระบบบริหารจัดการแข่งขันกีฬาออนไลน์ครบวงจร มี 2 โหมดให้เลือกใช้งาน:
1. **โหมด GitHub Pages + Firebase (โฟลเดอร์ `docs/`)** — โฮสต์ฟรี 100% Real-time ไม่ต้องมีเซิร์ฟเวอร์
2. **โหมดรันในเครื่อง / Cloud Python (`server.py` + `static/`)** — รันทันทีบนเครื่องหรือ Render/Railway ด้วย SQLite

---

## 🔥 วิธีใช้งานโหมด GitHub Pages + Firebase (แนะนำสำหรับออนไลน์ฟรี)

### ขั้นตอนที่ 1: ตั้งค่า Firebase (ฟรี)
1. เข้าไปที่ [Firebase Console](https://console.firebase.google.com/) แล้วกด **Create a project**
2. เปิดใช้งาน **Authentication**:
   - เมนู **Build -> Authentication -> Get started**
   - เปิด **Email/Password** -> กด Save
3. เปิดใช้งาน **Cloud Firestore**:
   - เมนู **Build -> Firestore Database -> Create database** (เลือกโหมด Production)
   - ไปที่แท็บ **Rules** แล้วคัดลอกโค้ดทั้งหมดจากไฟล์ `firestore.rules` ไปวางแทนที่ แล้วกด **Publish**
4. สร้างบัญชี **Admin คนแรก**:
   - ไปที่ **Authentication -> Users -> Add user** สร้างอีเมลและรหัสผ่านแอดมิน (เช่น `admin@sport.com`) แล้วคัดลอก **User UID** เก็บไว้
   - ไปที่ **Firestore Database -> Data -> Start collection**:
     - Collection ID: `users`
     - Document ID: *(วาง User UID ที่คัดลอกมา)*
     - Field: `role` (string) = `admin`
     - Field: `name` (string) = `ผู้ดูแลระบบ`
5. นำค่าเชื่อมต่อเว็บมาใส่:
   - ไปที่ **Project Settings (รูปเฟือง) -> General -> Your apps -> เลือกไอคอน `</>` (Web)**
   - คัดลอก `firebaseConfig` ไปวางแทนที่ในไฟล์ **`docs/firebase-config.js`**

### ขั้นตอนที่ 2: อัปโหลดขึ้น GitHub และเปิด GitHub Pages
1. สร้าง Repository ใหม่บน [GitHub.com](https://github.com) แล้วอัปโหลดไฟล์ทั้งหมดขึ้นไป:
   ```bash
   git init
   git add .
   git commit -m "SportScore Pro with Firebase"
   git branch -M main
   git remote add origin https://github.com/<USERNAME>/<REPO_NAME>.git
   git push -u origin main
   ```
2. บนหน้า GitHub Repository ไปที่ **Settings -> Pages**
3. ในหัวข้อ **Build and deployment -> Branch** เลือก **`main`** และโฟลเดอร์ **`/docs`** แล้วกด **Save**
4. รอประมาณ 1 นาที จะได้ลิงก์ `https://<USERNAME>.github.io/<REPO_NAME>/` ใช้งานออนไลน์ได้ทันที!

---

## 💻 วิธีใช้งานในเครื่อง (Local Python + SQLite)
หากต้องการทดลองรันในเครื่องโดยไม่ต้องตั้งค่า Firebase:
```bash
python3 server.py
```
แล้วเปิดเบราว์เซอร์ไปที่ `http://127.0.0.1:8080`
# sportscore-pro

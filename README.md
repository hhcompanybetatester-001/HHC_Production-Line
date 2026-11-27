# Hamhang UAT

เปิด http://127.0.0.1:8787 จากเครื่อง Windows ที่รัน UAT

- แพลนลงคลิปใช้หน้าจอจากโคลน Clip Planner v4 และบันทึกผ่าน Worker ไปยัง Supabase
- เงินสดย่อยใช้ขั้นตอนจัดซื้อส่งใบเบิก → HR ตรวจหรือส่งกลับ → บัญชีบันทึกการจ่ายและปิดใบเบิก
- ใช้ข้อมูลสมมติและใบเสร็จตัวอย่าง

## ทดลองใช้งาน

ดูอีเมลและรหัสผ่านของบัญชีทดสอบในไฟล์ `uat-accounts.local.txt` แต่ละบรรทัดเรียงอีเมล รหัสผ่าน และแผนก

1. เข้าเป็นผู้ดูแลแพลน เปิดรายการ แล้วเปลี่ยนสถานะของคลิปตัวอย่างจนขึ้น **บันทึกแล้ว** เปิดอีกหน้าต่างหนึ่งด้วยบัญชีจัดซื้อ ซึ่งรับบททีมงานแพลนใน UAT ด้วย เปิดคลิปรายวันของตัวเองแล้วปรับหมายเหตุ
2. ใช้บัญชีจัดซื้อสร้างใบเบิก ระบุจำนวนเงิน แนบ PDF, JPG หรือ PNG ไม่เกิน 5 MB และกด **บันทึกและส่งตรวจ** ใช้บัญชี HR ลองส่งกลับพร้อมเหตุผล จากนั้นแก้ด้วยบัญชีจัดซื้อ ส่งตรวจอีกครั้ง แล้วอนุมัติด้วยบัญชี HR
3. ใช้บัญชีบัญชีเปิดใบเดิม ใส่เลขอ้างอิงทดสอบ กด **ยืนยันจ่าย** และ **ปิดรายการ** ตรวจยอดและประวัติรายการ ระบบบันทึกการจ่ายตามเลขอ้างอิงที่กรอก

สลับบัญชีด้วย **หน้าหลัก / Hamhang → ออกจากระบบ** หรือใช้หน้าต่างเบราว์เซอร์คนละโปรไฟล์

## เปิด UAT ในเครื่องอีกครั้ง

หน้าแพลนลงคลิปและ My Task ตรวจข้อมูลใหม่ทุก 15 วินาทีขณะเปิดใช้งาน และตรวจอีกครั้งเมื่อกลับมาเปิดแท็บหรือออนไลน์อีกครั้ง ใช้ API ตามสิทธิ์เดิมและช่วงวันที่/หน้าประวัติที่เปิดอยู่ หยุดตรวจเมื่อซ่อนแท็บ และรอระหว่างกำลังแก้ไข เลือกหลายรายการ หรือต้องบันทึกงาน เพื่อรักษาข้อมูลที่ยังไม่ได้บันทึก ระบบยกเลิกคำขอพื้นหลังที่ค้างเกิน 20 วินาทีและหน่วงการลองใหม่สูงสุด 60 วินาที

เปิด Docker Desktop และรันคำสั่งต่อไปนี้ในโฟลเดอร์นี้ หากตั้งค่าไว้แล้ว ใช้ `Start-UAT.cmd` หลัง Supabase ทำงาน

~~~powershell
npm.cmd ci
npx.cmd --yes supabase@3.1.0 start --exclude realtime,imgproxy,edge-runtime,logflare,vector,supavisor
$hamhangStatus = npx.cmd --yes supabase@3.1.0 status -o json | ConvertFrom-Json
$env:UAT_LOCAL_SERVICE_ROLE = $hamhangStatus.SERVICE_ROLE_KEY
$env:UAT_LOCAL_PUBLISHABLE_KEY = $hamhangStatus.PUBLISHABLE_KEY
node tools/seed-local.mjs
Remove-Item Env:UAT_LOCAL_SERVICE_ROLE, Env:UAT_LOCAL_PUBLISHABLE_KEY
npm.cmd run dev
~~~

`npm.cmd test` ตรวจสิทธิ์ การปฏิเสธแพลนเวอร์ชันเก่า ขั้นตอนการเดินใบเบิก และการยืนยันจ่ายซ้ำ

## รีวิววิดีโอในเครื่อง

ใช้ Node.js 24 พร้อม npm บน Windows และไฟล์พร็อกซีที่อ่านได้ เปิด PowerShell ในโฟลเดอร์โปรเจกต์แล้วรัน

~~~powershell
npm.cmd run dev:review -- "C:\Users\natta\Downloads\My Cloud ดราฟ 1.mp4"
~~~

เปิด [หน้ารีวิววิดีโอในเครื่อง](http://127.0.0.1:8788/) เลื่อนไปยังจุดที่ต้องการ ใส่ชื่อและคอมเมนต์ แล้วกด **Post at current time** บนจอเล็กกด **Review** เพื่อเปิดคอมเมนต์และข้อมูลไฟล์ ไทม์โค้ดแสดงที่ 60 เฟรมต่อวินาทีตามพร็อกซีนี้

บริการเปิดเฉพาะบนเครื่องนี้และอ่านวิดีโอจากไฟล์ต้นฉบับโดยตรง ไม่มีการอัปโหลด ล็อกอิน แชร์ให้ผู้ใช้นอกเครื่อง หรือเชื่อมต่อ Worker, Supabase และ Frame.io คอมเมนต์และคำตอบบันทึกใน `.wrangler/review-uat/comments.sqlite` แยกตามพาธ ขนาด และเวลาแก้ไขของไฟล์ เบราว์เซอร์จดจำเฉพาะชื่อที่ใช้รีวิว

หากต้องการล้างรีวิว **ทุกไฟล์** ให้หยุดเซิร์ฟเวอร์ด้วย Ctrl+C ก่อน แล้วลบเฉพาะ `.wrangler/review-uat/comments.sqlite` และเปิดบริการอีกครั้ง ระบบจะสร้างฐานข้อมูลและคอมเมนต์ตัวอย่างใหม่

## เปิด UAT บนบัญชีบริษัท

1. ยืนยันว่า `HHC_Production-Line` เป็น Supabase โปรเจกต์ UAT ของบริษัท สำหรับโปรเจกต์แพลนใหม่ ให้ติดตั้ง `supabase/clip-planner-uat.sql` และเตรียมบัญชีผู้ดูแลแพลนใน Auth และ `uat_members` จากนั้นใช้ migration ตั้งแต่ `uat_planner_clip_recovery` ถึง `uat_bulk_planner_access` ตามลำดับชื่อไฟล์ และเผยแพร่ Edge Function `uat-accounts` ตามค่าที่ระบุใน `supabase/config.toml` ก่อนเผยแพร่ Worker
2. ล็อกอิน Wrangler ด้วยบัญชี Cloudflare ของบริษัท ตรวจชื่อบัญชีและ Account ID แล้วตั้ง `CLOUDFLARE_ACCOUNT_ID` สำหรับคำสั่ง deploy ตั้งค่า `SUPABASE_URL` และ `SUPABASE_PUBLISHABLE_KEY` ให้ชี้ไปโปรเจกต์ UAT
3. `npm.cmd run deploy:uat` ใช้ `wrangler.planner-uat.jsonc` เพื่อเผยแพร่หน้า My Task หน้าควบคุมผู้ใช้ และแพลนลงคลิปที่ Worker `hhc-production-line` ทดสอบการเข้าสู่ระบบด้วย Username และอีเมล แล้วตรวจสิทธิ์ผู้ดูแลและทีมงาน การเปิด Prod เป็นการติดตั้งอีกชุดหลังผู้ใช้ยืนยันผล UAT

อีกทางหนึ่ง `node tools/bundle-planner-deployment.mjs` จะรวม Worker และไฟล์หน้าแพลนสำหรับอัปโหลดผ่าน Cloudflare API เป็นโมดูลเดียวใน `.wrangler/connector-deploy/worker.mjs` ใช้ค่า `APP_ENV=UAT` และ `APP_MODULES=planner` พร้อม URL และ publishable key ของโปรเจกต์บริษัท

การตั้งรหัสผ่านครั้งแรกใช้ `SETUP_WORKER_KEY` เป็น Cloudflare Worker secret ขนาด 32 ไบต์แบบเลขฐานสิบหกตัวเล็ก ใช้ค่าคนละชุดในแต่ละสภาพแวดล้อม และบันทึกเฉพาะ SHA-256 ของข้อความนั้นใน `uat_private.account_setup_worker.key_digest` ของโปรเจกต์ที่ตรงกัน สำหรับทดสอบในเครื่องใส่ secret ใน `.dev.vars` และตั้ง digest ในฐานข้อมูลท้องถิ่น


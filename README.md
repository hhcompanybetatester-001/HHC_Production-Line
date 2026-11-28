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
npx.cmd --yes supabase@3.1.0 start --exclude realtime,imgproxy,logflare,vector,supavisor
$hamhangStatus = npx.cmd --yes supabase@3.1.0 status -o json | ConvertFrom-Json
$env:UAT_LOCAL_SERVICE_ROLE = $hamhangStatus.SERVICE_ROLE_KEY
$env:UAT_LOCAL_PUBLISHABLE_KEY = $hamhangStatus.PUBLISHABLE_KEY
node tools/seed-local.mjs
Remove-Item Env:UAT_LOCAL_SERVICE_ROLE, Env:UAT_LOCAL_PUBLISHABLE_KEY
npm.cmd run dev
~~~

`npm.cmd test` ตรวจสิทธิ์ การปฏิเสธแพลนเวอร์ชันเก่า ขั้นตอนการเดินใบเบิก และการยืนยันจ่ายซ้ำ

## Integrated Video Review สำหรับ Local/LAN UAT

ระบบนี้เป็นส่วนหนึ่งของ Hamhang Production Line จริง: Editor อัปโหลด MP4 ในขั้นส่งงาน, Creative Lead เปิด Review จาก workflow, คอมเมนต์/annotation/reply เห็นข้ามเครื่องแบบเรียลไทม์ และ Approve/Return จะเดิน workflow เดิมต่อ ข้อมูลสิทธิ์ คอมเมนต์ และ audit อยู่ใน Supabase; ไบต์ของวิดีโอ Draft ที่เปิด Review อยู่บน LAN Media Agent เท่านั้น ส่วนไฟล์หลักฐานทั่วไปยังเก็บใน private Supabase Storage

### สิ่งที่ต้องเตรียมครั้งเดียว

- Windows + Node.js 24.2 ขึ้นไป, Docker Desktop, FFmpeg/`ffprobe` และ dependency จาก `npm.cmd ci`
- DNS ภายในสองชื่อชี้ไป IP คงที่ของเครื่อง UAT: `uat.hamhang.local` และ `media.uat.hamhang.local`
- certificate ของ Internal CA ที่ครอบคลุมชื่อทั้งสอง และติดตั้ง root CA เป็น Trusted Root บนทุกเครื่องที่จะเปิด Review ห้ามข้ามหน้าเตือน certificate สำหรับ Node.js ให้ใช้ `NODE_OPTIONS=--use-system-ca` หรือชี้ `NODE_EXTRA_CA_CERTS` ไปยังไฟล์ PEM ของ root CA ด้วย
- คัดลอก `.dev.vars.example` เป็น `.dev.vars`, ใส่ Supabase key จริง, secret แยกกันอย่างน้อย 32 bytes และพาธ key/cert ที่บัญชี service อ่านได้
- Media directory ต้องเป็นดิสก์ถาวร เช่น `D:\Hamhang-UAT\review-media-data` ห้ามใช้ `%TEMP%` หรือโฟลเดอร์ที่ระบบล้างอัตโนมัติ

สร้าง secret ตัวอย่างใน PowerShell (เก็บเฉพาะใน `.dev.vars` และ Secret Manager):

~~~powershell
$ticket = [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32)).ToLower()
$agent = [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32)).ToLower()
$cleanup = [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32)).ToLower()
Set-Content 'supabase/functions/.env.local' "REVIEW_CLEANUP_TOKEN=$cleanup"
~~~

คัดลอก `$cleanup` ค่าเดียวกันไปที่ `REVIEW_CLEANUP_TOKEN` ใน `.dev.vars` ด้วย ไฟล์ `supabase/functions/.env.local` ถูก ignore จาก Git และใช้เฉพาะเครื่อง UAT; สำหรับ Supabase โปรเจกต์บริษัทให้ตั้ง secret แยกด้วย `npx.cmd supabase secrets set REVIEW_CLEANUP_TOKEN=$cleanup` `REVIEW_MEDIA_TICKET_KEY` และ `REVIEW_AGENT_MESSAGE_KEY` ต้องไม่ซ้ำกัน ส่วน `SETUP_WORKER_KEY` ต้องตรงกับ digest ในฐานข้อมูลตามหัวข้อเปิด UAT บนบัญชีบริษัท

### เปิดบริการ Local/LAN

เริ่ม Supabase และ seed ตามหัวข้อ “เปิด UAT ในเครื่องอีกครั้ง” จากนั้นเปิด PowerShell สองหน้าต่างใน repo นี้ ตัว seed อัปเดตเฉพาะ `SUPABASE_URL` กับ `SUPABASE_PUBLISHABLE_KEY` และรักษา secret/TLS ค่าอื่นใน `.dev.vars` ไว้

หน้าต่าง A — Worker HTTPS ที่เครื่องอื่นใน LAN เปิดได้:

~~~powershell
$env:REVIEW_WORKER_TLS_KEY = 'C:\secure\hamhang-uat.key'
$env:REVIEW_WORKER_TLS_CERT = 'C:\secure\hamhang-uat.crt'
npm.cmd run dev:lan
~~~

หน้าต่าง B — Media Agent HTTPS (สตรีมจากดิสก์และรองรับ byte range):

~~~powershell
$env:NODE_OPTIONS = '--use-system-ca'
# หรือ: $env:NODE_EXTRA_CA_CERTS = 'C:\secure\hamhang-root-ca.pem'
npm.cmd run dev:review-media
~~~

หน้าต่าง C — Edge Function ล้างไฟล์แนบที่ค้าง โดยรับ secret จากไฟล์ local ที่ไม่ commit:

~~~powershell
npx.cmd --yes supabase@3.1.0 functions serve uat-review-cleanup --env-file supabase/functions/.env.local
~~~

เปิด `https://uat.hamhang.local:8787` จากเครื่อง Editor และ Creative Lead คนละเครื่อง ล็อกอินด้วยคนละบัญชี การทดสอบที่ถือว่าผ่านคือ:

1. Editor เปิด Production Line อัปโหลด MP4/H.264 + AAC แบบ CFR ไม่เกิน 2 GiB, 4 ชั่วโมง, 120 fps และ 4K แล้ว submit ได้ลิงก์ Review
2. Creative Lead เปิดลิงก์ ใส่ root comment/annotation ที่เฟรมหนึ่ง เครื่อง Editor เห็น marker และ reply ได้โดยไม่ reload
3. Creative Lead complete blocking root แล้ว Approve; ถ้ายังมี blocking root ระบบฐานข้อมูลต้องปฏิเสธ Approve
4. รอบถัดไปลอง Return โดยเลือก root และใส่เหตุผล Editor เจ้าของงานได้รับงานกลับ; revision ใหม่ไม่ถูก root ของ revision เก่าบล็อก
5. ลอง seek/download, ปิดเปิด Agent ระหว่าง commit, ถอด/ต่อ LAN, logout และเปิดบนหน้าจอแคบ

ตรวจ infrastructure preflight แบบไม่แก้ข้อมูล คำสั่งจะแสดง `ok: false` จนกว่าจะใส่ข้อมูลทดสอบแบบ authenticated ครบ จึงไม่ถูกใช้เป็นหลักฐาน sign-off โดยลำพัง:

~~~powershell
npm.cmd run check:review-uat
~~~

การได้ `ok: true` ต้องใช้ scope ที่บัญชี Creative Lead คนปัจจุบันมีสิทธิ์ตัดสิน: ใส่ `REVIEW_UAT_SCOPE_ID`, Cookie ของ Creative Lead ใน `REVIEW_UAT_COOKIE`, Cookie ของผู้ใช้อีกบัญชีที่มองเห็น scope เดียวกันใน `REVIEW_UAT_OBSERVER_COOKIE` และตั้ง `REVIEW_UAT_SMOKE_MUTATE=true` Checker จะตรวจ signed byte range, การเห็น event จาก client ที่สอง และยืนยันว่าฐานข้อมูลปฏิเสธ Approve ขณะมี blocking root ก่อนลบ smoke comment; audit row ยังคงอยู่ตามการออกแบบ ห้าม commit `.dev.vars`

### สำรองและ rollback โดยไม่ทำลาย audit

ก่อนอัปเดต ให้หยุดรับ submission ใหม่ ปิด Worker/Media Agent แล้วสำรองฐานข้อมูล, ไบต์วิดีโอ Agent และไบต์ private attachment ใน Supabase Storage แยกกัน ระหว่าง dump ห้ามเปิดรับงานเขียนใหม่:

~~~powershell
New-Item -ItemType Directory -Force 'D:\Hamhang-UAT\backups\review-media' | Out-Null
New-Item -ItemType Directory -Force 'D:\Hamhang-UAT\backups\review-storage' | Out-Null
robocopy 'D:\Hamhang-UAT\review-media-data' 'D:\Hamhang-UAT\backups\review-media' /E /COPY:DAT /R:2 /W:2
npx.cmd --yes supabase@3.1.0 db dump --local --schema uat_private --file 'D:\Hamhang-UAT\backups\review-schema.sql'
npx.cmd --yes supabase@3.1.0 db dump --local --data-only --schema uat_private,storage --file 'D:\Hamhang-UAT\backups\review-data.sql'
npx.cmd --yes supabase@3.1.0 stop
docker run --rm --mount type=volume,source=supabase_storage_hamhang-uat,target=/source,readonly --mount type=bind,source='D:\Hamhang-UAT\backups\review-storage',target=/backup alpine:3.20 tar -czf /backup/uat-review-attachments.tgz -C /source .
~~~

ชื่อ volume มาจาก `project_id = "hamhang-uat"` ใน `supabase/config.toml`; ยืนยันชื่อจริงด้วย `docker volume inspect supabase_storage_hamhang-uat` ก่อนรัน หลังสำรองให้เปิด Supabase ใหม่ด้วยคำสั่งในหัวข้อเปิด UAT ทดสอบ restore SQL ทั้งสองไฟล์และ archive ของ volume ในสภาพแวดล้อมว่างก่อนอัปเดตจริง แล้วเทียบจำนวน `review_scope`, `review_comment`, `review_event`, `review_receipt`, `review_attachment`, metadata ใน `storage.objects` และเปิดไฟล์ attachment ตัวอย่างจากทุกชนิดให้ได้จริง

ถ้า Worker รุ่นใหม่มีปัญหา ให้ rollback เฉพาะ Worker (`npx.cmd wrangler rollback --config wrangler.planner-uat.jsonc`) และเปิด Agent binary/script รุ่นเดิมกับ `REVIEW_MEDIA_DATA_DIR` เดิม ห้าม drop ตาราง `review_*`, bucket `uat-review-attachments` หรือลบ media directory เพราะเป็นหลักฐาน audit; migration ฐานข้อมูลใช้ forward-fix หลัง backup เท่านั้น

## รีวิววิดีโอ Standalone ในเครื่อง (prototype เดิม)

ใช้ Node.js 24.2 ขึ้นไป พร้อม npm บน Windows และไฟล์พร็อกซีที่อ่านได้ เปิด PowerShell ในโฟลเดอร์โปรเจกต์แล้วรัน

~~~powershell
npm.cmd run dev:review -- "C:\Users\natta\Downloads\My Cloud ดราฟ 1.mp4"
~~~

เปิด [หน้ารีวิววิดีโอในเครื่อง](http://127.0.0.1:8788/) เลื่อนไปยังจุดที่ต้องการ ใส่ชื่อและคอมเมนต์ แล้วกด **Post at current time** บนจอเล็กกด **Review** เพื่อเปิดคอมเมนต์และข้อมูลไฟล์ ไทม์โค้ดแสดงที่ 60 เฟรมต่อวินาทีตามพร็อกซีนี้

บริการเปิดเฉพาะบนเครื่องนี้และอ่านวิดีโอจากไฟล์ต้นฉบับโดยตรง ไม่มีการอัปโหลด ล็อกอิน แชร์ให้ผู้ใช้นอกเครื่อง หรือเชื่อมต่อ Worker, Supabase และ Frame.io คอมเมนต์และคำตอบบันทึกใน `.wrangler/review-uat/comments.sqlite` แยกตามพาธ ขนาด และเวลาแก้ไขของไฟล์ เบราว์เซอร์จดจำเฉพาะชื่อที่ใช้รีวิว

หากเปลี่ยนไฟล์พร็อกซี ให้หยุดบริการด้วย Ctrl+C เปิดบริการอีกครั้งด้วยไฟล์ที่ต้องการ แล้วโหลดหน้ารีวิวใหม่ก่อนส่งคอมเมนต์

หากต้องการล้างรีวิว **ทุกไฟล์** ให้หยุดเซิร์ฟเวอร์ด้วย Ctrl+C ก่อน แล้วลบเฉพาะ `.wrangler/review-uat/comments.sqlite` และเปิดบริการอีกครั้ง ระบบจะสร้างฐานข้อมูลและคอมเมนต์ตัวอย่างใหม่

## เปิด UAT บนบัญชีบริษัท

1. ยืนยันว่า `HHC_Production-Line` เป็น Supabase โปรเจกต์ UAT ของบริษัท สำหรับโปรเจกต์แพลนใหม่ ให้ติดตั้ง `supabase/clip-planner-uat.sql` และเตรียมบัญชีผู้ดูแลแพลนใน Auth และ `uat_members` จากนั้นใช้ migration ตั้งแต่ `uat_planner_clip_recovery` ถึง `uat_bulk_planner_access` ตามลำดับชื่อไฟล์ และเผยแพร่ Edge Function `uat-accounts` ตามค่าที่ระบุใน `supabase/config.toml` ก่อนเผยแพร่ Worker
2. ล็อกอิน Wrangler ด้วยบัญชี Cloudflare ของบริษัท ตรวจชื่อบัญชีและ Account ID แล้วตั้ง `CLOUDFLARE_ACCOUNT_ID` สำหรับคำสั่ง deploy ตั้งค่า `SUPABASE_URL` และ `SUPABASE_PUBLISHABLE_KEY` ให้ชี้ไปโปรเจกต์ UAT
3. `npm.cmd run deploy:uat` ใช้ `wrangler.planner-uat.jsonc` เพื่อเผยแพร่หน้า My Task หน้าควบคุมผู้ใช้ และแพลนลงคลิปที่ Worker `hhc-production-line` ทดสอบการเข้าสู่ระบบด้วย Username และอีเมล แล้วตรวจสิทธิ์ผู้ดูแลและทีมงาน การเปิด Prod เป็นการติดตั้งอีกชุดหลังผู้ใช้ยืนยันผล UAT

อีกทางหนึ่ง `node tools/bundle-planner-deployment.mjs` จะรวม Worker และไฟล์หน้าแพลนสำหรับอัปโหลดผ่าน Cloudflare API เป็นโมดูลเดียวใน `.wrangler/connector-deploy/worker.mjs` ใช้ค่า `APP_ENV=UAT` และ `APP_MODULES=planner` พร้อม URL และ publishable key ของโปรเจกต์บริษัท

การตั้งรหัสผ่านครั้งแรกใช้ `SETUP_WORKER_KEY` เป็น Cloudflare Worker secret ขนาด 32 ไบต์แบบเลขฐานสิบหกตัวเล็ก ใช้ค่าคนละชุดในแต่ละสภาพแวดล้อม และบันทึกเฉพาะ SHA-256 ของข้อความนั้นใน `uat_private.account_setup_worker.key_digest` ของโปรเจกต์ที่ตรงกัน สำหรับทดสอบในเครื่องใส่ secret ใน `.dev.vars` และตั้ง digest ในฐานข้อมูลท้องถิ่น


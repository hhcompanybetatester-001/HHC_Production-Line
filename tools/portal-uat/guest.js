const headers={'x-guest-link':location.hash.slice(1),'content-type':'application/json'};
history.replaceState(null,'',location.pathname);
const video=document.querySelector('video'),msg=document.querySelector('p'),input=document.querySelector('textarea'),button=document.querySelector('button');
const reject=()=>{msg.textContent='เปิดไม่ได้ ลิงก์อาจหมดอายุหรือถูกเพิกถอน';button.disabled=true;video.removeAttribute('src');video.load()};
try{
 const res=await fetch('/guest/video',{headers,cache:'no-store'});if(!res.ok)throw Error();
 video.src=URL.createObjectURL(await res.blob());msg.textContent='หยุดวิดีโอเพื่อระบุจุดที่ต้องการแก้ไข';button.disabled=false;
 input.onfocus=()=>video.pause();
 document.querySelector('form').onsubmit=async event=>{
  event.preventDefault();button.disabled=true;video.pause();
  try{const r=await fetch('/guest/comment',{method:'POST',headers,body:JSON.stringify({text:input.value,ms:Math.round(video.currentTime*1000)})});
   if(!r.ok)throw Error();input.value='';msg.textContent='ส่งความคิดเห็นแล้ว';button.disabled=false;
  }catch{reject()}
 };
}catch{reject()}

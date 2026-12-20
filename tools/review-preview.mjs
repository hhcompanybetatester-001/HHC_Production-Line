// Optimise playback only. Upload checksums, signed scopes and downloads use the original.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { rm, stat, rename } from 'node:fs/promises';

export async function encodePreview(input, output, probe, executable = 'ffmpeg') {
  const fps = probe.fps_num / probe.fps_den;
  const scale = Math.min(1,1280 / Math.max(probe.width,probe.height),720 / Math.min(probe.width,probe.height));
  const even = size => Math.max(2,Math.round(size*scale/2)*2);
  const child = spawn(executable, ['-nostdin','-v','error','-n','-protocol_whitelist','file,pipe',
    '-threads','2','-i',input,'-map','0:v:0','-map','0:a:0?','-map_metadata','-1','-map_chapters','-1',
    '-vf',`scale=${even(probe.width)}:${even(probe.height)}`,
    '-c:v','libx264','-preset','veryfast','-pix_fmt','yuv420p','-threads','2',
    '-crf','23','-maxrate','2200k','-bufsize','3300k','-g',String(Math.max(1,Math.round(fps))),
    '-fps_mode','passthrough','-c:a','copy','-movflags','+faststart','-f','mp4',output],
    {stdio:'ignore',windowsHide:true,timeout:4*3600*1000});
  const [code] = await once(child,'close');
  if (code !== 0) throw new Error('preview_encoding_failed');
}

export function previewQueue(store, inspect, options) {
  let tail = Promise.resolve();
  const pending = new Set();
  async function build(id) {
    const record = await store.get(id);
    if (record?.state !== 'committed' || record.preview || record.previewSkipped) return;
    const tmp = store.temporaryPath(id)+'.preview.part';
    await rm(tmp,{force:true});
    try {
      const src = record.probe;
      await encodePreview(store.mediaPath(id),tmp,src,options.ffmpegPath);
      const info = await inspect(tmp);
      const size = (await stat(tmp)).size;
      const sameTime = src.fps_num * info.fps_den === info.fps_num * src.fps_den &&
        Math.abs(src.duration_ms-info.duration_ms) <= Math.max(2,500*src.fps_den/src.fps_num);
      const ratio = (src.width*info.height)/(info.width*src.height);
      const useful = size > 0 && size < record.byte_size && sameTime && Math.abs(ratio-1)<0.01 &&
        info.audio_codec===src.audio_codec;
      await store.exclusive(id, async()=>{
        const current = await store.get(id);
        if (current?.state !== 'committed' || current.sha256 !== record.sha256) return;
        if (!useful) { await store.update(id,{previewSkipped:true}); return; }
        await rename(tmp,store.previewPath(id));
        await store.update(id,{preview:{size,width:info.width,height:info.height,version:crypto.randomUUID()}});
      });
    } finally { await rm(tmp,{force:true}); }
  }
  return {
    enqueue(id) {
      if (!options.fastPreview || pending.has(id)) return;
      pending.add(id);
      tail = tail.then(()=>build(id)).catch(()=>console.warn('Preview unavailable, using original MP4'))
        .finally(()=>pending.delete(id));
    },
    idle:()=>tail,
  };
}

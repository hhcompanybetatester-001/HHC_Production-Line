import {connect} from 'node:http2';
import {createReadStream} from 'node:fs';
import {Readable} from 'node:stream';
import {once} from 'node:events';
// Internal UAT adapter. Never accept a URL, identity or Drive reference from the end user.
export function cloudMedia(origin,identity){
  if(!/^https:\/\/review-media-uat-502294112869\.asia-southeast1\.run\.app$/.test(origin))throw Error('unexpected_cloud_origin');
  async function call(artifact,kind,sha,size,extra,path){
    const bearer=await identity();
    const client=connect(origin);
    const stream=client.request({':method':path?'PUT':'GET',':path':'/v1/'+artifact+'/'+kind,
      authorization:'Bearer '+bearer,'x-review-sha256':sha,'x-review-size':String(size),...extra});
    client.on('error',()=>stream.destroy(new Error('cloud_connection_failed')));
    stream.setTimeout(900000,()=>stream.destroy(new Error('cloud_timeout')));
    stream.once('close',()=>client.close());
    const pending=once(stream,'response');
    if(path){
      const file=createReadStream(path);
      file.once('error',e=>stream.destroy(e));
      stream.once('close',()=>file.destroy());
      file.pipe(stream);
    }else stream.end();
    const [headers]=await pending;
    if(headers[':status']!==(path?201:206) || (!path && headers['content-range']!==extra.range.replace('=',' ')+'/'+size)){
      stream.close();throw Error('cloud_status_'+headers[':status']);
    }
    return stream;
  }
  const valid=(ref,id,kind)=>ref?.tag===id+'-'+kind+'-'+ref.sha?.slice(0,16) &&
    /^[a-f0-9]{64}$/.test(ref.sha)&&/^[A-Za-z0-9_-]{8,200}$/.test(ref.id)&&Number.isSafeInteger(ref.size)&&ref.size>0;
  return {
    cloudPreview:true,
    async save({artifact,kind,sha,size,path}){
      if(kind!=='source'||size>268435456||!/^[a-f0-9-]{36}$/.test(artifact))throw Error('bad_source');
      const stream=await call(artifact,kind,sha,size,{'content-type':'video/mp4','content-length':String(size)},path);
      let text='';
      for await(const chunk of stream){text+=chunk;if(text.length>8192)throw Error('invalid_response')}
      const data=JSON.parse(text);
      if(!valid(data.source,artifact,kind)||data.source.sha!==sha||data.source.size!==size||
        (data.kind==='preview'?!valid(data.preview,artifact,'preview'):data.kind!=='original'||data.preview))throw Error('cloud_metadata_invalid');
      return data;
    },
    async read(ref,start,end){
      const [artifact,kind]=[ref.tag.slice(0,36),ref.tag.slice(37,-17)];
      if(!valid(ref,artifact,kind)||!['source','preview'].includes(kind))throw Error('bad_reference');
      return Readable.toWeb(await call(artifact,kind,ref.sha,ref.size,{'x-review-id':ref.id,range:'bytes='+start+'-'+end}));
    }
  };
}

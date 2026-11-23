import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { readFileSync,writeFileSync,mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const plan=JSON.parse(readFileSync(process.argv[2],'utf8'));
const directory=plan.output_directory;
mkdirSync(directory,{recursive:true});
const bun=process.env.BUN_EXECUTABLE||path.join(process.env.APPDATA,'npm','node_modules','bun','bin','bun.exe');
const transport=new StdioClientTransport({command:bun,args:[path.join(root,'mcp-server.mjs')],cwd:root,env:{...process.env,FLOWITH_NO_BROWSER:'1'},stderr:'pipe'});
transport.stderr.on('data',()=>{});
const client=new Client({name:'flowith-conversation-export',version:'1.0.0'},{capabilities:{}});
function decode(result){
 if(result.structuredContent)return result.structuredContent;
 const t=(result.content||[]).filter(c=>c.type==='text').map(c=>c.text).join('\n');
 try{return JSON.parse(t);}catch{}
 try{return JSON.parse(t.slice(t.indexOf('\n')+1));}catch{}
 return {raw:t};
}
function summary(value){
 const d=value?.data??value;
 if(Array.isArray(d))return d.map(x=>({id:x.id,convId:x.convId,title:typeof x.title==='string'?x.title.slice(0,200):x.title,updated_at:x.updated_at}));
 if(d?.nodes)return {canvas:d.canvas,node_count:d.nodes.length,hasMore:d.hasMore,nextOffset:d.nextOffset,nodes:d.nodes.filter(n=>String(n.type)==='1').slice(0,12).map(n=>({id:n.id,parent:n.p_id,type:n.type,title:n.data?.title,chars:typeof n.data?.value==='string'?n.data.value.length:0,preview:typeof n.data?.value==='string'?n.data.value.slice(0,180):undefined}))};
 return d;
}
try{
 await client.connect(transport);
 for(const initialStep of plan.steps){
   const step={...initialStep,arguments:{...(initialStep.arguments||{})}};
   let pageCount=0;
   for(;;){
   if(++pageCount>30)throw new Error('Page safety limit exceeded; resume from saved nextOffset.');
   const started=Date.now();
   const response=await client.callTool({name:step.name,arguments:step.arguments||{}},undefined,{timeout:180000});
   const value=decode(response),record={tool:step.name,arguments:step.arguments||{},at:new Date().toISOString(),ms:Date.now()-started,isError:!!response.isError,result:value};
   const key=step.auto_page?step.key+'-'+String(step.arguments.offset||0).padStart(3,'0'):step.key;
   const filename=path.join(directory,key+'.json');
   writeFileSync(filename,JSON.stringify(record,null,2));
   const result=JSON.stringify({key:step.key,ms:record.ms,isError:record.isError,file:filename,data:summary(value)});
   console.log(result.length>10000?result.slice(0,10000)+' [OUTPUT PREVIEW TRUNCATED; full data saved]':result);
   const data=value?.data;
   if(!step.auto_page||record.isError||!data?.hasMore)break;
   if(!Number.isInteger(data.nextOffset)||data.nextOffset<=(step.arguments.offset||0))throw new Error('Invalid pagination cursor');
   step.arguments.offset=data.nextOffset;
   }
 }
}finally{await client.close();}

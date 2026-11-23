import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, 'outputs', 'image-check');
mkdirSync(out, {recursive:true});
const recordPath = path.join(out, 'result.json');
const bun = process.env.BUN_EXECUTABLE || path.join(process.env.APPDATA, 'npm', 'node_modules', 'bun', 'bin', 'bun.exe');
const client = new Client({name:'flowith-image-check',version:'1.0.0'},{capabilities:{}});
const transport = new StdioClientTransport({command:bun,args:[path.join(root,'mcp-server.mjs')],cwd:root,env:{...process.env,FLOWITH_NO_BROWSER:'1'},stderr:'pipe'});
transport.stderr.on('data',()=>{});
function decode(result) {
  if (result.structuredContent) return result.structuredContent;
  const text = result.content?.filter(c=>c.type==='text').map(c=>c.text).join('\n') || '';
  const start=text.search(/[\[{]/);
  const jsonStart=text.indexOf('\n');
  try{return JSON.parse(text.slice(jsonStart+1));}catch{}
  try{return JSON.parse(text);}catch{}
  return {error:text};
}
async function call(name,args={}) {
  const start=performance.now();
  const result=await client.callTool({name,arguments:args},undefined,{timeout:180000});
  const value=decode(result);
  return {ms:Math.round(performance.now()-start),isError:!!result.isError,value};
}
function save(record){writeFileSync(recordPath,JSON.stringify(record,null,2));}
try {
  const start=performance.now(); await client.connect(transport);
  const initMs=Math.round(performance.now()-start);
  const action=process.argv[2]||'preflight';
  if(action==='preflight'){
    const status=await call('flowith_status');
    const credits=await call('flowith_credits');
    const model=await call('flowith_models',{mode:'image',model_id:'gpt-image-2.5-flare'});
    const balance=credits.value?.data?.remain_quota ?? credits.value?.remain_quota ?? credits.value?.data?.data?.remain_quota;
    const record={at:new Date().toISOString(),initMs,status:{ms:status.ms,isError:status.isError,status:status.value?.status,tokenExpired:status.value?.tokenExpired,canRefresh:status.value?.canRefresh},credits:{ms:credits.ms,isError:credits.isError,balance},model};
    writeFileSync(path.join(out,'preflight.json'),JSON.stringify(record,null,2));
    console.log(JSON.stringify(record,null,2));
  }else if(action==='submit'){
    if(existsSync(recordPath)) throw new Error('Submission record already exists; inspect it instead of generating twice.');
    const request={mode:'image',model:'gpt-image-2.5-flare',aspect_ratio:'1:1',image_size:'1K',quality:'low',prompt:'A clean minimalist product illustration of a small cobalt blue robot holding a yellow sunflower, on a warm off-white background, soft studio lighting, centered composition, no text, no logo, square image.'};
    save({at:new Date().toISOString(),request,status:'submitting'});
    const submitted=await call('flowith_generate_async',request);
    const data=submitted.value?.data||submitted.value;
    const record={at:new Date().toISOString(),initMs,request,submitted,nodeId:data?.nodeId||data?.node_id,convId:data?.convId||data?.canvas_id};
    save(record);
    console.log(JSON.stringify(record,null,2));
  }else if(action==='read'){
    const record=JSON.parse(readFileSync(recordPath,'utf8'));
    if(!record.nodeId)throw new Error('No nodeId saved; do not resubmit automatically.');
    const result=await call('flowith_read_node',{node_id:record.nodeId,canvas_id:record.convId,full:true});
    record.lastRead=result; record.lastReadAt=new Date().toISOString();save(record);
    console.log(JSON.stringify(result,null,2));
  }else if(action==='verify'){
    const record=JSON.parse(readFileSync(recordPath,'utf8'));
    const args={node_id:record.nodeId,canvas_id:record.convId};
    const sessionPath=path.join(process.env.USERPROFILE,'.flowith','bot-session.json');
    const beforeSession=JSON.parse(readFileSync(sessionPath,'utf8'));
    const first=await call('flowith_get_result',args);
    const cached=await call('flowith_get_result',args);
    const download=await call('flowith_download_result',{...args,output_directory:out});
    record.verification_history=record.verification_history||[];
    if(record.verification)record.verification_history.push({at:record.verifiedAt,...record.verification});
    const afterSession=JSON.parse(readFileSync(sessionPath,'utf8'));
    const sessionReuse={accessTokenChanged:beforeSession.accessToken!==afterSession.accessToken,refreshTokenChanged:beforeSession.refreshToken!==afterSession.refreshToken,browserOpenCountChanged:beforeSession.browserOpenCount!==afterSession.browserOpenCount,validationCacheVersion:afterSession.validationCacheVersion,validatedAt:afterSession.validatedAt};
    record.verifiedAt=new Date().toISOString();record.verification={initMs,first,cached,download,sessionReuse};save(record);
    console.log(JSON.stringify(record.verification,null,2));
    if(first.isError||download.isError)process.exitCode=1;
  }else throw new Error('Unknown action');
}finally{await client.close();}

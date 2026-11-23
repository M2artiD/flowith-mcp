import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, writeFileSync, readdirSync, renameSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { genImage } from '../scripts/lib/generate';
import { createJobRecorder, readJobReceipt, listJobReceipts } from '../scripts/lib/job-receipts.mjs';

const realFetch=globalThis.fetch,oldDirectory=process.env.FLOWITH_JOB_DIR;
const temporary:string[]=[];
afterEach(()=>{
  globalThis.fetch=realFetch;
  if(oldDirectory===undefined)delete process.env.FLOWITH_JOB_DIR;else process.env.FLOWITH_JOB_DIR=oldDirectory;
  for(const file of temporary.splice(0))rmSync(file,{recursive:true,force:true});
});
function directory(){
  const parent=mkdtempSync(path.join(tmpdir(),'flowith-receipts-'));temporary.push(parent);
  const jobs=path.join(parent,'jobs');mkdirSync(jobs);return jobs;
}
const session={supabaseUrl:'https://database.invalid',supabaseKey:'offline-key',accessToken:'offline-token',workerURL:'https://worker.invalid'};
const convId='00000000-0000-4000-8000-000000000001';
const models={'test-image':{media:'image' as const}};
const options={model:'test-image',prompt:'PRIVATE_PROMPT_NOT_IN_RECEIPT',convId};
const runOpts={wait:false,timeoutMs:100,questionPos:{x:0,y:0}};
const fixed={kind:'image',model:'test-image',nodeId:'00000000-0000-4000-8000-000000000002',convId,questionNodeId:'00000000-0000-4000-8000-000000000003'};

function installFetch(handler:(url:string,init:RequestInit)=>Promise<Response>|Response){
  globalThis.fetch=(async(input:any,init:RequestInit={})=>{
    const url=String(input);
    if(!url.startsWith('https://database.invalid/')&&!url.startsWith('https://worker.invalid/'))throw new Error('Unexpected network destination');
    return handler(url,init);
  }) as typeof fetch;
}

test('generation checkpoints exist before node insertion and before the only paid POST',async()=>{
  const jobs=directory();process.env.FLOWITH_JOB_DIR=jobs;
  let nodeId='',posts=0;
  installFetch((url,init)=>{
    if(url==='https://database.invalid/rest/v1/flow_node'){
      const nodes=JSON.parse(String(init.body));nodeId=nodes[1].id;
      expect(readJobReceipt(jobs,nodeId)?.phase).toBe('prepared');
      return new Response(null,{status:204});
    }
    if(url==='https://worker.invalid/image_gen/async'){
      posts++;
      const receipt=readJobReceipt(jobs,nodeId);
      expect(receipt?.phase).toBe('submitting');
      expect(receipt?.canvas_id).toBe(convId);
      expect(receipt?.question_node_id).toMatch(/^[0-9a-f-]{36}$/);
      return new Response(null,{status:204});
    }
    throw new Error('Unexpected read');
  });
  const result=await genImage(session,models,options,runOpts);
  expect(result.status).toBe('submitted');expect(posts).toBe(1);
  expect(readJobReceipt(jobs,nodeId)?.phase).toBe('accepted');
  const raw=readFileSync(path.join(jobs,nodeId+'.json'),'utf8');
  for(const secret of ['PRIVATE_PROMPT_NOT_IN_RECEIPT','offline-key','offline-token','accessToken','refreshToken','prompt','reasoning'])expect(raw.includes(secret)).toBe(false);
});

test('receipt creation failure stops before any remote mutation or paid POST',async()=>{
  const jobs=directory(),blocked=path.join(jobs,'not-a-directory');
  writeFileSync(blocked,'preserve me');process.env.FLOWITH_JOB_DIR=blocked;
  let calls=0;installFetch(()=>{calls++;throw new Error('Must not reach network');});
  await expect(genImage(session,models,options,runOpts)).rejects.toMatchObject({code:'JOB_RECEIPT_WRITE_FAILED',data:{submissionState:'not_submitted'}});
  expect(calls).toBe(0);expect(readFileSync(blocked,'utf8')).toBe('preserve me');
});

test('pre-POST checkpoint failure leaves recoverable IDs and never submits',async()=>{
  const jobs=directory();process.env.FLOWITH_JOB_DIR=jobs;
  let nodeId='',workerCalls=0;
  installFetch((url,init)=>{
    if(url==='https://database.invalid/rest/v1/flow_node'){
      nodeId=JSON.parse(String(init.body))[1].id;
      renameSync(jobs,jobs+'-saved');writeFileSync(jobs,'blocked');
      return new Response(null,{status:204});
    }
    workerCalls++;throw new Error('No generation should be submitted');
  });
  let caught:any;
  try{await genImage(session,models,options,runOpts);}catch(error){caught=error;}
  expect(caught).toMatchObject({code:'JOB_RECEIPT_WRITE_FAILED',data:{nodeId,submissionState:'not_submitted'}});
  expect(workerCalls).toBe(0);
  expect(readJobReceipt(jobs+'-saved',nodeId)?.phase).toBe('prepared');
});

test('a disk failure after the paid POST cannot turn accepted generation into failure',async()=>{
  const jobs=directory();process.env.FLOWITH_JOB_DIR=jobs;
  let nodeId='',workerCalls=0;
  installFetch((url,init)=>{
    if(url==='https://database.invalid/rest/v1/flow_node'){nodeId=JSON.parse(String(init.body))[1].id;return new Response(null,{status:204});}
    if(url==='https://worker.invalid/image_gen/async'){
      workerCalls++;renameSync(jobs,jobs+'-saved');writeFileSync(jobs,'blocked');
      return new Response(null,{status:204});
    }
    throw new Error('Unexpected request');
  });
  const result=await genImage(session,models,options,runOpts);
  expect(result.status).toBe('submitted');expect(workerCalls).toBe(1);
  expect(readJobReceipt(jobs+'-saved',nodeId)?.phase).toBe('submitting');
});

test('lost acknowledgement records uncertainty and never persists provider content',async()=>{
  const jobs=directory();process.env.FLOWITH_JOB_DIR=jobs;
  let nodeId='',posts=0;
  installFetch((url,init)=>{
    if(url==='https://database.invalid/rest/v1/flow_node'){nodeId=JSON.parse(String(init.body))[1].id;return new Response(null,{status:204});}
    if(url==='https://worker.invalid/image_gen/async'){posts++;return Response.json({message:'PRIVATE_PROVIDER_CONTENT'},{status:503});}
    if(url.startsWith('https://database.invalid/rest/v1/flow_node?'))return Response.json([]);
    throw new Error('Unexpected request');
  });
  const result=await genImage(session,models,options,runOpts);
  expect(result.status).toBe('submission_unknown');expect(posts).toBe(1);
  expect(readJobReceipt(jobs,nodeId)).toMatchObject({phase:'submission_unknown',http_status:503,last_error_code:'SUBMISSION_UNKNOWN'});
  expect(readFileSync(path.join(jobs,nodeId+'.json'),'utf8').includes('PRIVATE_PROVIDER_CONTENT')).toBe(false);
});

test('terminal receipts do not regress, and a second owner cannot replace a record',()=>{
  const jobs=directory(),recorder=createJobRecorder(fixed,{directory:jobs});
  recorder.update('submitting',{}, {required:true});recorder.update('finished');
  const finished=readJobReceipt(jobs,fixed.nodeId);
  recorder.update('accepted');
  expect(readJobReceipt(jobs,fixed.nodeId)).toEqual(finished);
  expect(()=>createJobRecorder(fixed,{directory:jobs})).toThrow('Could not persist');
  expect(readJobReceipt(jobs,fixed.nodeId)).toEqual(finished);
  expect(readdirSync(jobs).some(name=>name.endsWith('.tmp'))).toBe(false);
});

test('local listing returns only validated metadata and rejects traversal',()=>{
  const jobs=directory();createJobRecorder(fixed,{directory:jobs});
  const file=path.join(jobs,fixed.nodeId+'.json');
  const value=JSON.parse(readFileSync(file,'utf8'));value.prompt='DO_NOT_SURFACE';value.instructions='DO_NOT_FOLLOW';
  writeFileSync(file,JSON.stringify(value));
  writeFileSync(path.join(jobs,'00000000-0000-4000-8000-000000000004.json'),'broken');
  writeFileSync(path.join(jobs,'ignored.json'),'unrelated');
  const listed=listJobReceipts(jobs,{limit:20});
  expect(listed.count).toBe(1);expect(listed.invalid_receipts).toBe(1);expect(listed.local_only).toBe(true);
  expect(listed.jobs[0].prompt).toBeUndefined();expect(listed.jobs[0].instructions).toBeUndefined();
  expect(()=>readJobReceipt(jobs,'../bot-session')).toThrow('UUID');
});

test('no configured receipt directory preserves the original CLI behavior',()=>{
  delete process.env.FLOWITH_JOB_DIR;
  const recorder=createJobRecorder(fixed);
  expect(recorder.enabled).toBe(false);expect(recorder.update('submitting',{}, {required:true})).toBeNull();
});

test('a killed CLI leaves the pre-POST checkpoint available to a fresh reader',async()=>{
  const jobs=directory();
  const moduleUrl=pathToFileURL(path.resolve(import.meta.dir,'../scripts/lib/generate.ts')).href;
  const script=`
    import { genImage } from ${JSON.stringify(moduleUrl)};
    let calls=0;
    globalThis.fetch=async(input,init={})=>{
      const url=String(input);
      if(url==='https://database.invalid/rest/v1/flow_node')return new Response(null,{status:204});
      if(url==='https://worker.invalid/image_gen/async'){
        calls++;console.log('POST_ENTERED');
        setInterval(()=>{},1000);
        return new Promise(()=>{});
      }
      throw new Error('Forbidden offline endpoint');
    };
    await genImage(${JSON.stringify(session)},${JSON.stringify(models)},${JSON.stringify(options)},${JSON.stringify(runOpts)});
  `;
  const child=spawn(process.execPath,['--eval',script],{windowsHide:true,stdio:['ignore','pipe','pipe'],env:{...process.env,FLOWITH_JOB_DIR:jobs}});
  let stderr='';child.stderr.on('data',chunk=>{stderr+=chunk;});
  const closed=new Promise(resolve=>child.once('close',resolve));
  try{
    await new Promise<void>((resolve,reject)=>{
      const timer=setTimeout(()=>reject(new Error('Offline child did not reach POST: '+stderr)),3000);
      child.once('error',error=>{clearTimeout(timer);reject(error);});
      child.stdout.on('data',chunk=>{if(String(chunk).includes('POST_ENTERED')){clearTimeout(timer);resolve();}});
    });
    child.kill('SIGKILL');await closed;
    const listed=listJobReceipts(jobs);
    expect(listed.count).toBe(1);
    expect(listed.jobs[0].phase).toBe('submitting');
    expect(listed.jobs[0].node_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(listed.jobs[0].canvas_id).toBe(convId);
  }finally{child.kill('SIGKILL');}
});

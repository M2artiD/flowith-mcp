import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtemp, readFile, writeFile, readdir, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  createCliRunner, createResultReader, ToolFailure, fail, publicError,
  normalizeNode, allowedDownloadUrl, saveGeneratedResult,
} from '../mcp-core.mjs';

const nodeId='11111111-1111-4111-8111-111111111111';
const canvasId='22222222-2222-4222-8222-222222222222';
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/n4sAAAAASUVORK5CYII=','base64');
const completed={node_id:nodeId,canvas_id:canvasId,status:'finished',kind:'image',url:'https://images.flowith.net/result.png'};
const row=(status='init')=>({type:'result',data:{id:nodeId,conv_id:canvasId,type:'2',data:{status,isImage:true,value:status==='finished'?completed.url:'',model:'offline-image'}}});
const errorCode=code=>error=>{assert.ok(error instanceof ToolFailure);assert.equal(error.payload.code,code);return true;};

async function temp(t){
  const directory=await mkdtemp(path.join(tmpdir(),'flowith-mcp-core-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  return path.join(directory,'results');
}
async function absent(directory){
  await assert.rejects(access(directory),error=>error.code==='ENOENT');
}
function fakeSpawner(action) {
  let count=0,kills=0,lastOptions;
  const spawnProcess=(_command,_args,options)=>{
    count++;lastOptions=options;
    const child=new EventEmitter();
    child.stdout=new PassThrough();child.stderr=new PassThrough();
    child.kill=()=>{kills++;queueMicrotask(()=>child.emit('close',null));return true;};
    if(action)queueMicrotask(()=>action(child));
    return child;
  };
  return {spawnProcess,count:()=>count,kills:()=>kills,options:()=>lastOptions};
}

test('CLI error keeps provider code, recovery IDs, and structured cause at the MCP boundary',async()=>{
  const payload={type:'error',code:'SUBMISSION_UNKNOWN',message:'offline acknowledgement lost',data:{
    status:'submission_unknown',nodeId,convId:canvasId,questionNodeId:'33333333-3333-4333-8333-333333333333',
    cause:{code:'SERVER_ERROR',httpStatus:503,data:{request_id:'offline-request'}},
  }};
  const stub=fakeSpawner(child=>{child.stdout.end(JSON.stringify(payload));child.emit('close',1);});
  const run=createCliRunner({bun:'offline',cli:'offline',root:'.',bot:'codex',spawnProcess:stub.spawnProcess});
  await assert.rejects(run(['gen','image','offline'],1000),error=>{
    assert.deepEqual(error.payload,payload);
    const normalized=publicError(error);
    assert.equal(normalized.data.node_id,nodeId);
    assert.equal(normalized.data.canvas_id,canvasId);
    assert.deepEqual(normalized.data.cause,payload.data.cause);
    return true;
  });
  assert.equal(stub.count(),1);
  assert.equal(stub.options().windowsHide,true);
  assert.equal(stub.options().shell,false);
  assert.equal(stub.options().env.FLOWITH_NO_BROWSER,'1');
});

test('local timeout is unknown submission and never reported as provider generation failure',async()=>{
  const stub=fakeSpawner();
  const run=createCliRunner({bun:'offline',cli:'offline',root:'.',bot:'codex',spawnProcess:stub.spawnProcess});
  await assert.rejects(run(['gen','image','offline'],10),error=>{
    assert.equal(error.payload.code,'CLI_TIMEOUT');
    assert.equal(error.payload.data.submission_state,'unknown');
    assert.equal(error.payload.data.automatic_retry,false);
    assert.notEqual(error.payload.code,'GENERATION_FAILED');
    return true;
  });
  assert.equal(stub.count(),1);
  assert.equal(stub.kills(),1);
});

test('concurrent same-node checks share one request, reuse 3s cache, and refresh after expiry',async()=>{
  let now=0,calls=0,resolveFirst;
  const run=async(args)=>{
    assert.equal(args[0],'read-db');calls++;
    if(calls===1)return new Promise(resolve=>{resolveFirst=resolve;});
    return row('finished');
  };
  const read=createResultReader(run,{now:()=>now});
  const a=read({node_id:nodeId,canvas_id:canvasId});
  const b=read({node_id:nodeId,canvas_id:canvasId});
  resolveFirst(row());
  const [first,shared]=await Promise.all([a,b]);
  assert.equal(calls,1);assert.equal(first.status,'pending');assert.equal(shared.shared_request,true);
  now=2999;
  assert.equal((await read({node_id:nodeId,canvas_id:canvasId})).cached,true);
  assert.equal(calls,1);
  now=3000;
  assert.equal((await read({node_id:nodeId,canvas_id:canvasId})).status,'finished');
  assert.equal(calls,2);
});

test('waiting backs off read-only checks and never submits a second generation',async()=>{
  let now=0;const calls=[],sleeps=[];
  const read=createResultReader(async(args)=>{
    calls.push(args);return row(calls.length>=3?'finished':'init');
  },{now:()=>now,sleep:async(ms)=>{sleeps.push(ms);now+=ms;}});
  const result=await read({node_id:nodeId,canvas_id:canvasId,wait_seconds:40});
  assert.equal(result.status,'finished');
  assert.equal(result.polls,3);
  assert.deepEqual(sleeps,[5000,6000]);
  assert.ok(calls.every(args=>args[0]==='read-db' && args[1]===nodeId));
  assert.equal(result.waited_ms,11000);
});

test('pending result and wrong-canvas result cannot be downloaded',async(t)=>{
  const directory=await temp(t);let fetches=0;
  await assert.rejects(saveGeneratedResult({...completed,status:'pending'},directory,{fetcher:async()=>{fetches++;throw new Error('unexpected');}}),errorCode('RESULT_NOT_READY'));
  assert.throws(()=>normalizeNode(row(),nodeId),errorCode('NOT_FOUND'));
  assert.equal(fetches,0);
  await absent(directory);
});

test('media URLs require exact Flowith HTTPS host boundaries and safe URL authority',()=>{
  assert.equal(allowedDownloadUrl(completed.url).hostname,'images.flowith.net');
  assert.equal(allowedDownloadUrl('https://flowith.io:443/file').hostname,'flowith.io');
  for(const url of [
    'http://images.flowith.net/a','https://flowith.io.evil.test/a',
    'https://flowith.net@evil.test/a','https://user:password@flowith.io/a',
    'https://flowith.io:444/a','https://127.0.0.1/a','file:///tmp/a',
  ]) assert.throws(()=>allowedDownloadUrl(url),errorCode('MEDIA_HOST_NOT_ALLOWED'),url);
});

test('safe redirects download actual PNG bytes, verify dimensions/hash, and reuse identical file',async(t)=>{
  const directory=await temp(t);const urls=[];
  const fetcher=async(url,options)=>{
    urls.push(String(url));assert.equal(options.redirect,'manual');
    return urls.length%2===1
      ? new Response(null,{status:302,headers:{location:'https://cdn.flowith.io/output.png'}})
      : new Response(png,{headers:{'content-type':'image/png','content-length':String(png.length)}});
  };
  const saved=await saveGeneratedResult(completed,directory,{fetcher});
  assert.equal(saved.width,1);assert.equal(saved.height,1);
  assert.equal(saved.bytes,png.length);assert.match(saved.sha256,/^[0-9a-f]{64}$/);
  assert.deepEqual(await readFile(saved.file_path),png);
  assert.equal(saved.reused,false);
  const reused=await saveGeneratedResult(completed,directory,{fetcher});
  assert.equal(reused.file_path,saved.file_path);assert.equal(reused.reused,true);
  assert.deepEqual(await readdir(directory),[path.basename(saved.file_path)]);
});

test('redirect to a non-Flowith host is blocked before the second fetch or local write',async(t)=>{
  const directory=await temp(t);let calls=0;
  await assert.rejects(saveGeneratedResult(completed,directory,{fetcher:async()=>{
    calls++;return new Response(null,{status:302,headers:{location:'https://127.0.0.1/private'}});
  }}),errorCode('MEDIA_HOST_NOT_ALLOWED'));
  assert.equal(calls,1);await absent(directory);
});

test('redirect loops stop after four responses and create no output',async(t)=>{
  const directory=await temp(t);let calls=0;
  await assert.rejects(saveGeneratedResult(completed,directory,{fetcher:async()=>{
    calls++;return new Response(null,{status:302,headers:{location:'/again.png'}});
  }}),errorCode('DOWNLOAD_REDIRECT'));
  assert.equal(calls,4);await absent(directory);
});

test('unexpected content type is rejected even when the body starts with a PNG signature',async(t)=>{
  const directory=await temp(t);
  await assert.rejects(saveGeneratedResult(completed,directory,{fetcher:async()=>new Response(png,{headers:{'content-type':'text/html'}})}),errorCode('INVALID_MEDIA_TYPE'));
  await absent(directory);
});

test('declared and streamed size limits are both enforced before output is created',async(t)=>{
  const directory=await temp(t);
  await assert.rejects(saveGeneratedResult(completed,directory,{maxBytes:10,fetcher:async()=>new Response(png,{headers:{'content-type':'image/png','content-length':String(png.length)}})}),errorCode('DOWNLOAD_TOO_LARGE'));
  let cancelled=false;
  const body=new ReadableStream({
    start(controller){controller.enqueue(png.subarray(0,8));controller.enqueue(png.subarray(8));},
    cancel(){cancelled=true;},
  });
  await assert.rejects(saveGeneratedResult(completed,directory,{maxBytes:10,fetcher:async()=>new Response(body,{headers:{'content-type':'image/png'}})}),errorCode('DOWNLOAD_TOO_LARGE'));
  assert.equal(cancelled,true);await absent(directory);
});

test('conflicting existing files are preserved and temporary files are removed',async(t)=>{
  const directory=await temp(t);
  const fetcher=async()=>new Response(png,{headers:{'content-type':'image/png'}});
  const saved=await saveGeneratedResult(completed,directory,{fetcher});
  const sentinel='existing user file must not change';
  await writeFile(saved.file_path,sentinel);
  await assert.rejects(saveGeneratedResult(completed,directory,{fetcher}),errorCode('FILE_CONFLICT'));
  assert.equal(await readFile(saved.file_path,'utf8'),sentinel);
  assert.deepEqual(await readdir(directory),[path.basename(saved.file_path)]);
});

test('truncated PNG signature is rejected rather than saved as an image',async(t)=>{
  const directory=await temp(t);
  await assert.rejects(saveGeneratedResult(completed,directory,{fetcher:async()=>new Response(png.subarray(0,8),{headers:{'content-type':'image/png'}})}),errorCode('INVALID_MEDIA_DATA'));
  await absent(directory);
});

test('one caller cancelling a shared node check does not cancel other callers',async()=>{
  let complete;const controller=new AbortController();
  const read=createResultReader(async(_args,_timeout,{signal}={})=>new Promise((resolve,reject)=>{
    complete=()=>resolve(row());
    signal?.addEventListener('abort',()=>reject(fail('CANCELLED','offline cancellation')),{once:true});
  }));
  const first=read({node_id:nodeId},controller.signal);
  const second=read({node_id:nodeId});
  const settled=Promise.allSettled([first,second]);
  controller.abort();complete();
  const [a,b]=await settled;
  assert.equal(a.status,'rejected');
  assert.equal(b.status,'fulfilled');
  assert.equal(b.value.status,'pending');
});

test('a later shared caller can cancel its own wait without changing the original call',async()=>{
  let complete;const controller=new AbortController();
  const read=createResultReader(async()=>new Promise(resolve=>{complete=()=>resolve(row());}));
  const first=read({node_id:nodeId});
  const second=read({node_id:nodeId},controller.signal);
  const settled=Promise.allSettled([first,second]);
  controller.abort();complete();
  const [a,b]=await settled;
  assert.equal(a.status,'fulfilled');
  assert.equal(b.status,'rejected');
});

test('a bounded status check times out without classifying the remote generation as failed',{timeout:4000},async()=>{
  let requests=0;
  const read=createResultReader(async(_args,_timeout,{signal}={})=>new Promise((resolve,reject)=>{
    requests++;
    const safety=setTimeout(()=>reject(new Error('offline safety cutoff')),2500);
    const cancel=()=>{clearTimeout(safety);reject(fail('CANCELLED','offline read cancelled'));};
    if(signal?.aborted)cancel();else signal?.addEventListener('abort',cancel,{once:true});
  }));
  const started=performance.now();
  await assert.rejects(read({node_id:nodeId,wait_seconds:1}),errorCode('STATUS_CHECK_TIMEOUT'));
  assert.ok(performance.now()-started<2200,'The total status budget must include the first read.');
  assert.equal(requests,1);
});

test('bounded waiting retains the last pending state if a later read exceeds the total limit',{timeout:9000},async()=>{
  const calls=[];let clock=0;
  const read=createResultReader(async(args,_timeout,{signal}={})=>{
    calls.push(args);
    if(calls.length===1)return row();
    return new Promise((resolve,reject)=>{
      const safety=setTimeout(()=>reject(new Error('offline safety cutoff')),8000);
      const cancel=()=>{clearTimeout(safety);reject(fail('CANCELLED','offline read cancelled'));};
      if(signal?.aborted)cancel();else signal?.addEventListener('abort',cancel,{once:true});
    });
  },{now:()=>clock,sleep:async(ms)=>{clock+=ms;}});
  const result=await read({node_id:nodeId,wait_seconds:6});
  assert.equal(result.status,'pending');
  assert.equal(result.complete,false);
  assert.equal(result.wait_limit_reached,true);
  assert.equal(calls.length,2);
  assert.ok(calls.every(args=>args[0]==='read-db'));
});

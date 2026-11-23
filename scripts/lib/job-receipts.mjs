/**
 * Minimal local generation receipts. No session credentials, prompts or model output.
 * A receipt is a checkpoint, not a task queue: nothing here submits or retries work.
 */
import {
  mkdirSync, openSync, writeFileSync, fsyncSync, closeSync, renameSync,
  linkSync, unlinkSync, readFileSync, readdirSync, statSync
} from 'node:fs';
import { resolve, join } from 'node:path';
import { randomUUID } from 'node:crypto';

const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PHASES=new Set(['prepared','submitting','accepted','submission_unknown','finished','failed','not_submitted']);
const NEXT={
  prepared:new Set(['prepared','submitting','not_submitted']),
  submitting:new Set(['submitting','accepted','submission_unknown','finished','failed']),
  accepted:new Set(['accepted','finished','failed']),
  submission_unknown:new Set(['submission_unknown','accepted','finished','failed']),
  finished:new Set(['finished']),failed:new Set(['failed']),not_submitted:new Set(['not_submitted'])
};
function receiptError(code,message,jobId){
  const error=new Error(message);error.code=code;
  if(jobId)error.job_id=jobId;
  return error;
}
function jobPath(directory,jobId){
  if(typeof directory!=='string'||!directory)throw receiptError('JOB_RECEIPT_DIRECTORY_REQUIRED','A local receipt directory is required.');
  if(typeof jobId!=='string'||!UUID.test(jobId))throw receiptError('INVALID_JOB_ID','The job ID must be a UUID.');
  return join(resolve(directory),jobId.toLowerCase()+'.json');
}
function cleanReceipt(value,expectedId){
  const id=value?.job_id;
  if(!value||value.schema_version!==1||!UUID.test(id||'')||id!==value.node_id||
     (expectedId&&id.toLowerCase()!==expectedId.toLowerCase())||
     !UUID.test(value.canvas_id||'')||!UUID.test(value.question_node_id||'')||
     !['text','image','video'].includes(value.mode)||typeof value.model!=='string'||
     !value.model||value.model.length>160||!PHASES.has(value.phase)||
     !Number.isFinite(Date.parse(value.created_at))||!Number.isFinite(Date.parse(value.updated_at))||
     !Number.isSafeInteger(value.sequence)||value.sequence<0)
    throw receiptError('JOB_RECEIPT_INVALID','The local job receipt is invalid.',expectedId);
  // Explicit whitelist prevents arbitrary file fields from crossing into MCP results.
  return {
    schema_version:1,job_id:id,node_id:id,canvas_id:value.canvas_id,
    question_node_id:value.question_node_id,mode:value.mode,model:value.model,
    phase:value.phase,created_at:value.created_at,updated_at:value.updated_at,sequence:value.sequence,
    ...(typeof value.last_error_code==='string'&&/^[A-Z0-9_]{1,160}$/.test(value.last_error_code)?{last_error_code:value.last_error_code}:{}),
    ...(Number.isInteger(value.http_status)&&value.http_status>=100&&value.http_status<=599?{http_status:value.http_status}:{}),
    ...(Number.isFinite(value.elapsed_ms)&&value.elapsed_ms>=0?{elapsed_ms:Math.round(value.elapsed_ms)}:{})
  };
}
function atomicWrite(file,value,initial=false){
  const temp=file+'.'+process.pid+'.'+randomUUID()+'.tmp';
  let fd;
  try{
    fd=openSync(temp,'wx',0o600);
    writeFileSync(fd,JSON.stringify(value,null,2));
    fsyncSync(fd);closeSync(fd);fd=undefined;
    // Initial create is exclusive; subsequent updates have exactly one owner:
    // the generating CLI process for this randomly allocated node ID.
    if(initial)linkSync(temp,file);
    else renameSync(temp,file);
  }finally{
    if(fd!==undefined)try{closeSync(fd);}catch{}
    try{unlinkSync(temp);}catch{}
  }
}

/**
 * Default disabled unless FLOWITH_JOB_DIR is supplied.
 * Initial prepare and the pre-POST 'submitting' checkpoint must be durable.
 * Updates after the POST are best effort so logging cannot reverse paid success.
 */
export function createJobRecorder(base,{directory=process.env.FLOWITH_JOB_DIR,onWarning=()=>{}}={}){
  if(!directory)return {enabled:false,jobId:base.nodeId,update:()=>null};
  const file=jobPath(directory,base.nodeId),now=new Date().toISOString();
  let record=cleanReceipt({
    schema_version:1,job_id:base.nodeId,node_id:base.nodeId,canvas_id:base.convId,
    question_node_id:base.questionNodeId,mode:base.kind,model:base.model,
    phase:'prepared',created_at:now,updated_at:now,sequence:0
  },base.nodeId);
  try{
    mkdirSync(resolve(directory),{recursive:true});
    atomicWrite(file,record,true);
  }catch{
    throw receiptError('JOB_RECEIPT_WRITE_FAILED','Could not persist the prepared job receipt; no generation POST was attempted.',base.nodeId);
  }
  return {
    enabled:true,jobId:record.job_id,
    update(phase,details={}, {required=false}={}){
      if(!PHASES.has(phase)||!NEXT[record.phase].has(phase)){
        if(required)throw receiptError('JOB_RECEIPT_STATE_INVALID','Invalid local receipt state transition.',record.job_id);
        return record;
      }
      const next=cleanReceipt({
        ...record,phase,updated_at:new Date().toISOString(),sequence:record.sequence+1,
        ...('code'in details?{last_error_code:details.code}:{}),
        ...('httpStatus'in details?{http_status:details.httpStatus}:{}),
        ...('elapsedMs'in details?{elapsed_ms:details.elapsedMs}:{})
      },record.job_id);
      try{
        atomicWrite(file,next);
        record=next;
      }catch{
        if(required)throw receiptError('JOB_RECEIPT_WRITE_FAILED','Could not persist the pre-submission checkpoint; no generation POST was attempted.',record.job_id);
        // Keep in-memory progress monotonic even if this disk checkpoint failed.
        record=next;
        try{onWarning('Local job receipt update failed; the existing receipt still identifies the remote node.');}catch{}
      }
      return record;
    }
  };
}

/** Null means no local record; malformed records throw a typed local error. */
export function readJobReceipt(directory,jobId){
  const file=jobPath(directory,jobId);
  try{
    if(statSync(file).size>32*1024)throw receiptError('JOB_RECEIPT_INVALID','The local job receipt exceeds its metadata limit.',jobId);
    const raw=JSON.parse(readFileSync(file,'utf8'));
    return cleanReceipt(raw,jobId);
  }catch(error){
    if(error?.code==='ENOENT')return null;
    if(error?.code==='JOB_RECEIPT_INVALID')throw error;
    throw receiptError('JOB_RECEIPT_INVALID','The local job receipt could not be read.',jobId);
  }
}

/** Pure local listing. It does not check remote status or restart a generation. */
export function listJobReceipts(directory,{limit=20,phase}={}){
  if(!Number.isInteger(limit)||limit<1||limit>100)throw receiptError('INVALID_LIMIT','Receipt limit must be between 1 and 100.');
  if(phase!==undefined&&!PHASES.has(phase))throw receiptError('INVALID_PHASE','Unknown receipt phase.');
  if(typeof directory!=='string'||!directory)throw receiptError('JOB_RECEIPT_DIRECTORY_REQUIRED','A local receipt directory is required.');
  let entries;
  try{entries=readdirSync(resolve(directory),{withFileTypes:true});}
  catch(error){if(error?.code==='ENOENT')return {jobs:[],count:0,total:0,invalid_receipts:0,local_only:true};throw error;}
  const jobs=[];let invalid=0;
  for(const entry of entries){
    if(!entry.isFile()||!entry.name.endsWith('.json')||!UUID.test(entry.name.slice(0,-5)))continue;
    try{
      const record=readJobReceipt(directory,entry.name.slice(0,-5));
      if(record&&(!phase||record.phase===phase))jobs.push(record);
    }catch{invalid++;}
  }
  jobs.sort((a,b)=>b.updated_at.localeCompare(a.updated_at)||b.job_id.localeCompare(a.job_id));
  return {jobs:jobs.slice(0,limit),count:Math.min(limit,jobs.length),total:jobs.length,invalid_receipts:invalid,local_only:true};
}

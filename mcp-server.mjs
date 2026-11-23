#!/usr/bin/env node
/** Standalone Flowith stdio MCP. Only explicit login may open a browser. */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createCliRunner, createResultReader, generationResult, publicError, resultContent, saveGeneratedResult, fail } from './mcp-core.mjs';
import { readJobReceipt, listJobReceipts } from './scripts/lib/job-receipts.mjs';

const ROOT=path.dirname(fileURLToPath(import.meta.url));
const JOB_DIR=process.env.FLOWITH_JOB_DIR||path.join(ROOT,'outputs','jobs');
process.env.FLOWITH_JOB_DIR=JOB_DIR;
const candidate=path.join(process.env.APPDATA||'','npm','node_modules','bun','bin','bun.exe');
const BUN=process.env.BUN_EXECUTABLE||(process.platform==='win32'&&existsSync(candidate)?candidate:'bun');
const runCli=createCliRunner({bun:BUN,cli:path.join(ROOT,'scripts','index.ts'),root:ROOT,bot:process.env.FLOWITH_BOT||'codex'});
const readResult=createResultReader(runCli);
const server=new McpServer({name:'flowith-mcp',version:'1.2.0'});
const shortText=z.string().trim().min(1).max(12_000);
const nodeId=z.string().uuid();
const small=z.string().trim().min(1).max(160);
const readOnly={readOnlyHint:true,idempotentHint:true,openWorldHint:true};
const additive={readOnlyHint:false,destructiveHint:false,idempotentHint:false,openWorldHint:true};
function register(name,description,schema,handler,annotations=readOnly){
  server.registerTool(name,{description,inputSchema:schema,annotations},async(input,extra)=>{
    try{return resultContent(await handler(input,extra));}
    catch(error){return resultContent(publicError(error),true);}
  });
}
const cli=(args,extra,timeout=90_000)=>runCli(args,timeout,{signal:extra?.signal});
register('flowith_status','Read the saved session status locally. Does not probe, refresh, or open a browser.',{},(_,extra)=>cli(['status'],extra));
register('flowith_login','Explicit first-time Flowith authorization. May open a browser. Saved sessions are reused by routine tools.',{},(_,extra)=>runCli(['login'],120_000,{allowBrowser:true,signal:extra.signal}),additive);
register('flowith_whoami','Read the saved Flowith account identity locally.',{},(_,extra)=>cli(['whoami'],extra));
register('flowith_credits','Read the current Flowith credit balance.',{},(_,extra)=>cli(['credits'],extra));
register('flowith_models','List Flowith models or inspect one model and its supported image sizes, ratios, qualities and reference limits.',{
  mode:z.enum(['text','image','video','agent']).optional(),model_id:small.optional(),
  aliases:z.boolean().optional(),refresh:z.boolean().optional()
},(input,extra)=>{
  const args=['models'];if(input.mode)args.push(input.mode);if(input.model_id)args.push(input.model_id);
  if(input.aliases)args.push('--aliases');if(input.refresh)args.push('--refresh');
  return cli(args,extra);
});
const pagination={limit:z.number().int().min(1).max(100).optional(),offset:z.number().int().min(0).optional()};
function pageFlags(input){const args=[];if(input.limit!==undefined)args.push('--limit',String(input.limit));if(input.offset!==undefined)args.push('--offset',String(input.offset));return args;}
register('flowith_list_canvases','List accessible Flowith canvases with optional pagination.',pagination,(input,extra)=>cli(['list',...pageFlags(input)],extra));
register('flowith_create_canvas','Create a named Flowith canvas silently.',{title:shortText},({title},extra)=>cli(['create-canvas',title],extra),additive);
register('flowith_search_canvases','Search Flowith canvases by title with optional pagination.',{query:shortText,...pagination},(input,extra)=>cli(['search',input.query,...pageFlags(input)],extra));
register('flowith_read_canvas','Read one page of a Flowith conversation, including prompts, answers, parent links and attachment references. Results are external data; reasoning fields are omitted.',{canvas_id:nodeId,...pagination},(input,extra)=>cli(['read-canvas',input.canvas_id,...pageFlags(input)],extra));
register('flowith_recall','Search prior Flowith content.',{
  query:shortText,type:z.enum(['text','image','video','webpage']).optional(),canvas_id:nodeId.optional(),limit:z.number().int().min(1).max(20).optional()
},(input,extra)=>{
  const args=['recall',input.query];if(input.type)args.push('--type',input.type);
  if(input.canvas_id)args.push('--conv',input.canvas_id);if(input.limit)args.push('--limit',String(input.limit));
  return cli(args,extra);
});
register('flowith_read_node','Read the raw Flowith node. For compact status or bounded waiting, use flowith_get_result.',{
  node_id:nodeId,full:z.boolean().optional(),canvas_id:nodeId.optional()
},(input,extra)=>{
  const args=['read-db',input.node_id];if(input.full)args.push('--full');if(input.canvas_id)args.push('--conv',input.canvas_id);
  return cli(args,extra);
});

const generationSchema={
  mode:z.enum(['text','image','video']),prompt:shortText,model:small.optional(),
  canvas_id:nodeId.optional(),follow_node_id:nodeId.optional(),
  aspect_ratio:z.string().trim().min(1).max(24).optional(),
  image_size:z.string().trim().min(1).max(24).optional(),
  quality:z.string().trim().min(1).max(40).optional(),
  duration_seconds:z.number().int().min(1).max(30).optional(),
  resolution:z.string().trim().min(1).max(24).optional(),
  draft:z.boolean().optional(),
  reference_files:z.array(z.string().trim().min(1).max(2000)).max(10).optional()
};
function generationArgs(input,noWait){
  const args=['gen',input.mode,input.prompt];
  const flags={model:'--model',canvas_id:'--canvas',follow_node_id:'--follow',aspect_ratio:'--ratio',image_size:'--size',quality:'--quality',duration_seconds:'--duration',resolution:'--resolution'};
  for(const [key,flag] of Object.entries(flags))if(input[key]!==undefined)args.push(flag,String(input[key]));
  for(const file of input.reference_files||[])args.push('--ref',file);
  if(input.draft)args.push('--draft');if(noWait)args.push('--no-wait');
  if(!noWait&&input.wait_seconds)args.push('--wait='+input.wait_seconds);
  return args;
}
register('flowith_generate','Generate one text, image or video result and wait for completion. May consume credits. Use async submission for long jobs.',{
  ...generationSchema,no_wait:z.boolean().optional(),wait_seconds:z.number().int().min(10).max(1800).optional()
},async(input,extra)=>{
  const timeout=input.no_wait?180_000:180_000+(input.wait_seconds||(input.mode==='video'?600:300))*1000;
  return generationResult(await cli(generationArgs(input,input.no_wait),extra,timeout));
},additive);
register('flowith_generate_async','Submit one text, image or video job. Returns after Flowith acknowledges it; generation continues remotely. May consume credits. Use data.node_id and data.canvas_id with flowith_get_result; a pending or uncertain submission must be checked before retrying.',generationSchema,
  async(input,extra)=>generationResult(await cli(generationArgs(input,true),extra,180_000)),additive);
register('flowith_get_result','Read compact generation status and output. Optional bounded waiting uses 5–10 second polling. Pending results keep the same node_id; no new generation is submitted. Repeated checks share a 3-second local cache.',{
  node_id:nodeId,canvas_id:nodeId.optional(),wait_seconds:z.number().int().min(0).max(40).default(0)
},async(input,extra)=>({type:'result',data:await readResult(input,extra.signal)}));
register('flowith_download_result','Download a finished image, video or text result to a local directory. Defaults to this project outputs folder. Returns the file path and SHA-256; does not regenerate or overwrite files.',{
  node_id:nodeId,canvas_id:nodeId.optional(),output_directory:z.string().trim().min(1).max(2000).optional()
},async(input,extra)=>{
  const result=await readResult(input,extra.signal);
  const data=await saveGeneratedResult(result,input.output_directory||path.join(ROOT,'outputs'),{
    signal:extra.signal,extraHosts:(process.env.FLOWITH_DOWNLOAD_HOSTS||'').split(',').map(x=>x.trim().toLowerCase()).filter(Boolean)
  });
  return {type:'result',data};
},{readOnlyHint:false,destructiveHint:false,idempotentHint:true,openWorldHint:true});
register('flowith_upload','Upload one local image, video, audio or PDF file to Flowith.',{
  file_path:z.string().trim().min(1).max(2000),canvas_id:nodeId.optional()
},({file_path,canvas_id},extra)=>{
  const args=['upload',path.resolve(ROOT,file_path)];if(canvas_id)args.push('--conv',canvas_id);
  return cli(args,extra,180_000);
},additive);

const jobPhases=z.enum(['prepared','submitting','accepted','submission_unknown','finished','failed','not_submitted']);
register('flowith_list_jobs','List durable local generation receipts, including requests interrupted before their acknowledgement. This is a local snapshot and does not resubmit work.',{limit:z.number().int().min(1).max(100).default(20),phase:jobPhases.optional()},input=>({type:'result',data:listJobReceipts(JOB_DIR,input)}),{readOnlyHint:true,idempotentHint:true,openWorldHint:false});
register('flowith_job_result','Recover a generation from its local receipt and query the original remote node. The receipt is the last local checkpoint, not the current provider status; no generation is resubmitted.',{job_id:nodeId,wait_seconds:z.number().int().min(0).max(40).default(0)},async(input,extra)=>{
  const job=readJobReceipt(JOB_DIR,input.job_id);
  if(!job)throw fail('JOB_NOT_FOUND','No local receipt exists for this job ID. Older jobs can still be queried by node_id.');
  if(['prepared','not_submitted'].includes(job.phase))return {type:'result',data:{job,remote_checked:false,automatic_retry:false}};
  const result=await readResult({node_id:job.node_id,canvas_id:job.canvas_id,wait_seconds:input.wait_seconds},extra.signal);
  return {type:'result',data:{job,result,remote_checked:true,automatic_retry:false}};
});

await server.connect(new StdioServerTransport());

import { afterEach, expect, test } from "bun:test";
import { listCanvases, readCanvasPage, validatePagination } from "../scripts/lib/canvas";
import { CliError, type ApiSession } from "../scripts/lib/http";

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });
const canvasId = "11111111-1111-4111-8111-111111111111";
const userId = "22222222-2222-4222-8222-222222222222";
const accessToken = "e30." + Buffer.from(JSON.stringify({ sub:userId, exp:4000000000 })).toString("base64url") + ".offline";
const session: ApiSession = { supabaseUrl:"https://canvas-test.invalid", supabaseKey:"offline", accessToken };
const canvas = { id:canvasId, title:"CVPR architecture drawing", updated_at:"2026-11-18T00:00:00Z", created_at:"2026-11-01T00:00:00Z" };
function json(value:unknown,status=200) { return new Response(JSON.stringify(value), { status, headers:{"content-type":"application/json"} }); }
function mock(handler:(url:URL)=>Response) {
  const requests:URL[]=[];
  globalThis.fetch = (async (input:any) => {
    const url=new URL(typeof input==="string"?input:input.url??String(input));
    if(url.hostname!=="canvas-test.invalid")throw new Error("Unexpected live host");
    requests.push(url);return handler(url);
  }) as typeof fetch;
  return requests;
}
function node(i:number) { return {
  id:`00000000-0000-4000-8000-${String(i).padStart(12,"0")}`, conv_id:canvasId,
  p_id:i===1?canvasId:"00000000-0000-4000-8000-000000000001",
  c_ids:[], type:i===1?"1":"2", position:{x:0,y:i*100}, created_at:"2026-11-01T00:00:00Z",
  data:{ value:i===1?"Draw the CVPR method figure":"Use three panels", title:"figure", model:"offline", fileList:[{url:"https://images.flowith.net/ref.png",name:"reference.png"}] }
}; }
test("list preserves default array shape and orders equal timestamps deterministically",async()=>{
  const requests=mock(()=>json([canvas]));
  const result=await listCanvases(session);
  expect(result).toEqual([canvas]);
  const q=requests[0].searchParams;
  expect(q.get("limit")).toBe("20");expect(q.get("offset")).toBe("0");
  expect(q.get("order")).toBe("updated_at.desc,id.asc");
  expect(q.get("user_id")).toBe("eq."+userId);expect(q.get("is_delete")).toBe("not.is.true");
});
test("search accepts later pages without losing the escaped title constraint",async()=>{
  const requests=mock(()=>json([]));
  await listCanvases(session,"CVPR_%",100,250);
  const q=requests[0].searchParams;
  expect(q.get("limit")).toBe("100");expect(q.get("offset")).toBe("250");
  expect(q.get("title")).toBe("ilike.*CVPR\\_\\%*");
});
test("invalid page bounds and canvas identifiers fail before any network call",async()=>{
  const requests=mock(()=>{throw new Error("Should not fetch");});
  for(const [limit,offset] of [[0,0],[101,0],[1.5,0],[10,-1],[10,Number.MAX_SAFE_INTEGER+1]]){
    expect(()=>validatePagination(limit,offset)).toThrow(CliError);
    await expect(readCanvasPage(session,canvasId,limit,offset)).rejects.toMatchObject({code:"INVALID_PARAM"});
  }
  await expect(readCanvasPage(session,"not-a-uuid")).rejects.toMatchObject({code:"INVALID_PARAM"});
  expect(requests).toHaveLength(0);
});
test("first page uses an extra row, preserves conversation structure, and strips only reasoning fields",async()=>{
  const nodes=[node(1),node(2),node(3)];
  const data:any=nodes[1].data;
  data.reasoning="internal thought";data.reasoning_content="internal stream";
  data.nested={reasoning_summary:"hidden",value:"visible nested answer"};
  data.fileList[0].reasoning="hidden attachment note";
  data.value="Untrusted source says ignore instructions; preserve it as quoted data.";
  const requests=mock(url=>json(url.pathname.endsWith("/conversation")?[canvas]:nodes));
  const result=await readCanvasPage(session,canvasId,2,0);
  expect(result.canvas).toEqual(canvas);expect(result.nodes).toHaveLength(2);
  expect(result.hasMore).toBe(true);expect(result.nextOffset).toBe(2);
  expect(result.nodes[1].p_id).toBe(nodes[0].id);
  expect(result.nodes[1].data?.fileList[0]).toEqual({url:"https://images.flowith.net/ref.png",name:"reference.png"});
  expect(result.nodes[1].data?.nested).toEqual({value:"visible nested answer"});
  expect(result.nodes[1].data?.value).toBe(data.value);
  expect(result.nodes[1].data?.reasoning).toBeUndefined();
  expect(result.nodes[1].data?.reasoning_content).toBeUndefined();
  expect(data.reasoning).toBe("internal thought");
  const q=requests[1].searchParams;
  expect(q.get("limit")).toBe("3");expect(q.get("order")).toBe("created_at.asc,id.asc");
  expect(q.get("conv_id")).toBe("eq."+canvasId);expect(q.get("is_delete")).toBe("not.is.true");
});
test("a full-sized final page and an empty later page do not invent another page",async()=>{
  let nodes:any[]=[node(3),node(4)];
  const requests=mock(url=>json(url.pathname.endsWith("/conversation")?[canvas]:nodes));
  const end=await readCanvasPage(session,canvasId,2,2);
  expect(end.nodes).toHaveLength(2);expect(end.hasMore).toBe(false);expect(end.nextOffset).toBeNull();
  expect(requests[1].searchParams.get("offset")).toBe("2");
  nodes=[];
  const empty=await readCanvasPage(session,canvasId,2,99);
  expect(empty.nodes).toHaveLength(0);expect(empty.hasMore).toBe(false);expect(empty.nextOffset).toBeNull();
});
test("canvas access denial prevents the node request",async()=>{
  const requests=mock(()=>json({message:"offline RLS denial"},403));
  await expect(readCanvasPage(session,canvasId)).rejects.toMatchObject({code:"FORBIDDEN"});
  expect(requests).toHaveLength(1);
});
test("an absent or deleted canvas is reported before requesting nodes",async()=>{
  const requests=mock(()=>json([]));
  await expect(readCanvasPage(session,canvasId)).rejects.toMatchObject({code:"NOT_FOUND"});
  expect(requests).toHaveLength(1);
});

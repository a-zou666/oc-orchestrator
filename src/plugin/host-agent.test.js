import test from 'node:test';
import assert from 'node:assert/strict';
import { completeHostAgent, validateAgentCatalog } from './host-agent.js';
import { createRuntime } from './runtime.js';
const config={agent_engine:'pi',provider_id:'local',model:'test',workspacePath:'C:/w',reasoning:{},role:'planner'};
const entry={engine:'pi',label:'Pi',available:true,readOnly:true,providers:[{id:'local',label:'Local'}],models:[{id:'test',label:'Test'}],efforts:[]};
function host(run) {
 const listeners=new Set();const ctx={pluginId:'oc',events:{on(topic,fn){assert.equal(topic,'agent://oc');listeners.add(fn);return ()=>listeners.delete(fn);}},agent:{async catalog(){return [entry];},async interrupt(id){ctx.interrupted=id;return true;},async start(spec){ctx.spec=spec;const runId=`pa-oc-${spec.requestId}`;await run((kind,data)=>{for(const fn of listeners) fn({runId,kind,data});},ctx);return {runId,sessionId:null};}}};
 return {ctx,listeners};
}
test('host adapter accepts events before start resolves, returns OC tool requests and cleans subscription',async()=>{
 const {ctx,listeners}=host(async emit=>{emit('delta',JSON.stringify({text:'',toolCalls:[{id:'x',name:'write_file',input:{path:'x',content:'a'}}]}));emit('usage',{input_tokens:128,output_tokens:12,cached_input_tokens:64});emit('done',null);});
 const result=await completeHostAgent(ctx,config,{system:'system',messages:[],tools:[{name:'write_file'}]});
 assert.equal(ctx.spec.readOnly,true);assert.equal(result.toolCalls[0].name,'write_file');assert.equal(result.usage.total_tokens,140);assert.equal(result.usage.cached_input_tokens,64);assert.equal(listeners.size,0);
});
test('host adapter refuses unsupported reasoning, unsafe native engines and missing usage without fallback',async()=>{
 const {ctx,listeners}=host(async emit=>{emit('delta','{"text":"ok","toolCalls":[]}');emit('done');});
 await assert.rejects(completeHostAgent(ctx,{...config,reasoning:{effort:'high'}},{messages:[],tools:[]}),/不支持思考/);
 ctx.agent.catalog=async()=>[{...entry,readOnly:false}];
 await assert.rejects(completeHostAgent(ctx,config,{messages:[],tools:[]}),/不支持 readOnly/);
 ctx.agent.catalog=async()=>[entry];
 await assert.rejects(completeHostAgent(ctx,config,{messages:[],tools:[]}),/未提供用量/);assert.equal(listeners.size,0);
 assert.throws(()=>validateAgentCatalog([{engine:'fake'}]),/不符合/);
});
test('abort interrupts the matching host run and removes subscription',async()=>{
 const abort=new AbortController();
 const {ctx,listeners}=host(async()=>{queueMicrotask(()=>abort.abort(new Error('cancelled')));});
 await assert.rejects(completeHostAgent(ctx,config,{messages:[],tools:[]},{signal:abort.signal}),/cancelled/);
 assert.equal(ctx.interrupted,`pa-oc-${ctx.spec.requestId}`);assert.equal(listeners.size,0);
});
test('workspace controller leases share state and remain usable after another view unmounts',async()=>{
 const data=new Map(), listeners=new Map();
 const ctx={pluginId:'oc',events:{on(k,fn){listeners.set(k,fn);return ()=>listeners.delete(k);},async emit(k,e){await listeners.get(k)?.(e);}},storage:{async get(k){return data.get(k);},async set(k,v){data.set(k,v);},async delete(k){data.delete(k);}},bridge:{async invoke(){throw new Error("unexpected bridge call");}}};
 const runtime=createRuntime(ctx);const a=runtime.acquireController({workspacePath:'C:/w'});const b=runtime.acquireController({workspacePath:'C:/w'});
 await a.ready();assert.equal(a.engine,b.engine);a.dispose();assert.equal(b.engine.snapshot().phase,'idle');
 await runtime.importConfig(JSON.stringify({planner_protocol:'host_agent',planner_agent_engine:'pi',planner_provider_id:'local',planner_model:'test',planner_reasoning:{}}));
 assert.equal(b.engine.snapshot().providers.planner.engine,'pi');b.dispose();runtime.dispose();assert.equal(listeners.size,0);
});

test('GUI runtime refreshes shared settings only on config events or demand, without background reads',async(t)=>{
 const data=new Map(), listeners=new Map();let shared={planner_model:'old'},reads=0;
 t.mock.timers.enable({apis:['setTimeout']});
 const ctx={pluginId:'oc',events:{on(topic,fn){listeners.set(topic,fn);return ()=>listeners.delete(topic);},async emit(topic,event){await listeners.get(topic)?.(event);}},storage:{async get(k){return data.get(k);},async set(k,v){data.set(k,v);},async delete(k){data.delete(k);}},bridge:{async invoke(){throw new Error('unexpected bridge');}}};
 const runtime=createRuntime(ctx,{settings:{async read(){reads++;return shared;},async write(v){shared=v;}}});
 try {
  const c=runtime.acquireController({workspacePath:'C:/w'});await c.ready();assert.equal(c.engine.snapshot().providers.planner.model,'old');
  shared={...shared,planner_model:'external-cli-change'};
  const initialReads=reads;t.mock.timers.tick(60_000);await Promise.resolve();assert.equal(reads,initialReads);
  assert.equal(c.engine.snapshot().providers.planner.model,'old');
  await ctx.events.emit('plugin-config://changed',{pluginId:'different'});assert.equal(reads,initialReads);
  await ctx.events.emit('plugin-config://changed',{pluginId:'oc'});
  assert.equal(c.engine.snapshot().providers.planner.model,'external-cli-change');
  assert.equal(data.get('config.planner_model'),'external-cli-change');
  let publications=0;const unsubscribe=c.engine.subscribe(()=>publications++);
  const before=publications;await runtime.refreshConfig();assert.equal(publications,before,'unchanged disk config must not publish');unsubscribe();
 } finally {runtime.dispose();}
});
test('last view lease release preserves active plan approval; runtime disposal cancels it',async()=>{
 const data=new Map();
 const ctx={pluginId:'oc',events:{on(){return ()=>{};},async emit(){}},storage:{async get(k){return data.get(k);},async set(k,v){data.set(k,v);},async delete(k){data.delete(k);}},bridge:{async invoke(){return {status:200,body:JSON.stringify({usage:{prompt_tokens:3,completion_tokens:2,total_tokens:5},choices:[{message:{content:JSON.stringify({type:'plan',steps:[{id:'one',title:'Edit',description:'Edit',verification:['npm test']}],verification_commands:['npm test'],replan_triggers:['failure']})}}]})};}}};
 const runtime=createRuntime(ctx);const a=runtime.acquireController({workspacePath:'C:/w'});const b=runtime.acquireController({workspacePath:'C:/w'});
 await a.ready();await a.importConfig(JSON.stringify({planner_model:'x',executor_model:'x',planner_api_key:'test',executor_api_key:'test',planApprovalMode:'review'}));
 const work=a.engine.submit('implement edit');
 for(let i=0;i<100&&!b.engine.snapshot().pendingPlanApproval;i++) await new Promise(resolve=>setImmediate(resolve));
 assert.ok(b.engine.snapshot().pendingPlanApproval,JSON.stringify(b.engine.snapshot()));a.dispose();b.dispose();
 assert.equal(b.engine.snapshot().phase,'awaiting_plan_approval');runtime.dispose();await work;
 assert.equal(b.engine.snapshot().pendingPlanApproval,null);
});
test('event refresh failure blocks requests and on-demand refresh recovers; disposal removes listener',async()=>{
 let failing=false,reads=0, shared={planner_model:'x'};const data=new Map();
 const listeners=new Map();
 const ctx={pluginId:'oc',events:{on(topic,fn){listeners.set(topic,fn);return ()=>listeners.delete(topic);},async emit(topic,event){await listeners.get(topic)?.(event);}},storage:{async get(k){return data.get(k);},async set(k,v){data.set(k,v);},async delete(k){data.delete(k);}},bridge:{async invoke(){throw new Error('must not call provider');}}};
 const runtime=createRuntime(ctx,{settings:{async read(){reads++;if(failing)throw new Error('shared file unreadable');return shared;},async write(v){shared=v;}}});
 const c=runtime.acquireController({workspacePath:'C:/w'});await c.ready();failing=true;
 await assert.rejects(ctx.events.emit('plugin-config://changed',{pluginId:'oc'}),/unreadable/);
 assert.match(c.engine.snapshot().configurationError,/unreadable/);
 await c.engine.submit('hello');assert.match(c.engine.snapshot().error.message,/unreadable/);
 failing=false;await runtime.refreshConfig();assert.equal(c.engine.snapshot().configurationError,null);
 runtime.dispose();const before=reads;assert.equal(listeners.size,0);
 await ctx.events.emit('plugin-config://changed',{pluginId:'oc'});assert.equal(reads,before);
});

test('available engine with no providers uses its actual default configuration; Executor need not support readOnly',async()=>{
 const {ctx}=host(async emit=>{emit('delta','{"text":"ok","toolCalls":[]}');emit('usage',{input_tokens:1,output_tokens:1});emit('done');});
 ctx.agent.catalog=async()=>[{...entry,engine:'codex',readOnly:false,providers:[],models:[{id:'test',label:'Test'}]}];
 const selected={...config,role:'executor',agent_engine:'codex',provider_id:''};
 const result=await completeHostAgent(ctx,selected,{messages:[],tools:[]});
 assert.equal(result.text,'ok');assert.equal(ctx.spec.providerId,'');assert.equal(ctx.spec.model,'test');assert.equal(ctx.spec.readOnly,false);
 await assert.rejects(completeHostAgent(ctx,{...selected,role:'planner'},{messages:[],tools:[]}),/Planner 需要只读/);
 await assert.rejects(completeHostAgent(ctx,{...selected,provider_id:'missing'},{messages:[],tools:[]}),/渠道已不存在/);
});



test('Pi usage adds disjoint cache input exactly once',async()=>{
 const {ctx}=host(async emit=>{emit('delta','{"text":"ok","toolCalls":[]}');emit('usage',{input:10,output:5,cacheRead:20,cacheWrite:3});emit('done');});
 const result=await completeHostAgent(ctx,config,{messages:[],tools:[]});
 assert.deepEqual(result.usage,{input_tokens:33,output_tokens:5,total_tokens:38,cached_input_tokens:20});
});

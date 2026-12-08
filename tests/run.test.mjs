import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {runCommand,loadStore,secretToolStore} from '../dist/run/index.js';
import {saveSignIn,clearSignIn,findSignIn} from '../dist/console/index.js';
import {EXIT} from '../dist/gate/index.js';

// The planned test-run flow (zof runs create --repo, alias zof run). Synthetic values only; no real network, keychain, tokens or customers.
const TOKEN='zofcli_'+'Ab3dE5'.repeat(6);
const CONSOLE='https://console.example.test';
const SHA='1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b';
const RUN='mrun_01HZX3K9Q7W2M4N5P6R7S8T9VA';
const T1='mtsk_01HZX3K9Q7W2M4N5P6R7S8T9V1',T2='mtsk_01HZX3K9Q7W2M4N5P6R7S8T9V2',T3='mtsk_01HZX3K9Q7W2M4N5P6R7S8T9V3';
const PLAN='9f'.repeat(32);
const NOW=Date.parse('2030-01-01T00:00:00Z');
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const json=(status,body,headers={})=>({status,headers:{'content-type':'application/json',...headers},text:JSON.stringify(body)});
const signedIn=(over={})=>JSON.stringify({v:1,console:CONSOLE,token:TOKEN,expires_at:NOW+3600_000,...over});

function memoryStore(initial=null){let value=initial;return {name:'the test keychain',get:async()=>value,set:async s=>{value=s;},delete:async()=>{const had=value!==null;value=null;return had;},peek:()=>value};}

/** Runs a command against scripted console routes, a spawn spy and a fake clock. */
const fromStore=store=>async()=>{const raw=store?await store.get():null;try{const v=JSON.parse(raw);return v&&v.v===1?v:null;}catch{return null;}};
async function harness(command,argv,{store=memoryStore(signedIn()),signIn=fromStore(store),routes={},interactive=false,answers=[],env={},spawnScript=()=>({code:1,stdout:''}),interruptOn}={}){
  let t=NOW;const requests=[];const lines=[];const spawns=[];const sleeps=[];const queues=Object.fromEntries(Object.entries(routes).map(([k,v])=>[k,[...v]]));let interrupt=()=>{};let asked=[];
  const http=async req=>{const url=new URL(req.url);requests.push({...req,path:url.pathname+url.search,json:req.body?JSON.parse(req.body):undefined});
    const key=`${req.method} ${url.pathname}`;const q=queues[key];if(!q||!q.length)throw new Error('no route '+key);const next=q.length>1?q.shift():q[0];
    if(interruptOn&&interruptOn(req))interrupt();const r=typeof next==='function'?next(req):next;if(r instanceof Error)throw r;return r;};
  const spawn=async(command,args,options={})=>{spawns.push({command,args:[...args],stdin:options.stdin});return spawnScript(command,args,options);};
  const deps={version:'0.0.0-test',env,http,spawn,signIn,now:()=>t,sleep:async ms=>{sleeps.push(ms);t+=ms;},uuid:()=>crypto.randomUUID(),
    write:(stream,line)=>lines.push({stream,line}),interactive,ask:async q=>{asked.push(q);return answers.shift()??null;},onInterrupt:h=>{interrupt=h;return()=>{interrupt=()=>{};};}};
  const code=await runCommand(argv,deps);
  return {code,requests,lines,spawns,sleeps,asked,store,out:lines.map(l=>l.line).join('\n')};
}

const task=(id,over={})=>({task_id:id,category:'security',title:'Headers',state:'proposed',default_ticked:true,gate:{ok:true},...over});
const planned=(over={})=>json(200,{run_id:RUN,state:'planned',plan_sha256:PLAN,plan_expires_at:'2030-01-01T00:30:00Z',billing:{mode:'credits',estimate_credits:12},
  tasks:[task(T1),extra()],...over});
// A lead the Tester carried into a category nobody asked for: optional, so leaving it unstarted is not a gap.
const extra=(over={})=>task(T3,{category:'privacy',title:'Cookies',default_ticked:false,raised:{from_category:'security',reason:'Cookie seen'},...over});
const gated=(over={})=>task(T2,{title:'Login flow',default_ticked:false,gate:{ok:false,code:'address_not_verified',message:'Prove you control the address first.'},...over});
const runArgs=['--repo','acme/app','--commit',SHA,'--site','https://staging.example.test','--site-env','staging','--category','security'];
const happyRoutes=(over={})=>({
  'POST /api/runs/plan':[json(202,{run_id:RUN,state:'planning'})],
  [`GET /api/runs/${RUN}`]:[json(200,{run_id:RUN,state:'planning'}),planned(),json(200,{run_id:RUN,state:'finished',tasks:[task(T1,{state:'finished',outcome:'passed'})]})],
  [`POST /api/runs/${RUN}/start`]:[json(202,{run_id:RUN,tasks:[{task_id:T1,child_run_id:null}]})],
  [`GET /api/runs/${RUN}/events`]:[json(200,{run_id:RUN,state:'running',events:[{seq:1,type:'manual_run.task.state',task_id:T1,detail:{from:'proposed',to:'running'}},{seq:2,type:'manual_run.task.finding',task_id:T1,detail:{title:'Missing HSTS',severity:'low',confirmed:true}},{seq:3,type:'manual_run.task.finding',task_id:T1,detail:{title:'Maybe',severity:'high',confirmed:false}}],next_after:3}),
    json(200,{run_id:RUN,state:'finished',events:[{seq:4,type:'manual_run.task.outcome',task_id:T1,detail:{outcome:'passed'}}],next_after:4})],
  ...over,
});
const noToken=r=>{assert.ok(!r.out.includes(TOKEN),'the token is never printed');for(const s of r.spawns)assert.ok(!s.args.some(a=>a.includes(TOKEN)),'no argv carries the token: '+s.args.join(' '));};

// ── zof run ──────────────────────────────────────────────────────────────────

test('run: plans, shows gates and price, starts exactly the ticked tests, follows to the end',async()=>{
  const r=await harness('run',[...runArgs,'--authorize','https://staging.example.test','--yes'],{routes:happyRoutes()});
  assert.equal(r.code,EXIT.pass,r.out);
  const plan=r.requests.find(q=>q.path==='/api/runs/plan');
  assert.deepEqual(plan.json,{repo:'acme/app',sha:SHA,ref:{kind:'commit',label:SHA},site_url:'https://staging.example.test',environment:{site:'staging'},categories:['security']});
  assert.equal(plan.headers.authorization,'Bearer '+TOKEN);assert.match(plan.headers['idempotency-key'],UUID);
  const start=r.requests.find(q=>q.path===`/api/runs/${RUN}/start`);
  assert.deepEqual(start.json,{plan_sha256:PLAN,approved_task_ids:[T1],authorized_origins:['https://staging.example.test']});
  assert.match(start.headers['idempotency-key'],UUID);
  assert.match(r.out,/\[x\] Headers/);assert.ok(!r.out.includes('Not run:'),r.out);
  assert.match(r.out,/\[ \] Cookies: Optional/);assert.match(r.out,/Price: 12 credits · plan 9f9f9f9f9f9f/);
  assert.match(r.out,/Headers: finding \(low\) Missing HSTS/);assert.ok(!r.out.includes('Maybe'),'unconfirmed findings stay on the run page');
  assert.match(r.out,/Run finished: 1 passed, 0 found issues, 0 couldn't be checked/);
  assert.ok(r.requests.some(q=>q.path===`/api/runs/${RUN}/events?after=3`),'events resume after the last sequence');
  assert.ok(!r.requests.some(q=>q.path.endsWith('/cancel')));noToken(r);
});

test('run: a terminal still asks even with --yes; anything but yes starts nothing',async()=>{
  const r=await harness('run',[...runArgs,'--yes'],{interactive:true,answers:['n'],routes:happyRoutes()});
  assert.equal(r.code,EXIT.blocked);assert.deepEqual(r.asked,['Run 1 test for 12 credits? [y/N] ']);
  assert.ok(!r.requests.some(q=>q.path.endsWith('/start')));assert.match(r.out,/Not started/);
  const yes=await harness('run',runArgs,{interactive:true,answers:['y'],routes:happyRoutes()});assert.equal(yes.code,EXIT.pass,yes.out);
  assert.ok(yes.requests.some(q=>q.path.endsWith('/start')));
  for(const reply of ['','yes please',null]){const no=await harness('run',runArgs,{interactive:true,answers:[reply],routes:happyRoutes()});assert.equal(no.code,EXIT.blocked,String(reply));}
});

test('run: a requested test or category that never runs exits 1 and is named, even when the rest pass',async t=>{
  const privacy=[...runArgs,'--category','privacy'];
  for(const [name,argv,tasks,line] of [
    ['a blocked test',runArgs,[task(T1),gated()],/^Not run: Login flow \(security\): Prove you control the address first\. \(address_not_verified\)$/m],
    ['an unticked test Zof did not add itself',privacy,[task(T1),extra({raised:null})],/^Not run: Cookies \(privacy\): Not started from here/m],
    ['an unreadable raised marker is not optional',runArgs,[task(T1),extra({raised:true})],/^Not run: Cookies \(privacy\)/m],
    ['a category with no test',privacy,[task(T1)],/^Not run: privacy: Zof planned no test for it\.$/m],
    ['a category with only an unstarted optional test',privacy,[task(T1),extra()],/^Not run: privacy: no test of this category was started\.$/m],
    ['an unreadable planned test',runArgs,[task(T1),{task_id:12,category:'security'}],/^Not run: 1 planned test Zof's answer did not describe\.$/m],
  ]) await t.test(name,async()=>{
    const r=await harness('run',[...argv,'--yes','--json'],{routes:happyRoutes({[`GET /api/runs/${RUN}`]:[planned({tasks}),json(200,{run_id:RUN,state:'finished',tasks:[task(T1,{outcome:'passed'})]})]})});
    assert.equal(r.code,EXIT.blocked,r.out);assert.match(r.out,line);
    assert.deepEqual(r.requests.find(q=>q.path.endsWith('/start')).json.approved_task_ids,[T1]);
    const summary=JSON.parse(r.lines.find(l=>l.stream==='out').line);
    assert.equal(summary.passed,1);assert.equal(summary.not_run.length,1);noToken(r);
  });
});

test('run: the older category names count as the category they are shown under',async()=>{
  const argv=[...runArgs.slice(0,-1),'ai','--category','data','--yes'];
  const tasks=[task(T1),task(T2,{category:'reliability'})];
  const r=await harness('run',argv,{routes:happyRoutes({[`GET /api/runs/${RUN}`]:[planned({tasks}),json(200,{run_id:RUN,state:'finished',tasks:tasks.map(x=>({...x,outcome:'passed'}))})]})});
  assert.equal(r.code,EXIT.pass,r.out);
});

test('run: without a terminal it needs --yes, and starts nothing without it',async()=>{
  const r=await harness('run',runArgs,{routes:happyRoutes()});
  assert.equal(r.code,EXIT.config);assert.match(r.out,/Pass --yes/);assert.ok(!r.requests.some(q=>q.path.endsWith('/start')));
});

test('run: Ctrl-C stops following and never cancels',async()=>{
  const r=await harness('run',[...runArgs,'--yes'],{routes:happyRoutes({[`GET /api/runs/${RUN}/events`]:[json(200,{run_id:RUN,state:'running',events:[],next_after:0})]}),interruptOn:req=>req.url.includes('/events')});
  assert.equal(r.code,EXIT.blocked);assert.match(r.out,/Stopped following\. The run keeps going/);assert.match(r.out,new RegExp(`zof runs cancel ${RUN}`));
  assert.ok(!r.requests.some(q=>q.path.endsWith('/cancel')));
});

test('run: found issues or an unchecked test exit 1',async()=>{
  const r=await harness('run',[...runArgs,'--yes'],{routes:happyRoutes({[`GET /api/runs/${RUN}`]:[planned(),json(200,{run_id:RUN,state:'finished',tasks:[task(T1,{outcome:'found_issues'})]})]})});
  assert.equal(r.code,EXIT.blocked);assert.match(r.out,/1 found issues/);
});

test('run: final results account for every approved task exactly once',async t=>{
  const passed=id=>task(id,{state:'finished',outcome:'passed'});
  for(const [name,returned,expected] of [
    ['missing approved task',[passed(T1)],{passed:1,couldnt_check:1}],
    ['duplicate substitutes for missing task',[passed(T1),passed(T1)],{passed:0,couldnt_check:2}],
    ['duplicate with all approved tasks',[passed(T1),passed(T2),passed(T1)],{passed:1,couldnt_check:1}],
    ['malformed approved task',[passed(T1),{task_id:12,outcome:'passed'}],{passed:1,couldnt_check:1}],
    ['only an unapproved task',[passed(T3)],{passed:0,couldnt_check:2}],
    ['missing task collection',undefined,{passed:0,couldnt_check:2}],
  ]) await t.test(name,async()=>{
    const r=await harness('run',[...runArgs,'--yes','--json'],{routes:happyRoutes({
      [`GET /api/runs/${RUN}`]:[planned({tasks:[task(T1),task(T2)]}),json(200,{run_id:RUN,state:'finished',tasks:returned})],
    })});
    assert.equal(r.code,EXIT.blocked,r.out);
    assert.deepEqual(r.requests.find(q=>q.path.endsWith('/start')).json.approved_task_ids,[T1,T2]);
    const summary=JSON.parse(r.lines.find(l=>l.stream==='out').line);
    assert.equal(summary.passed,expected.passed);
    assert.equal(summary.found_issues,0);
    assert.equal(summary.couldnt_check,expected.couldnt_check);
    assert.match(r.out,new RegExp(`${expected.passed} passed, 0 found issues, ${expected.couldnt_check} couldn't be checked`));
    noToken(r);
  });
});

test('run: complete approved results pass in any order and ignore unapproved tasks',async()=>{
  const r=await harness('run',[...runArgs,'--yes','--json'],{routes:happyRoutes({
    [`GET /api/runs/${RUN}`]:[planned({tasks:[task(T1),task(T2)]}),json(200,{run_id:RUN,state:'finished',tasks:[
      task(T2,{state:'finished',outcome:'passed'}),task(T3,{outcome:'found_issues'}),task(T1,{state:'finished',outcome:'passed'}),
    ]})],
  })});
  assert.equal(r.code,EXIT.pass,r.out);
  const summary=JSON.parse(r.lines.find(l=>l.stream==='out').line);
  assert.equal(summary.passed,2);assert.equal(summary.found_issues,0);assert.equal(summary.couldnt_check,0);noToken(r);
});

test('run: not signed in or expired is exit 4 with nothing sent',async()=>{
  for(const store of [memoryStore(),memoryStore(signedIn({expires_at:NOW-1})),memoryStore('not json'),null]){
    const r=await harness('run',[...runArgs,'--yes'],{store,routes:happyRoutes()});
    assert.equal(r.code,EXIT.token,r.out);assert.equal(r.requests.length,0);assert.match(r.out,/zof auth login/);
  }
});

test('run: refusals print the console code; 401 is the sign-in; outages honour Retry-After',async()=>{
  const forbidden=await harness('run',[...runArgs,'--yes'],{routes:{'POST /api/runs/plan':[json(403,{code:'forbidden_permission'})]}});
  assert.equal(forbidden.code,EXIT.config);assert.match(forbidden.out,/code: forbidden_permission/);
  const gone=await harness('run',[...runArgs,'--yes'],{routes:{'POST /api/runs/plan':[json(401,{error:'unauthorized'})]}});
  assert.equal(gone.code,EXIT.token);assert.match(gone.out,/zof auth login/);
  const busy=await harness('run',[...runArgs,'--yes'],{routes:{'POST /api/runs/plan':[json(503,{code:'unavailable'},{'retry-after':'7'})]}});
  assert.equal(busy.code,EXIT.unavailable);assert.deepEqual(busy.sleeps,[7000,7000,7000]);
  const changed=await harness('run',[...runArgs,'--yes'],{routes:happyRoutes({[`POST /api/runs/${RUN}/start`]:[json(409,{code:'plan_changed'})]})});
  assert.equal(changed.code,EXIT.config);assert.match(changed.out,/code: plan_changed/);
});

test('run: never a stack trace, never a terminal escape from the server',async()=>{
  const weird=await harness('run',[...runArgs,'--yes'],{routes:{'POST /api/runs/plan':[()=>{throw new TypeError('boom '+TOKEN);}]}});
  assert.equal(weird.code,EXIT.unavailable);assert.ok(!/\n\s+at /.test(weird.out));noToken(weird);
  const escape=await harness('run',[...runArgs,'--yes'],{routes:happyRoutes({[`GET /api/runs/${RUN}`]:[planned({tasks:[task(T1,{title:'Head\u001b[31mers\u0007'})]}),json(200,{run_id:RUN,state:'finished',tasks:[task(T1,{outcome:'passed'})]})]})});
  assert.ok(!/[\u0000-\u001f]/.test(escape.lines.map(l=>l.line).join('')),'no control characters reach the terminal');
});

test('run: an unreadable price is never free; nothing startable starts nothing',async()=>{
  const r=await harness('run',[...runArgs,'--yes'],{routes:happyRoutes({[`GET /api/runs/${RUN}`]:[planned({billing:{mode:'credits',estimate_credits:null},tasks:[task(T2,{default_ticked:false,gate:{ok:false,message:'Tick it in Zof.'}})]})]})});
  assert.equal(r.code,EXIT.config);assert.match(r.out,/a price Zof will show you/);assert.match(r.out,/None of these tests can start from here/);assert.match(r.out,/^Not run: Headers \(security\): Tick it in Zof\.$/m);
  assert.ok(!r.requests.some(q=>q.path.endsWith('/start')));
});

test('run: an outage once the start was sent never invites a retry that bills a second run',async t=>{
  const down=json(503,{code:'unavailable'});
  for(const [name,over,code] of [
    ['the start itself',{[`POST /api/runs/${RUN}/start`]:[down]},EXIT.unavailable],
    ['a lost start answer, then not_planned',{[`POST /api/runs/${RUN}/start`]:[down,json(409,{code:'not_planned',state:'running'})]},EXIT.config],
    ['a lost start answer, then any refusal',{[`POST /api/runs/${RUN}/start`]:[down,json(401,{error:'unauthorized'})]},EXIT.token],
    ['following it',{[`GET /api/runs/${RUN}/events`]:[new TypeError('socket hang up')]},EXIT.unavailable],
    ['the final read',{[`GET /api/runs/${RUN}`]:[planned(),down]},EXIT.unavailable],
    ['a sign-in that expired while following',{[`GET /api/runs/${RUN}/events`]:[json(401,{error:'unauthorized'})]},EXIT.token],
  ]) await t.test(name,async()=>{
    const r=await harness('run',[...runArgs,'--yes'],{routes:happyRoutes(over)});
    assert.equal(r.code,code,r.out);assert.doesNotMatch(r.out,/Nothing more was done|try again in/);
    assert.match(r.out,/The run may still be going/);assert.ok(r.out.includes(`${CONSOLE}/runs/${RUN} before you run this again`),r.out);
    assert.ok(r.out.includes(`zof runs cancel ${RUN}`));noToken(r);
  });
  const early=await harness('run',[...runArgs,'--yes'],{routes:{'POST /api/runs/plan':[down]}});
  assert.match(early.out,/Nothing more was done; try again/);assert.doesNotMatch(early.out,/may still be going/);
  const refused=await harness('run',[...runArgs,'--yes'],{routes:happyRoutes({[`POST /api/runs/${RUN}/start`]:[json(409,{code:'plan_changed'})]})});
  assert.doesNotMatch(refused.out,/may still be going/);
});

test('run: what will not run is named before the question',async()=>{
  const r=await harness('run',[...runArgs,'--category','privacy'],{interactive:true,answers:['n'],routes:happyRoutes({[`GET /api/runs/${RUN}`]:[planned({tasks:[task(T1)]})]})});
  assert.equal(r.code,EXIT.blocked);assert.match(r.out,/^Not run: privacy: Zof planned no test for it\.$/m);
});

test('run: a state this version does not know is not followed for ever',async()=>{
  for(const state of ['paused_by_moon',undefined]){
    const r=await harness('run',[...runArgs,'--yes'],{routes:happyRoutes({[`GET /api/runs/${RUN}/events`]:[json(200,{run_id:RUN,state,events:[]})]})});
    assert.equal(r.code,EXIT.unavailable,r.out);assert.match(r.out,/does not know/);assert.match(r.out,/The run may still be going/);
  }
  const events=[...Array(3).fill(json(200,{state:'new_step',events:[]})),json(200,{state:'finished',events:[]})];
  const back=await harness('run',[...runArgs,'--yes'],{routes:happyRoutes({[`GET /api/runs/${RUN}/events`]:events})});
  assert.equal(back.code,EXIT.pass,back.out);
});

test('run: with --json, errors before the sign-in go to stderr',async()=>{
  for(const [argv,options] of [[['--json','--wat'],{}],[['--json'],{}],[[...runArgs,'--json'],{store:null}]]){
    const r=await harness('run',argv,options);
    assert.notEqual(r.code,EXIT.pass);assert.ok(r.lines.length);assert.ok(r.lines.every(l=>l.stream==='err'),r.out);
  }
});

test('run: invalid input is exit 2 before any keychain or network use',async()=>{
  for(const argv of [['--commit',SHA,'--site','https://a.test','--category','security'],['--repo','acme/app','--site','https://a.test','--category','security'],['--repo','acme/app','--commit','abc','--site','https://a.test','--category','security'],
    ['--repo','acme/app','--commit',SHA,'--category','security'],['--repo','acme/app','--commit',SHA,'--site','https://a.test/path','--category','security'],['--repo','acme/app','--commit',SHA,'--site','https://a.test'],
    [...runArgs,'--authorize','ftp://x'],[...runArgs,'--wat']]){
    const r=await harness('run',argv,{routes:happyRoutes()});assert.equal(r.code,EXIT.config,argv.join(' '));assert.equal(r.requests.length,0);
  }
});

test('run --pr reads the head from this checkout, only when origin is that repository',async()=>{
  const git=(command,args)=>args[0]==='remote'?{code:0,stdout:'git@github.com:acme/app.git\n'}:{code:0,stdout:`${SHA}\trefs/pull/12/head\n`};
  const argv=['--repo','acme/app','--pr','12','--site','https://staging.example.test','--category','security','--yes'];
  const r=await harness('run',argv,{routes:happyRoutes(),spawnScript:git});
  assert.equal(r.code,EXIT.pass,r.out);
  assert.deepEqual(r.spawns.map(s=>[s.command,...s.args]),[['git','remote','get-url','origin'],['git','ls-remote','--','origin','refs/pull/12/head']]);
  const plan=r.requests.find(q=>q.path==='/api/runs/plan');assert.equal(plan.json.sha,SHA);assert.deepEqual(plan.json.ref,{kind:'pr',label:'#12'});
  const other=await harness('run',argv,{routes:happyRoutes(),spawnScript:(c,a)=>a[0]==='remote'?{code:0,stdout:'https://github.com/acme/other.git\n'}:git(c,a)});
  assert.equal(other.code,EXIT.config);assert.match(other.out,/--commit/);assert.ok(!other.requests.some(q=>q.path==='/api/runs/plan'));
});

test('run --pr trusts only a github.com origin, parsed exactly',async()=>{
  const argv=['--repo','acme/app','--pr','12','--site','https://staging.example.test','--category','security','--yes'];
  const remote=url=>(c,a)=>a[0]==='remote'?{code:0,stdout:url+'\n'}:{code:0,stdout:`${SHA}\trefs/pull/12/head\n`};
  for(const url of ['https://github.com/acme/app','https://github.com/acme/app.git','git@github.com:acme/app.git','ssh://git@github.com/acme/app.git','https://github.com/ACME/App']){
    const r=await harness('run',argv,{routes:happyRoutes(),spawnScript:remote(url)});assert.equal(r.code,EXIT.pass,url+' '+r.out);
  }
  for(const url of ['https://evil.example/github.com/acme/app','git@evil.example:github.com/acme/app.git','https://evil.example/github.com:acme/app','https://github.com.evil.example/acme/app','https://user@github.com/acme/app','http://github.com/acme/app',
    'https://github.com/acme/app/extra','ssh://git@evil.example/github.com/acme/app','https://github.com/acme/app.git.evil','git@github.com:acme/app.git x']){
    const r=await harness('run',argv,{routes:happyRoutes(),spawnScript:remote(url)});
    assert.equal(r.code,EXIT.config,url);assert.ok(!r.requests.some(q=>q.path==='/api/runs/plan'),url);assert.ok(!r.spawns.some(s=>s.args[0]==='ls-remote'),url);
  }
});

test('server text loses bidi and zero-width characters',async()=>{
  const sneaky='Head\u200Bers\u202Etxt.exe\u2066x\u2069\u200F\u202A\u2068';
  const r=await harness('run',[...runArgs,'--yes'],{routes:happyRoutes({[`GET /api/runs/${RUN}`]:[planned({tasks:[task(T1,{title:sneaky})]}),json(200,{run_id:RUN,state:'finished',tasks:[task(T1,{outcome:'passed'})]})]})});
  const text=r.lines.map(l=>l.line).join('');
  assert.ok(!/[\u200B-\u200F\u202A-\u202E\u2066-\u2069]/.test(text),'no bidi or zero-width character reaches the terminal');
  assert.match(r.out,/\[x\] Headerstxt\.exex/);
});

test('run cancel cancels the named run',async()=>{
  const r=await harness('run',['cancel',RUN],{routes:{[`POST /api/runs/${RUN}/cancel`]:[json(202,{run_id:RUN})]}});
  assert.equal(r.code,EXIT.pass);assert.deepEqual(r.requests[0].json,{});assert.match(r.out,/Cancelling/);
  const bad=await harness('run',['cancel','nope']);assert.equal(bad.code,EXIT.config);
});

// ── the keychain ─────────────────────────────────────────────────────────────

test('spawn spy: no process argv ever carries the token across the saved sign-in, a run and logout',async()=>{
  // The secret-tool fallback is the only path that starts a process with the secret, and it goes through stdin.
  const seen=[];let kept=null;
  const tool=async(command,args,options={})=>{seen.push({command,args:[...args],stdin:options.stdin});
    if(command==='secret-tool'&&args[0]==='store'){kept=options.stdin;return {code:0,stdout:''};}
    if(command==='secret-tool'&&args[0]==='lookup')return kept?{code:0,stdout:kept+'\n'}:{code:1,stdout:''};
    if(command==='secret-tool'&&args[0]==='clear'){kept=null;return {code:0,stdout:''};}
    if(args[0]==='remote')return {code:0,stdout:'https://github.com/acme/app.git\n'};
    return {code:0,stdout:`${SHA}\trefs/pull/12/head\n`};};
  const store=secretToolStore(tool);
  const home=mkdtempSync(join(tmpdir(),'zof-run-home-'));
  try{
    const deps={env:{ZOF_CONSOLE_URL:CONSOLE},home,store:async()=>store};
    assert.deepEqual(await saveSignIn(deps,JSON.parse(signedIn())),{where:'keychain',name:'the Secret Service keyring (secret-tool)'});
    const run=await harness('run',['--repo','acme/app','--pr','12','--site','https://staging.example.test','--category','security','--yes'],{signIn:()=>findSignIn(deps),routes:happyRoutes(),spawnScript:tool});
    assert.equal(run.code,EXIT.pass,run.out);
    await clearSignIn(deps);
    const all=[...seen,...run.spawns];
    assert.ok(all.length>=5);
    for(const s of all)assert.ok(!s.args.some(a=>a.includes(TOKEN)),`argv of ${s.command} carries the token`);
    const stored=seen.find(s=>s.args[0]==='store');assert.ok(stored.stdin.includes(TOKEN),'the token reached the keyring through stdin');
    assert.equal(kept,null,'logout cleared the keyring');
  }finally{rmSync(home,{recursive:true,force:true});}
});

test('the keychain: the native binding first, secret-tool only on Linux, otherwise none',async()=>{
  const calls=[];const spy=async(c,a)=>{calls.push([c,...a]);return {code:1,stdout:''};};
  class Entry{constructor(s,a){this.key=s+'/'+a;}getPassword(){return Entry.v??null;}setPassword(p){Entry.v=p;}deletePassword(){const had=Entry.v!=null;Entry.v=null;return had;}}
  const native=await loadStore({platform:'darwin',spawn:spy,native:async()=>({Entry})});
  await native.set('secret-value-123');assert.equal(await native.get(),'secret-value-123');assert.equal(await native.delete(),true);
  assert.equal(native.name,'the macOS Keychain');assert.equal(calls.length,0,'the native binding starts no process');
  const missing=async()=>{throw new Error('no prebuilt binding');};
  assert.equal(await loadStore({platform:'darwin',spawn:spy,native:missing}),null);
  assert.equal(await loadStore({platform:'win32',spawn:spy,native:missing}),null);
  const linux=await loadStore({platform:'linux',spawn:spy,native:missing});assert.equal(linux.name,'the Secret Service keyring (secret-tool)');
  assert.equal(await loadStore({platform:'linux',spawn:async()=>{throw new Error('ENOENT');},native:missing}),null);
});

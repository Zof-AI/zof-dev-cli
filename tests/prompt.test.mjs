import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createServer} from 'node:http';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';

const cli=resolve('dist/cli.js');
const RUN='mrun_01JD0000000000000000000000';
const SHA='a'.repeat(40);
// A real terminal: readline closes differently on a pipe. It types the keys at the question, then prints the exit code.
const PTY=`
import os,pty,select,sys,time
keys=bytes.fromhex(sys.argv[1])
pid,fd=pty.fork()
if pid==0: os.execv(sys.argv[2],sys.argv[2:])
out=b'';sent=False;end=time.time()+20
while time.time()<end:
    if select.select([fd],[],[],0.2)[0]:
        try: chunk=os.read(fd,4096)
        except OSError: break
        if not chunk: break
        out+=chunk
    if not sent and b'[y/N] ' in out: os.write(fd,keys);sent=True
else: os.kill(pid,9)
code=os.waitstatus_to_exitcode(os.waitpid(pid,0)[1])
sys.stdout.buffer.write(out+b'\\nEXIT %d'%code)
`;

async function atPrompt(argv,keys){
  const posts=[];
  const server=createServer((req,res)=>{
    if(req.method==='POST')posts.push(req.url);
    const body=req.url==='/api/runs/plan'?[202,{run_id:RUN}]:req.url===`/api/runs/${RUN}`?[200,{run_id:RUN,state:'planned',plan_sha256:'9'.repeat(64),billing:{mode:'free_for_now'},
      tasks:[{task_id:'mtsk_01JD0000000000000000000000',category:'security',title:'Headers',default_ticked:true,gate:{ok:true}}]}]:[400,{code:'test_stop'}];
    res.writeHead(body[0],{'content-type':'application/json'}).end(JSON.stringify(body[1]));
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const home=mkdtempSync(join(tmpdir(),'zof-prompt-'));
  try{
    const out=await new Promise((done,fail)=>{
      const child=spawn('python3',['-I','-c',PTY,Buffer.from(keys).toString('hex'),process.execPath,cli,...argv],
        {env:{PATH:process.env.PATH,HOME:home,TERM:'xterm',ZOF_TOKEN:'zofcli_'+'t'.repeat(32),ZOF_CONSOLE_URL:`http://127.0.0.1:${server.address().port}`}});
      let text='';child.stdout.on('data',c=>{text+=c;});child.stderr.on('data',c=>{text+=c;});child.on('error',fail);child.on('close',()=>done(text));
    });
    return {out,code:Number(/EXIT (-?\d+)$/.exec(out)?.[1]),posts};
  }finally{server.closeAllConnections();server.close();rmSync(home,{recursive:true,force:true});}
}

const COMMANDS=[
  ['zof runs create',['runs','create','--repo','acme/app','--commit',SHA,'--site','https://staging.example.test','--category','security'],`/api/runs/${RUN}/start`],
  ['zof agents run',['agents','run','load-testing-agent','--repo','acme/app','--commit',SHA,'--capability','performance'],'/api/ai-agents/load-testing-agent/runs'],
];
for(const [name,argv,start] of COMMANDS){
  for(const [key,keys] of [['Ctrl-C','\x03'],['Ctrl-D','\x04'],['n','n\r']]) test(`${name}: ${key} at the question starts nothing, says so and exits 1`,async()=>{
    const r=await atPrompt(argv,keys);
    assert.equal(r.code,1,r.out);assert.match(r.out,/Not started/);assert.ok(!r.posts.includes(start));
  });
  test(`${name}: y at the question still starts it`,async()=>{
    const r=await atPrompt(argv,'y\r');
    assert.ok(r.posts.includes(start),r.out);assert.doesNotMatch(r.out,/Not started/);
  });
}

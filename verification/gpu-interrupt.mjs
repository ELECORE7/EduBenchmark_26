// Interrupt only this process's launcher after a complete question and real streamed work on the next one.
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { readFileSync, existsSync, appendFileSync, writeFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
const root=fileURLToPath(new URL(".", import.meta.url));
const kit=join(root,"edubench-qwen35-eval-kit-aba797b7b6c1");
const assets=resolve(process.argv[2]),out=join(root,"result"),runId="interruption-off";
const runs=join(out,"synthetic"), dir=join(runs,runId,"client","run-"+runId), events=join(dir,"events.jsonl");
const sha=buf=>createHash("sha256").update(buf).digest("hex");
const args=["--blind",join(root,"inputs/interrupt.json"),"--runs-dir",runs,"--run-id",runId,"--split","dev","--thinking","off",
"--llama-server",join(assets,"llama_bin/llama-server"),"--model-file",join(assets,"Qwen3.5-2B-Q4_K_M.gguf"),
"--port","19993","--parallel","1","--concurrency","1","--gpu","24","--threads","16","--ctx-per-slot","16384",
"--batch-size","512","--ubatch-size","128","--max-tokens","12288","--phase-b-mode","active","--sampling","frozen-b","--timeout-ms","900000"];
function start(command) {
  const env={...process.env,LD_LIBRARY_PATH:join(assets,"llama_bin")+":"+(process.env.LD_LIBRARY_PATH??"")};
  delete env.LLAMA_API_KEY;
  const child=spawn(process.execPath,["qwen35-eval-kit/scripts/run-qwen35-eval.mjs",command,...args],{cwd:kit,env});
  let text="";
  for(const stream of [child.stdout,child.stderr])stream.on("data",chunk=>{
    text+=chunk.toString();appendFileSync(join(out,"interruption.log"),chunk,{mode:0o600});
  });
  const exit=new Promise((ok,reject)=>{child.once("close",(code,signal)=>ok({code,signal,text}));child.once("error",reject)});
  return {child,exit};
}
const parse=buf=>buf.toString("utf8").split("\n").slice(0,-1).filter(Boolean).map(l=>JSON.parse(l));
assert(!existsSync(dir),"do not overwrite a previous test");
const startUtc=new Date().toISOString(),first=start("run");
let stopped=false,cutAttempt=null;
while(first.child.exitCode===null && !first.child.signalCode){
 await delay(35);
 if(!existsSync(events))continue;
 const rows=parse(readFileSync(events)),last=rows.at(-1);
 const prior=rows.filter(e=>e.type==="terminal");
 if(!prior.length||!prior.some(e=>e.terminal.outcome==="valid")||last?.type!=="request_intent"||last.base_phase!=="a_solve")continue;
 const path=join(dir,"streams",last.attempt_id+".jsonl");
 if(!existsSync(path))continue;
 const tokens=parse(readFileSync(path)).filter(r=>r.record.kind==="token");
 if(tokens.length<12)continue;
 cutAttempt=last.attempt_id;
 stopped=first.child.kill("SIGINT");break;
}
const cut=await first.exit;
assert(stopped);assert.equal(cut.code,130,cut.text.slice(-320));
const prefix=readFileSync(events),before=parse(prefix);
const completed=before.filter(e=>e.type==="terminal").map(e=>e.question_id);
assert(completed.length&&completed.length<5);
const interruptedId=before.find(e=>e.type==="request_intent"&&e.attempt_id===cutAttempt).question_id;
const beforeCount=before.filter(e=>e.type==="request_intent").length;
console.log("Interrupted",completed.length,beforeCount);
await delay(11000);
const resumed=await start("resume").exit;
assert.equal(resumed.code,0,resumed.text.slice(-320));
const wire=readFileSync(events),rows=parse(wire);
assert(wire.subarray(0,prefix.length).equals(prefix));
const terminals=rows.filter(e=>e.type==="terminal");
const repeated=rows.slice(before.length).filter(e=>e.type==="request_intent" && completed.includes(e.question_id));
assert.equal(repeated.length,0);assert.equal(terminals.length,5);
const replay=rows.find(e=>e.type==="recovery_decision" && e.attempt_id===cutAttempt && e.action==="recover_unresolved_intent");
assert(replay&&replay.outcome==="recovered_partial");
assert.equal(rows.filter(e=>e.type==="request_intent"&&e.question_id===interruptedId&&e.base_phase==="a_solve").length,1);
const seal=readFileSync(join(dir,"seal.json"));
const again=await start("run").exit;
assert.equal(again.code,0);assert(JSON.parse(again.text).already_sealed);
assert(readFileSync(events).equals(wire));assert(readFileSync(join(dir,"seal.json")).equals(seal));
const summary={run_id:runId,startUtc,endUtc:new Date().toISOString(),interrupt_signal:"SIGINT",exit_code:cut.code,
  requests_before:beforeCount,completed_before:completed.length,recovered:replay.outcome,completed_after:terminals.length,
  repeated_completed:repeated.length,partial_resent:false,already_sealed:true,unchanged_prefix:true,
  before_sha256:sha(prefix),after_sha256:sha(wire),seal_sha256:sha(seal),
  partial_terminal:terminals.find(e=>e.question_id===interruptedId).terminal.source};
writeFileSync(join(out,"interruption-result.json"),JSON.stringify(summary,null,2)+"\n",{flag:"wx",mode:0o600});
console.log(JSON.stringify(summary));

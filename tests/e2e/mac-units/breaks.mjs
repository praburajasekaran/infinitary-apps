// breaks.mjs <copy> <pre|vitest> [name...]: each deliberate break, the test that must refuse it, and what it said.
import { readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, dirname } from "node:path";
const [copy, ...only] = process.argv.slice(2);
const how = "vitest";
let wrong = 0;
const W="src/core/folderWatch.ts", R="src/core/helper/runForce.ts", V="scripts/verify-app.sh";
const U="src/core/folderWatch.test.ts", I="src/core/folderWatch.integration.test.ts", C="tests/release-contract.test.ts";
const breaks=[
 ["none (unit)",W,"","",U,""],["none (Mac)",W,"","",I,""],["none (release)",V,"","",C,"single-arch allowance"],
 ["each piece decoded alone",W,'Buffer.concat([...open, last]).toString("utf8")','[...open, last].map((part) => part.toString("utf8")).join("")',U,"every way to cut"],
 ["given up, watched by nobody",W,"for (const watcher of left) watcher.watchHere();","void left;",U,"goes on hearing"],
 ["ignored names told",W,"if (!watcher.options.ignore?.(name)) watcher.changed","watcher.changed",I,"name what changed"],
 ["every watch recursive",W,'watcher.options.recursive ? "r" : "f"','"r"',I,"name what changed"],
 ["never started again",W,"else this.startAgain();","",I,"go on after"],
 ["not told of the gap",W,"watcher.missed = true;","watcher.missed = false;",I,"go on after"],
 ["input left open",W,"child?.stdin?.end();","",I,"leave no program"],
 ["request without its end",R,'"w1 f " + dir + "\\\\0"','"w1 f " + dir',I,"hears its stop"],
 ["the thread watches itself",R,"if (!program || ended > 3)","if (true)",I,"hears its stop"],
 ["release check names another program",V,'load-bin/infinitary-folder-watch"','load-bin/infinitary-folder-watcher"',C,"single-arch allowance"],
 ["release check left out",V,/\[\[ -x "\$FOLDER_WATCH" \]\] \\\n.*\n/,"",C,"without the folder watch"],
];
for(const [name,file,from,to,test,filter] of breaks){
  if(only.length&&!only.some((o)=>name.includes(o)))continue;
  if(how==="pre"&&test===C)continue;
  const path=join(copy,file),was=readFileSync(path,"utf8");
  const now=from===""?was:was.replace(from,()=>to);
  if(from!==""&&now===was){wrong++;console.log(`${name}: NOT APPLIED`);continue}
  writeFileSync(path,now);
  const r=how==="pre"
    ?spawnSync("bash",[join(dirname(process.argv[1]),"pre/run.sh"),copy,test],{encoding:"utf8"})
    :spawnSync(process.execPath,["node_modules/vitest/vitest.mjs","run",test,"--maxWorkers","1",...(filter?["-t",filter]:[])],{cwd:copy,encoding:"utf8"});
  writeFileSync(path,was);
  const out=(r.stdout+r.stderr).replace(/\x1b\[[0-9;]*m/g,"");
  const lines=out.split("\n").filter((l)=>how==="pre"?/^(FAIL|pass)|rror/.test(l):/✗|×|FAIL|AssertionError|Error:|Tests |timed out|Expected|Received|^\s+[+-] /.test(l)).slice(0,14);
  if((from==="")!==(r.status===0)||(from!==""&&!/AssertionError|timed out/.test(out)))wrong++;
  console.log(`== ${name}: exit ${r.status}\n   ${lines.map((l)=>l.slice(0,230)).join("\n   ")}`);
}
console.log(`${wrong} not as expected`);process.exit(wrong?1:0);

import test from "node:test";
import assert from "node:assert/strict";
import { createOpenCutMcpServer } from "../server.mjs";
import { productTools } from "../footage-tools.mjs";
import { productionGuide } from "../engine-library.mjs";
import { verifyRuntime, jobView, recipes, recipeKey, release, userError } from "../production-contract.mjs";
import { receiptWords } from "../sound-actions.mjs";

test("the Work guide covers every registered production action and only local product routes", async () => {
 const server = createOpenCutMcpServer({production:true});
 try {
  const tools = productTools(server);
  const {resources} = productionGuide(tools);
  const guides = resources.filter(r=>r.kind==="guide");
  assert.equal(guides.length, 8);
  assert.deepEqual(new Set(guides.flatMap(r=>r.actions)),new Set(tools.keys()));
  assert.ok(guides.every(g=>/^\/(footage\?|projects$)/.test(g.route)));
  assert.doesNotMatch(JSON.stringify(resources),/hypit|opencut|studio|\.svs\b/i);
  assert.equal(resources.filter(r=>r.kind==="kit").length,Object.keys(recipes).length);
  for (const [name,[id]] of Object.entries(recipes)) assert.equal(recipeKey(id),name);
  assert.throws(()=>recipeKey("../unexpected"));
 } finally { await server.close() }
});
test("runtime handshakes reject a stale process or another project clock",()=>{
 const good = {product:"Moirai",version:release,protocol:"moirai.production@1",project:"moirai",ticksPerSecond:120000};
 assert.equal(verifyRuntime(good),good);
 for(const mismatch of [{version:"0.8.0"},{project:"legacy"},{ticksPerSecond:1000},{protocol:"old"}])
  assert.throws(()=>verifyRuntime({...good,...mismatch}),/不一致/);
});
test("job view preserves the user's text while keeping provider payloads private",()=>{
 const text = "Hypit Studio 项目";
 const job={name:text,plan:{nodes:[{text,components:[{name:"@hypit/text",manifest:"123"}],generator:{module:"@hypit/seedance",kit:recipes["detail-cut"][0],request:{ports:["prompt"],private:"hidden"}}}]},last:{steps:[{remote:{handle:"hidden",checkpoint:"hidden",status:"pending"}}]}};
 const result = jobView(job);
 assert.equal(result.plan.nodes[0].text,text);
 assert.equal(result.name,text);
 assert.equal(result.plan.nodes[0].components[0].id,"text");
 assert.equal(result.plan.nodes[0].generator.kit,"detail-cut");
 assert.deepEqual(result.last.steps[0].remote,{status:"pending"});
 assert.doesNotMatch(JSON.stringify(result),/hidden|@hypit|\.svs/);
 assert.equal(job.plan.nodes[0].generator.request.private,"hidden");
 assert.doesNotMatch(userError(new Error("@hypit/audio failed")),/hypit/i);
});
test("word timing keeps native and legacy receipts equivalent and bound to their actual source",()=>{
 const source="a".repeat(64);
 const doc={format:"moirai.transcript@1",source,passages:[{words:[{text:"好茶",start_seconds:0.1,end_seconds:0.75}]}]};
 const words=receiptWords(doc,source,120000);
 assert.equal(words[0].startTicks,12000);
 assert.equal(words[0].endTicks,90000);
 assert.deepEqual(receiptWords({...doc,format:"hypit.transcript@1"},source,120000),words);
 assert.throws(()=>receiptWords(doc,"b".repeat(64),120000),/摘要/);
 assert.throws(()=>receiptWords(doc,source,45000),/越过/);
});

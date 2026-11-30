import test from "node:test";
import assert from "node:assert/strict";
import { logEvidence, prepareParameters, changesSinceSuccess } from "../src/evidence.js";
import { sendPrompt, promptTarget } from "../ui/src/host.js";
import { App } from "@modelcontextprotocol/ext-apps";
import { AppBridge } from "@modelcontextprotocol/ext-apps/app-bridge";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

test("log snippets preserve original line numbers and blank lines", () => {
  assert.deepEqual(logEvidence("ok\n\nERROR broken\nend\n", 3).lines.map(({number, text}) => [number, text]), [[2, ""], [3, "ERROR broken"], [4, "end"]]);
  assert.equal(logEvidence("a\nb\nc", 1).lines[0].number, 3);
  assert.equal(logEvidence("", 3).lines.length, 0);
});
test("real failures survive Jenkins cleanup and generic exit-code summaries", () => {
  const lines = Array.from({ length: 322 }, (_, i) => `output ${i + 1}`);
  lines[5] = " > git rev-parse --is-inside-work-tree # timeout=10";
  lines[7] = "Timeout set to expire in 5 min";
  lines[9] = "+ echo ERROR_LABEL=example";
  lines[57] = "Error response from daemon: login failed with status: 503 Service Unavailable";
  lines[269] = "unauthorized: unauthorized to access repository, action: push";
  lines[307] = 'level=fatal msg="Bad response statusCode [503]. Status [503 Service Unavailable]"';
  lines[308] = lines[307];
  lines[319] = "[Pipeline] End of Pipeline";
  lines[320] = "ERROR: script returned exit code 1";
  lines[321] = "Finished: FAILURE";
  const evidence = logEvidence(lines.join("\r\n") + "\r\n", 3);
  assert.deepEqual(evidence.lines.map(line => line.number), [58, 270, 308]);
  assert.equal(evidence.groups.length, 3);
  const expanded = evidence.groups.flatMap(group => group.lines);
  for (const number of [56, 58, 60, 268, 270, 272, 306, 308, 309, 311]) assert.ok(expanded.some(line => line.number === number));
  assert.equal(new Set(expanded.map(line => line.number)).size, expanded.length);
  assert.equal(evidence.readLines, 322);
  assert.equal(evidence.matchedErrors, 4);
  assert.equal(evidence.omittedGroups, 0);
  assert.equal(logEvidence(lines.join("\n"), 1).lines[0].number, 308);
});
test("HTTP errors and timeouts match without an ERROR prefix, including ANSI color", () => {
  const evidence = logEvidence("intro\n\u001b[31mreceived unexpected HTTP status: 503 Service Temporarily Unavailable\u001b[0m\nnext\nnext\nnext\nTLS handshake timeout\n[Pipeline] End of Pipeline\nERROR: script returned exit code 1\nFinished: FAILURE\n");
  assert.equal(evidence.matchedErrors, 2);
  assert.ok(evidence.groups.flatMap(group => group.lines).some(line => line.number === 2));
  assert.ok(evidence.groups.flatMap(group => group.lines).some(line => line.number === 6));
  assert.ok(!evidence.lines.some(line => /script returned/.test(line.text)));
});
test("expanded evidence bounds noisy groups and reports omissions while keeping first and final errors", () => {
  const log = Array.from({length: 15}, (_, i) => `ERROR failure ${i}\na\nb\nc\nd\ne\nf`).join("\n");
  const evidence = logEvidence(log, 3);
  assert.equal(evidence.groups.length, 10);
  assert.equal(evidence.omittedGroups, 5);
  assert.equal(evidence.groups[0].lines[0].number, 1);
  assert.ok(evidence.groups.at(-1).lines.some(line => line.text === "ERROR failure 14"));
  assert.equal(evidence.lines.length, 3);
  const wider = logEvidence(log, 10);
  const expandedNumbers = new Set(wider.groups.flatMap(group => group.lines.map(line => line.number)));
  assert.ok(wider.lines.every(line => expandedNumbers.has(line.number)), "every summary line must also have expanded context");
});
test("logs without specific errors retain a useful tail and disclose fallback", () => {
  const evidence = logEvidence("ok\n[Pipeline] End of Pipeline\nERROR: script returned exit code 1\nFinished: FAILURE\n");
  assert.equal(evidence.matchedErrors, 0);
  assert.equal(evidence.groups.length, 1);
  assert.equal(evidence.lines.at(-1).text, "Finished: FAILURE");
  assert.equal(logEvidence("", 3).groups.length, 0);
  const long = logEvidence(`ERROR ${"x".repeat(1200)}`, 3).groups[0].lines[0];
  assert.equal(long.text.length, 1000);
  assert.equal(long.shortened, true);
});
test("confirmation merges defaults and refuses secrets, unknown names and invalid choices", () => {
  const defs = [{name:"FLAG",type:"boolean",defaultValue:false}, {name:"ENV",type:"choice",choices:["dev","prod"],defaultValue:"dev"}, {name:"TOKEN",type:"password",sensitive:true,defaultValue:null}];
  const result = prepareParameters(defs, { ENV: "prod" });
  assert.equal(result[0].value, false); assert.equal(result[1].changed, true); assert.equal(result[2].blocked, true);
  for (const values of [{ ENV: "bad" }, { FLAG: "false" }, { TOKEN: "private" }, { bad: "x" }]) assert.throws(() => prepareParameters(defs, values));
});
test("changes include intervening failures, deduplicate commits, and never use a later success", () => {
  const item = {commitId:"abc",msg:"fix",author:{fullName:"Ada"}};
  const rows = [{number:9,result:"SUCCESS"},{number:8,result:"FAILURE",changeSets:[{items:[item]}]},{number:7,result:"FAILURE",changeSet:{items:[item]}},{number:6,result:"SUCCESS"}];
  const result = changesSinceSuccess(rows, 8);
  assert.equal(result.baselineBuildNumber,6); assert.equal(result.commits.length,1);
  assert.equal(changesSinceSuccess(rows.slice(0,3),8).available,false);
  assert.equal(changesSinceSuccess(rows,10).available,false);
});
test("messages feature-detect new conversations and never retry an ambiguous send", async () => {
  let calls = 0;
  const bridge = { getHostCapabilities:()=>({experimental:{"openai/message":{}},message:{text:{}}}),getHostContext:()=>({platform:"desktop"}),sendMessage:async (params)=>{calls++;assert.equal(params._meta["openai/message"].target,"new");return {};} };
  assert.equal(await sendPrompt(bridge,"test",true),"new"); assert.equal(calls,1);
  bridge.getHostContext=()=>({platform:"mobile"}); assert.equal(promptTarget(bridge,true),"active");
  bridge.getHostCapabilities=()=>({}); await assert.rejects(sendPrompt(bridge,"test"),/不支持/);assert.equal(calls,1);
});

test("new-conversation metadata reaches the SDK host handler", async () => {
  const host = new AppBridge(null, {name:"test-host",version:"1"}, {message:{text:{}},experimental:{"openai/message":{}}}, {hostContext:{platform:"desktop"}});
  const app = new App({name:"test-app",version:"1"}, {}, {autoResize:false});
  const [hostTransport, appTransport] = InMemoryTransport.createLinkedPair();
  let target;
  host.onmessage = async (_, extra) => { target = extra._meta?.["openai/message"]?.target; return {}; };
  try {
    await host.connect(hostTransport);
    await app.connect(appTransport);
    assert.equal(await sendPrompt(app,"preview only",true),"new");
    assert.equal(target,"new");
  } finally { await app.close(); await host.close(); }
});

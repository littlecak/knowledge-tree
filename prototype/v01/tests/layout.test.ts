import test from "node:test";
import assert from "node:assert/strict";
import type { NodeDto } from "../src/types.ts";
import { compareNodes, estimateSizes, overlaps, resolveStyles } from "../src/tree/layoutModel.ts";
import { treeLayout } from "../src/tree/treeLayout.ts";
import { mindMapLayout } from "../src/tree/mindMapLayout.ts";
import { mapNodes, mapEdges } from "../src/tree/nodeMapper.ts";
const dto = (id:string,parentId:string|null=null,extra:Partial<NodeDto>={}):NodeDto => ({
  nodeId:id,parentId,title:id,nodeKind:"topic",schemaVersion:1,createdAt:"2026-11-18T00:00:00Z",updatedAt:"2026-11-18T00:00:00Z",
  sortOrder:100,tags:[],style:{},viewState:{},relativePath:id,availability:"available",...extra,
});
const scenarios:NodeDto[][]=[
  [],[dto("single")],
  [dto("r1"),dto("r2"),dto("r3")],
  [dto("r",null,{nodeKind:"category"}),dto("c","r",{nodeKind:"category"}),dto("t","c"),dto("leaf","t")],
  [dto("r",null,{nodeKind:"category"}),...Array.from({length:18},(_,i)=>dto("child-"+i,"r",{sortOrder:18-i,title:"较长的中文知识节点名称用于检验换行显示"+i,style:{width:150+(i%4)*40,height:i%3===0?160:"auto"}}))],
  Array.from({length:30},(_,i)=>dto("n"+i,i<4?null:"n"+Math.floor((i-4)/3),{nodeKind:i<12?"category":"topic",style:{width:150+(i%4)*55,height:i%5===0?210:"auto"}})),
];
test("NodeId mapping and edges are one-to-one, preserve DTOs and sorting",()=>{
 const input=[dto("p",null,{nodeKind:"category"}),dto("a","p",{title:"z",sortOrder:1}),dto("b","p",{title:"A",sortOrder:1}),dto("c","p",{sortOrder:0})];
 const before=JSON.stringify(input),mapped=mapNodes(input),layout=treeLayout(input,estimateSizes(input));
 assert.deepEqual(mapped.map(n=>n.id),["p","c","b","a"]);
 assert.deepEqual(mapEdges(input,layout,"tree","TB").map(e=>[e.source,e.target]),[["p","c"],["p","b"],["p","a"]]);
 assert.equal(JSON.stringify(input),before);assert.equal(new Set(mapped.map(n=>n.id)).size,input.length);
 assert.throws(()=>mapNodes([dto("same"),dto("same")]),/重复/);
 assert.throws(()=>mapNodes([dto("a","b"),dto("b","a")]),/循环/);
});
for(const [index,input] of scenarios.entries()) {
 test("Both actual layout libraries preserve identity and avoid overlap, scenario "+index,()=>{
  const before=JSON.stringify(input),sizes=estimateSizes(input);
  for(const result of [treeLayout(input,sizes,"TB"),treeLayout(input,sizes,"LR"),mindMapLayout(input,sizes)]){
   assert.equal(result.boxes.length,input.length);
   assert.deepEqual(result.boxes.map(n=>n.id).sort(),input.map(n=>n.nodeId).sort());
   assert.deepEqual(overlaps(result.boxes),[]);
   assert.ok(result.boxes.every(b=>Number.isFinite(b.x)&&Number.isFinite(b.y)));
  }
  assert.equal(JSON.stringify(input),before);
 });
}
test("Dagre sibling order follows sortOrder, case-insensitive title and ID",()=>{
 const children=[dto("z","root",{sortOrder:2}),dto("a","root",{sortOrder:1}),dto("b","root",{sortOrder:1,title:"A"})];
 const input=[dto("root"),...children],result=treeLayout(input,estimateSizes(input));
 const byPosition=result.boxes.filter(n=>n.id!=="root").sort((a,b)=>a.x-b.x).map(n=>n.id);
 assert.deepEqual(byPosition,[...children].sort(compareNodes).map(n=>n.nodeId));
});
test("Mind map uses both hemispheres and per-layer widths for mixed sizes",()=>{
 const input=[dto("a"),dto("b"),dto("a1","a",{style:{width:440,height:160}}),dto("b1","b",{style:{width:180,height:90}})];
 const result=mindMapLayout(input,estimateSizes(input));
 assert.equal(result.algorithm,"d3-hierarchy");
 assert.ok(result.boxes.some(b=>b.side==="left"&&b.x<0));
 assert.ok(result.boxes.some(b=>b.side==="right"&&b.x>0));
 assert.deepEqual(overlaps(result.boxes),[]);
 assert.notDeepEqual(result.boxes,treeLayout(input,estimateSizes(input)).boxes);
});
test("Styles map Schema fields and inherited defaults without modifying input",()=>{
 const input=[{...dto("p"),childStyleDefaults:{backgroundColor:"#112233"}},dto("c","p",{style:{width:280,height:110,borderColor:"#FF0000",fontSize:18,shape:"rounded"}})];
 const before=JSON.stringify(input),resolved=resolveStyles(input);
 assert.equal(resolved.get("c")!.backgroundColor,"#112233");assert.equal(resolved.get("c")!.width,280);
 assert.equal(resolved.get("c")!.height,110);assert.equal(resolved.get("c")!.borderColor,"#FF0000");
 assert.equal(JSON.stringify(input),before);
});
test("Twenty alternations keep every DTO field and parent relation intact",()=>{
 const input=scenarios[5],before=JSON.stringify(input),sizes=estimateSizes(input);
 for(let i=0;i<20;i++){
  const result=i%2?mindMapLayout(input,sizes):treeLayout(input,sizes);
  assert.equal(result.boxes.length,input.length);assert.equal(JSON.stringify(input),before);
 }
});

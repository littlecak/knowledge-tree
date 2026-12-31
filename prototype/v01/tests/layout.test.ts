import test from "node:test";
import assert from "node:assert/strict";
import type { NodeDto } from "../src/types.ts";
import {
  ancestorsOf,
  compareNodes,
  computeVisibleSubgraph,
  DEFAULT_VISUAL_STYLE,
  estimateSizes,
  evaluateTreeSiblingDrag,
  extractCollapsed,
  extractManualPositions,
  overlaps,
  resolveNodeStyleDetail,
  resolvePreorderStyles,
  resolveStyleDetails,
  resolveStyles,
  subtreeCollapsibleIds,
} from "../src/tree/layoutModel.ts";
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

test("Collapse/expand prunes hidden descendants from visible subgraph, React Flow nodes, and worker input",()=>{
 const input=[
  dto("root",null,{nodeKind:"category",viewState:{tree:{collapsed:false},mindmap:{collapsed:true}}}),
  dto("branchA","root",{nodeKind:"category",viewState:{tree:{collapsed:true},mindmap:{collapsed:false}}}),
  dto("leafA1","branchA"),
  dto("leafA2","branchA"),
  dto("deepA2","leafA2"),
  dto("branchB","root",{nodeKind:"topic"}),
 ];
 const treeCollapsed=extractCollapsed(input,"tree");
 assert.deepEqual(treeCollapsed,{branchA:true});
 const treeSubgraph=computeVisibleSubgraph(input,treeCollapsed);
 assert.deepEqual(treeSubgraph.visible.map(n=>n.nodeId),["root","branchA","branchB"]);
 assert.equal(treeSubgraph.hiddenDescendantCounts.get("branchA"),3);
 assert.equal(treeSubgraph.hiddenDescendantCounts.get("root"),0);
 assert.equal(treeSubgraph.descendantCounts.get("root"),5);

 const rfNodes=mapNodes(input,{collapsed:treeCollapsed,draggable:true,mode:"tree"});
 assert.deepEqual(rfNodes.map(n=>n.id),["root","branchA","branchB"]);
 assert.equal(rfNodes.find(n=>n.id==="branchA")!.data.hiddenDescendantCount,3);
 assert.equal(rfNodes.find(n=>n.id==="branchA")!.data.collapsed,true);

 const mmCollapsed=extractCollapsed(input,"mindmap");
 const mmSubgraph=computeVisibleSubgraph(input,mmCollapsed);
 assert.deepEqual(mmSubgraph.visible.map(n=>n.nodeId),["root"]);
 assert.equal(mmSubgraph.hiddenDescendantCounts.get("root"),5);

 assert.deepEqual(ancestorsOf(input,"deepA2"),["root","branchA","leafA2"]);
 assert.deepEqual(subtreeCollapsibleIds(input,"root"),["root","branchA","leafA2"]);
});

test("Tree sibling drag reorders same-parent siblings in TB/LR and rejects cross-parent drops",()=>{
 const input=[
  dto("catA",null,{nodeKind:"category",sortOrder:100}),
  dto("catB",null,{nodeKind:"category",sortOrder:200}),
  dto("a1","catA",{sortOrder:100}),
  dto("a2","catA",{sortOrder:200}),
  dto("a3","catA",{sortOrder:300}),
  dto("b1","catB",{sortOrder:100}),
 ];
 const sizes=estimateSizes(input);

 // TB: drag a3 left of a1 -> new sibling order [a3, a1, a2]
 const tb=treeLayout(input,sizes,"TB");
 const tbA1=tb.boxes.find(b=>b.id==="a1")!;
 const tbA3=tb.boxes.find(b=>b.id==="a3")!;
 const tbCatB=tb.boxes.find(b=>b.id==="catB")!;
 const tbReorder=evaluateTreeSiblingDrag(input,tb.boxes,"a3",{x:tbA1.x-100,y:tbA3.y},"TB");
 assert.equal(tbReorder.kind,"reorder");
 assert.equal(tbReorder.parentId,"catA");
 assert.deepEqual(tbReorder.orders,[
  {nodeId:"a3",sortOrder:100},
  {nodeId:"a1",sortOrder:200},
  {nodeId:"a2",sortOrder:300},
 ]);

 // TB: cross-parent drop onto catB is strictly rejected
 const crossParent=evaluateTreeSiblingDrag(input,tb.boxes,"a3",{x:tbCatB.x,y:tbCatB.y},"TB");
 assert.equal(crossParent.kind,"cross-parent");

 // TB: cross-parent drop onto cousin b1 is strictly rejected
 const tbB1=tb.boxes.find(b=>b.id==="b1")!;
 const crossCousin=evaluateTreeSiblingDrag(input,tb.boxes,"a3",{x:tbB1.x,y:tbB1.y},"TB");
 assert.equal(crossCousin.kind,"cross-parent");

 // LR: drag a3 above a1 -> new sibling order [a3, a1, a2]
 const lr=treeLayout(input,sizes,"LR");
 const lrA1=lr.boxes.find(b=>b.id==="a1")!;
 const lrA3=lr.boxes.find(b=>b.id==="a3")!;
 const lrReorder=evaluateTreeSiblingDrag(input,lr.boxes,"a3",{x:lrA3.x,y:lrA1.y-120},"LR");
 assert.equal(lrReorder.kind,"reorder");
 assert.deepEqual(lrReorder.orders,[
  {nodeId:"a3",sortOrder:100},
  {nodeId:"a1",sortOrder:200},
  {nodeId:"a2",sortOrder:300},
 ]);

 // Verify Dagre respects the updated sortOrder in both TB and LR
 const reorderedInput=input.map(n=>{
  const updated=tbReorder.orders.find(o=>o.nodeId===n.nodeId);
  return updated?{...n,sortOrder:updated.sortOrder}:n;
 });
 const afterTb=treeLayout(reorderedInput,estimateSizes(reorderedInput),"TB");
 const tbOrder=afterTb.boxes.filter(b=>["a1","a2","a3"].includes(b.id)).sort((a,b)=>a.x-b.x).map(b=>b.id);
 assert.deepEqual(tbOrder,["a3","a1","a2"]);
 const afterLr=treeLayout(reorderedInput,estimateSizes(reorderedInput),"LR");
 const lrOrder=afterLr.boxes.filter(b=>["a1","a2","a3"].includes(b.id)).sort((a,b)=>a.y-b.y).map(b=>b.id);
 assert.deepEqual(lrOrder,["a3","a1","a2"]);
});

test("Mindmap preserves manual coordinates while placing auto nodes without overlap",()=>{
 const input=[
  dto("r1",null,{nodeKind:"category",viewState:{mindmap:{x:520,y:-180,positionMode:"manual"}}}),
  dto("r2",null,{nodeKind:"category",viewState:{mindmap:{positionMode:"auto"}}}),
  dto("c1","r1",{viewState:{mindmap:{x:210,y:0,positionMode:"manual"}}}),
  dto("c2","r1"),
  dto("c3","r2"),
  dto("c4","r1"),
 ];
 const manual=extractManualPositions(input);
 assert.deepEqual(manual,{r1:{x:520,y:-180},c1:{x:210,y:0}});
 const sizes=estimateSizes(input);
 const before=JSON.stringify(input);
 const result=mindMapLayout(input,sizes,manual);
 assert.equal(result.algorithm,"d3-hierarchy");
 assert.equal(JSON.stringify(input),before);
 const r1Box=result.boxes.find(b=>b.id==="r1")!;
 const c1Box=result.boxes.find(b=>b.id==="c1")!;
 assert.equal(r1Box.x,520);assert.equal(r1Box.y,-180);
 assert.equal(c1Box.x,210);assert.equal(c1Box.y,0);
 assert.deepEqual(overlaps(result.boxes),[]);

 // Resetting manual positions (auto relayout) moves r1 back to d3-hierarchy coordinates with zero overlap
 const resetResult=mindMapLayout(input,sizes,{});
 assert.deepEqual(overlaps(resetResult.boxes),[]);
 assert.notDeepEqual({x:resetResult.boxes.find(b=>b.id==="r1")!.x,y:resetResult.boxes.find(b=>b.id==="r1")!.y},{x:520,y:-180});
});

test("Style inheritance chain, none-isolation, self-override, and default fallback",()=>{
 const input=[
  dto("gp",null,{
   nodeKind:"category",
   childStyleDefaults:{backgroundColor:"#E8F4FD",textColor:"#123456",fontSize:16,edgeStyle:"curve"},
  }),
  dto("p","gp",{
   nodeKind:"category",
   childStyleDefaults:{backgroundColor:"#FFF4DC",borderColor:"#B06C11"},
  }),
  dto("cInherit","p",{style:{fontWeight:"bold"}}),
  dto("cIndependent","p",{styleInheritance:"none",style:{borderWidth:4}}),
  dto("cReset","p",{style:{}}),
 ];
 const details=resolveStyleDetails(input);

 // cInherit merges gp -> p -> self
 const ci=details.get("cInherit")!;
 assert.equal(ci.visual.backgroundColor,"#FFF4DC");
 assert.equal(ci.sources.backgroundColor,"parent");
 assert.equal(ci.visual.textColor,"#123456");
 assert.equal(ci.sources.textColor,"parent");
 assert.equal(ci.visual.fontSize,16);
 assert.equal(ci.visual.edgeStyle,"curve");
 assert.equal(ci.visual.fontWeight,"bold");
 assert.equal(ci.sources.fontWeight,"self");

 // cIndependent with styleInheritance="none" skips ancestor defaults completely
 const cind=details.get("cIndependent")!;
 assert.equal(cind.visual.backgroundColor,DEFAULT_VISUAL_STYLE.backgroundColor);
 assert.equal(cind.sources.backgroundColor,"default");
 assert.equal(cind.visual.fontSize,DEFAULT_VISUAL_STYLE.fontSize);
 assert.equal(cind.visual.borderWidth,4);
 assert.equal(cind.sources.borderWidth,"self");

 // cReset with empty style falls back to inherited parent defaults, and default for unset fields
 const cr=details.get("cReset")!;
 assert.equal(cr.visual.backgroundColor,"#FFF4DC");
 assert.equal(cr.sources.backgroundColor,"parent");
 assert.equal(cr.visual.shape,DEFAULT_VISUAL_STYLE.shape);
 assert.equal(cr.sources.shape,"default");
});

test("Circle diameter and extreme heterogeneous node sizes avoid overlap in TB, LR, and Mindmap (auto & manual)",()=>{
 const input=[
  dto("root1",null,{nodeKind:"category",style:{width:360,height:140,shape:"circle",fontSize:22,borderWidth:6}}),
  dto("root2",null,{nodeKind:"category",style:{width:520,height:210,shape:"rectangle",fontSize:28,borderWidth:8}}),
  dto("tiny","root1",{style:{width:130,height:64,fontSize:12,borderWidth:1}}),
  dto("giant","root1",{style:{width:460,height:240,shape:"rounded",fontSize:30,fontWeight:"bold",borderWidth:5},title:"超大异尺寸中文知识节点用于验证布局零重叠"}),
  dto("circleSmall","root1",{style:{width:180,height:260,shape:"circle"}}),
  dto("autoTall","root2",{style:{width:150,height:"auto",fontSize:24,borderWidth:4},title:"多行自动增高的大字号主题节点名称验证"}),
  dto("leaf","root2",{style:{width:280,height:120,edgeStyle:"straight",edgeColor:"#D32F2F"}}),
 ];
 const styles=resolveStyles(input);
 // Circle takes max(width, height) as diameter
 assert.equal(styles.get("root1")!.width,360);
 assert.equal(styles.get("root1")!.height,360);
 assert.equal(styles.get("circleSmall")!.width,260);
 assert.equal(styles.get("circleSmall")!.height,260);

 const sizes=estimateSizes(input);
 assert.equal(sizes.root1.width,360);
 assert.equal(sizes.root1.height,360);
 assert.ok(sizes.autoTall.height>120);

 for(const result of [
  treeLayout(input,sizes,"TB"),
  treeLayout(input,sizes,"LR"),
  mindMapLayout(input,sizes),
  mindMapLayout(input,sizes,{giant:{x:160,y:-120},root2:{x:-620,y:-40}}),
 ]){
  assert.equal(result.boxes.length,input.length);
  assert.deepEqual(overlaps(result.boxes),[],`overlap in ${result.algorithm}`);
 }
});

function buildScaleTree(count:number):NodeDto[]{
 const nodes:NodeDto[]=[];
 const roots=Math.min(10,Math.max(2,Math.floor(Math.sqrt(count))));
 for(let i=0;i<count;i++){
  const parentId=i<roots?null:"n"+Math.floor((i-roots)/4);
  const nodeKind=i<Math.ceil(count/4)?"category":"topic";
  const style=i%17===0
   ? {width:340,height:150,shape:"rectangle" as const,fontSize:18,borderWidth:3,backgroundColor:"#EDF4FB"}
   : i%29===0
    ? {width:170,height:170,shape:"circle" as const,fontSize:15,borderWidth:2}
    : i%11===0
     ? {width:260,height:"auto" as const,fontSize:16,fontWeight:"bold" as const}
     : {};
  const childStyleDefaults=i<roots&&i%2===0
   ? {backgroundColor:"#F7FAFD",borderColor:"#2B5F8F",edgeStyle:"curve" as const}
   : undefined;
  nodes.push(dto("n"+i,parentId,{
   nodeKind,
   title:i%11===0?`较长的异尺寸知识节点标题用于自动换行验证_${i}`:`知识节点_${i}`,
   sortOrder:(i+1)*10,
   style,
   ...(childStyleDefaults?{childStyleDefaults}:{}),
   styleInheritance:i%19===0?"none":undefined,
   relativePath:"n"+i,
  }));
 }
 return nodes;
}

for(const scale of [100,300,500]){
 test(`Target scale ${scale} visible heterogeneous nodes: TB/LR/Mindmap & manual+auto mixed zero-overlap within budget`,()=>{
  const input=buildScaleTree(scale);
  const sizes=estimateSizes(input);
  const tb=treeLayout(input,sizes,"TB");
  const lr=treeLayout(input,sizes,"LR");
  const mm=mindMapLayout(input,sizes);
  // Place 12 manual nodes directly near auto positions (including intentional collisions) to stress spatial placement
  const manual:Record<string,{x:number;y:number}>={};
  const step=Math.max(1,Math.floor(scale/12));
  for(let k=0;k<12;k++){
   const b=mm.boxes[k*step];
   manual[b.id]={x:b.x+18,y:b.y+14};
  }
  const mmMixed=mindMapLayout(input,sizes,manual);

  for(const [label,res] of [["TB",tb],["LR",lr],["Mindmap",mm],["Mindmap+Manual",mmMixed]] as const){
   assert.equal(res.boxes.length,scale,`${scale} ${label} count`);
   assert.deepEqual(overlaps(res.boxes),[],`${scale} ${label} overlaps`);
   assert.ok(res.boxes.every(b=>Number.isFinite(b.x)&&Number.isFinite(b.y)),`${scale} ${label} finite`);
   assert.ok(res.durationMs<2000,`${scale} ${label} duration ${res.durationMs.toFixed(1)}ms exceeded 2000ms`);
  }
  for(const [id,pos] of Object.entries(manual)){
   const box=mmMixed.boxes.find(b=>b.id===id)!;
   assert.equal(box.x,pos.x,`manual x preserved for ${id}`);
   assert.equal(box.y,pos.y,`manual y preserved for ${id}`);
  }
 });
}

test("O(depth) resolveNodeStyleDetail and O(visible) resolvePreorderStyles match full resolveStyleDetails on 10,000 folded nodes",()=>{
 const tenK:NodeDto[]=[];
 const collapsed:Record<string,boolean>={};
 for(let r=0;r<100;r++){
  const rootId=`r${r}`;
  collapsed[rootId]=true;
  tenK.push(dto(rootId,null,{
   nodeKind:"category",
   sortOrder:r*10,
   childStyleDefaults:{backgroundColor:"#E6F2FA",borderColor:"#1D5D89",fontWeight:"bold",edgeColor:"#336699"},
   viewState:{tree:{collapsed:true},mindmap:{collapsed:true}},
  }));
  for(let c=0;c<99;c++){
   const childId=`r${r}_c${c}`;
   tenK.push(dto(childId,rootId,{
    nodeKind:"topic",
    sortOrder:c*10,
    styleInheritance:c%5===0?"none":"parent",
    style:c%7===0?{width:280,height:110,borderWidth:3}:{},
    relativePath:`${rootId}/${childId}`,
   }));
  }
 }
 assert.equal(tenK.length,10000);
 const sub=computeVisibleSubgraph(tenK,collapsed);
 assert.equal(sub.visible.length,100);
 const visibleStyles=resolvePreorderStyles(sub.visible);
 assert.equal(visibleStyles.size,100);

 const full=resolveStyleDetails(tenK);
 const byId=sub.forest.byId;
 for(const sampleId of ["r0","r0_c0","r0_c7","r50_c35","r99_c98"]){
  assert.deepEqual(resolveNodeStyleDetail(tenK,sampleId,byId),full.get(sampleId),`single-node detail mismatch for ${sampleId}`);
 }
 for(const v of sub.visible){
  assert.deepEqual(visibleStyles.get(v.nodeId),full.get(v.nodeId)!.visual,`visible style mismatch for ${v.nodeId}`);
 }
});

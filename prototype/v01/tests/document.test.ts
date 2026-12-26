import test from "node:test";
import assert from "node:assert/strict";
import {toMarkdown,fromMarkdown} from "../src/editor/markdownAdapter.ts";
import {canonical,equivalent,ConversionError,fromEditor} from "../src/editor/documentModel.ts";
import {basic,complex,styled,resourceId} from "./fixtures/documentCases.ts";
test("finite Markdown preserves representative AST through ten round trips",()=>{
 const original=structuredClone(basic);let current=basic;
 for(let i=0;i<10;i++){const projection=toMarkdown(current);current=fromMarkdown(projection.source);assert.ok(equivalent(current,original),"iteration "+i);}
 assert.deepEqual(basic,original);
});
test("formulas, code delimiters and image properties retain exact values",()=>{
 const result=fromMarkdown(toMarkdown(basic).source);
 const types=["inlineMath","blockMath","resourceImage","codeBlock"];
 const collect=(node:any):any[]=>[...(types.includes(node.type)?[node]:[]),...(node.content??[]).flatMap(collect)];
 assert.deepEqual(collect(result),collect(canonical(basic)));
 assert.ok(toMarkdown(basic).source.includes('resource-id="'+resourceId+'"'));
});
test("Markdown edit changes title and retains all remaining blocks",()=>{
 const source=toMarkdown(basic).source.replace("V03 技术验证","V03 源码修改");
 const next=fromMarkdown(source);assert.equal(next.content![0].content![0].text,"V03 源码修改");
 assert.deepEqual(next.content!.slice(1),canonical(basic).content!.slice(1));
});
test("complex tables and underline are blocked without changing originals",()=>{
 for(const input of [complex,styled]){const before=JSON.stringify(input);assert.throws(()=>toMarkdown(input),ConversionError);assert.equal(JSON.stringify(input),before);}
});
test("unknown HTML, images, code marks and unknown nodes cannot be submitted",()=>{
 for(const input of ["<div>不支持</div>","![外部图](../../other.png)","<kg-image resource-id=\""+resourceId+"\" onclick=\"bad\" />",String.fromCharCode(96)+"code"+String.fromCharCode(96)]){
  assert.throws(()=>fromMarkdown(input),ConversionError);
 }
 assert.throws(()=>toMarkdown({type:"doc",content:[{type:"customNode"}]}),ConversionError);
});
test("text escaping, nested formatting and empty document normalization",()=>{
 for(const text of ["字面 &amp; <tag> $5 * a | b","括号 [x] 和反斜线 \\ ","普通文本"]){
  const input={type:"doc",content:[{type:"paragraph",content:[{type:"text",text}]}]};
  assert.ok(equivalent(input,fromMarkdown(toMarkdown(input).source)));
 }
 assert.ok(equivalent({type:"doc",content:[]},fromEditor({type:"doc",content:[{type:"paragraph",attrs:{align:null}}]})));
});

test("editor-only default attrs are adapted, non-default unknown attrs are blocked",()=>{
 const input={type:"doc",content:[{type:"orderedList",attrs:{start:3,type:null},content:[{type:"listItem",content:[{type:"paragraph",attrs:{align:null},content:[{type:"text",text:"项"}]}]}]}]};
 assert.equal(fromEditor(input).content![0].attrs!.start,3);
 assert.ok(!("type" in fromEditor(input).content![0].attrs!));
 const invalid=structuredClone(input);invalid.content[0].attrs.type="I" as any;assert.throws(()=>fromEditor(invalid),ConversionError);
 assert.equal(toMarkdown({type:"doc",content:[{type:"paragraph",content:[{type:"text",text:"普通内容"}]}]}).status,"safe");
 const defaults={type:"doc",content:[{type:"paragraph",attrs:{align:"left"},content:[{type:"text",text:"普通内容"}]}]};
 assert.equal(toMarkdown(defaults).status,"representation-difference");
});

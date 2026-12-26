import {Marked,type Token,type Tokens} from "marked";
import {canonical,equivalent,assertKnown,ConversionError,safeHref,stable,type PMNode} from "./documentModel.ts";
type Special=Token&{latex?:string;attributes?:Record<string,unknown>};
const text=(value:string):PMNode=>({type:"text",text:value});
const p=(content:PMNode[]=[]):PMNode=>({type:"paragraph",...(content.length?{content}:{})});
const fail=(where:string,why:string):never=>{throw new ConversionError(where,why);};
const decode=(s:string)=>s.replace(/&#(x[0-9a-f]+|\d+);|&(amp|quot|lt|gt|apos);/gi,(_,n,k)=>n?String.fromCodePoint(n[0].toLowerCase()==="x"?parseInt(n.slice(1),16):Number(n)):({amp:"&",quot:'"',lt:"<",gt:">",apos:"'"} as Record<string,string>)[k.toLowerCase()]);
const attrEscape=(s:unknown)=>String(s).replace(/&/g,"&amp;").replace(/"/g,"&quot;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/\n/g,"&#10;").replace(/\r/g,"&#13;");
function imageAttrs(raw:string){
 const attrs:Record<string,unknown>={};let rest=raw.replace(/^<kg-image\b/,"").replace(/\/>\s*$/,"");
 while(rest.trim()){
  const m=/^\s+([a-z-]+)="([^"]*)"/.exec(rest);if(!m)return fail("Markdown","kg-image 属性只接受已定义的双引号格式");
  if(!["resource-id","alt","title","caption","width","height"].includes(m[1])||m[1] in attrs)fail("Markdown","kg-image 未知或重复属性");
  attrs[m[1]]=decode(m[2]);rest=rest.slice(m[0].length);
 }
 if(typeof attrs["resource-id"]!=="string"||!/^[0-9a-f-]{36}$/i.test(attrs["resource-id"] as string))fail("Markdown","图片必须包含当前节点 ResourceId");
 for(const k of ["width","height"])if(attrs[k]!==undefined&&attrs[k]!=="auto"){const n=Number(attrs[k]);if(!Number.isFinite(n)||n<=0)fail("Markdown","图片尺寸无效");attrs[k]=n;}
 const result:Record<string,unknown>={...attrs,resourceId:attrs["resource-id"]};delete result["resource-id"];return result;
}
const md=new Marked({gfm:true,breaks:false,extensions:[
 {name:"blockMath",level:"block",start:s=>s.indexOf("$$"),tokenizer(src){const m=/^\$\$\n([\s\S]*?)\n\$\$(?:\n|$)/.exec(src);if(m)return {type:"blockMath",raw:m[0],latex:m[1]};}},
 {name:"inlineMath",level:"inline",start:s=>s.indexOf("$"),tokenizer(src){const m=/^\$((?:\\.|[^$\\\n])+)\$/.exec(src);if(m)return {type:"inlineMath",raw:m[0],latex:m[1]};}},
 {name:"kgImage",level:"block",start:s=>s.indexOf("<kg-image"),tokenizer(src){const m=/^<kg-image\b[^>]*\/>\s*(?:\n|$)/.exec(src);if(m)return {type:"kgImage",raw:m[0],attributes:imageAttrs(m[0])};}},
]});
function parseInline(tokens:Token[]):PMNode[]{
 return tokens.flatMap(token=>{
  const t=token as Special;
  switch(t.type){
   case "text":case "escape":return (t as Tokens.Text).text? [text(decode((t as Tokens.Text).text))]:[];
   case "strong":case "em":case "del":{
    const mark={type:t.type==="strong"?"bold":t.type==="em"?"italic":"strike"};
    return parseInline((t as Tokens.Strong).tokens).map(n=>({...n,marks:[...(n.marks??[]),mark]}));
   }
   case "link":{
    const link=t as Tokens.Link;if(!safeHref(link.href))return fail("Markdown","超链接只允许 http/https");
    return parseInline(link.tokens).map(n=>({...n,marks:[...(n.marks??[]),{type:"link",attrs:{href:link.href,...(link.title?{title:decode(link.title)}:{})}}]}));
   }
   case "checkbox":return []; // Task state is already stored on taskItem.checked.
   case "br":return [{type:"hardBreak"}];
   case "inlineMath":return [{type:"inlineMath",attrs:{latex:t.latex}}];
   case "codespan":return fail("Markdown","正式 Schema 未包含行内 code mark，请使用代码块");
   default:return fail("Markdown","不支持内联结构 "+t.type+"；原源码保留");
  }
 });
}
function parseBlocks(tokens:Token[]):PMNode[]{
 return tokens.flatMap(token=>{
  const t=token as Special;
  switch(t.type){
   case "space":case "def":return [];
   case "paragraph":case "text":return [p(parseInline((t as Tokens.Paragraph).tokens??[t]))];
   case "heading":return [{type:"heading",attrs:{level:(t as Tokens.Heading).depth},content:parseInline((t as Tokens.Heading).tokens)}];
   case "blockquote":return [{type:"blockquote",content:parseBlocks((t as Tokens.Blockquote).tokens)}];
   case "hr":return [{type:"horizontalRule"}];
   case "code":{
    const code=t as Tokens.Code;let value=code.text;
    const opening=/^ {0,3}(\x60{3,}|~{3,})[^\n]*\n/.exec(code.raw);
    if(opening){
     const body=code.raw.slice(opening[0].length),fence=opening[1];
     const closing=new RegExp("\\n[ \\t]*"+fence[0]+"{"+fence.length+",}[ \\t]*(?:\\n)?$").exec(body);
     value=closing?body.slice(0,closing.index):new RegExp("^"+fence[0]+"{"+fence.length+",}[ \\t]*(?:\\n)?$").test(body)?"":body;
    }
    return [{type:"codeBlock",...(code.lang?{attrs:{language:code.lang}}:{}),...(value?{content:[text(value)]}:{})}];
   }
   case "blockMath":return [{type:"blockMath",attrs:{latex:t.latex}}];
   case "kgImage":return [{type:"resourceImage",attrs:t.attributes}];
   case "list":{
    const list=t as Tokens.List;const task=list.items.some(item=>item.task);
    if(task&&list.items.some(item=>!item.task))return fail("Markdown","任务和普通列表项请分组");
    return [{type:task?"taskList":list.ordered?"orderedList":"bulletList",...(list.ordered?{attrs:{start:Number(list.start)}}:{}),
     content:list.items.map(item=>{
      let content=parseBlocks(item.tokens);if(!content.length||content[0].type!=="paragraph")content=[p(),...content];
      return {type:task?"taskItem":"listItem",...(task?{attrs:{checked:item.checked===true}}:{}),content};
     })}];
   }
   case "table":{
    const table=t as Tokens.Table;
    const row=(cells:Tokens.TableCell[],header:boolean):PMNode=>({type:"tableRow",content:cells.map((cell,i)=>({type:header?"tableHeader":"tableCell",content:[{...p(parseInline(cell.tokens)),...(table.align[i]?{attrs:{align:table.align[i]}}:{})}]}))});
    return [{type:"table",content:[row(table.header,true),...table.rows.map(c=>row(c,false))]}];
   }
   default:return fail("Markdown","不支持块结构 "+t.type+"（任意 HTML/未登记图片不可提交）");
  }
 });
}
export function fromMarkdown(source:string):PMNode{
 const result=canonical({type:"doc",content:parseBlocks(md.lexer(source))});assertKnown(result);return result;
}
function escapeText(s:string){return s.replace(/&/g,"&amp;").replace(/[\\\x60*_[\]<>#$!|~.+-]/g,"\\$&");}
function inline(nodes:PMNode[],where:string):string{
 return nodes.map((n,index)=>{
  const loc=where+"["+index+"]";let value="";
  if(n.type==="text")value=escapeText(n.text??"");
  else if(n.type==="hardBreak")value="  \n";
  else if(n.type==="inlineMath"){const latex=String(n.attrs?.latex??"");if(latex.includes("$")||latex.includes("\n"))fail(loc,"行内公式含歧义分隔符");value="$"+latex+"$";}
  else return fail(loc,"此内联节点无安全 Markdown 映射");
  for(const m of n.marks??[]){
   if(m.type==="bold")value="**"+value+"**";
   else if(m.type==="italic")value="*"+value+"*";
   else if(m.type==="strike")value="~~"+value+"~~";
   else if(m.type==="link"){const href=String(m.attrs?.href??"");if(!safeHref(href)||/[<>\n]/.test(href))fail(loc,"链接目标不安全");value="["+value+"](<"+href+">"+(m.attrs?.title?' "'+String(m.attrs.title).replace(/\\/g,"\\\\").replace(/"/g,'\\"')+'"':"")+")";}
   else fail(loc,"基础 Markdown 无法保留 "+m.type+" 样式，请返回富文本");
  }
  return value;
 }).join("");
}
function blocks(nodes:PMNode[],where:string):string{
 return nodes.map((n,i)=>{
  const loc=where+"["+i+"]",a=n.attrs??{},children=n.content??[];
  if(["paragraph","heading"].includes(n.type)&&Object.keys(a).some(k=>k!=="level"))return fail(loc,"段落排版属性不在基础 Markdown 范围内");
  switch(n.type){
   case "paragraph":return inline(children,loc);
   case "heading":return "#".repeat(Number(a.level))+" "+inline(children,loc);
   case "blockquote":return blocks(children,loc).split("\n").map(l=>"> "+l).join("\n");
   case "horizontalRule":return "---";
   case "codeBlock":{
    const code=children.map(c=>c.text??"").join("");if(children.some(c=>c.type!=="text"||(c.marks??[]).length))fail(loc,"代码内容不支持格式标记");
    const fence=String.fromCharCode(96).repeat(Math.max(3,...(code.match(/\x60+/g)??[]).map(s=>s.length+1)));
    if(/[\r\n\x60]/.test(String(a.language??"")))fail(loc,"代码语言字段包含分隔符");
    return fence+(a.language??"")+"\n"+code+"\n"+fence;
   }
   case "blockMath":{const latex=String(a.latex??"");if(latex.includes("$$"))fail(loc,"公式含歧义分隔符");return "$$\n"+latex+"\n$$";}
   case "resourceImage":{
    if(a.align&&a.align!=="left")fail(loc,"特殊图片对齐不在有限转换范围内");
    return '<kg-image '+Object.entries({"resource-id":a.resourceId,alt:a.alt??"",title:a.title??"",caption:a.caption??"",width:a.width??"auto",height:a.height??"auto"}).map(([k,v])=>k+'="'+attrEscape(v)+'"').join(" ")+" />";
   }
   case "bulletList":case "orderedList":case "taskList":
    return children.map((item,j)=>{
     const lead=n.type==="orderedList"?String(Number(a.start??1)+j)+". ":n.type==="taskList"?"- ["+(item.attrs?.checked?"x":" ")+"] ":"- ";
     const body=blocks(item.content??[],loc+"."+j).split("\n");return lead+body[0]+body.slice(1).map(line=>"\n"+" ".repeat(lead.length)+line).join("");
    }).join("\n\n");
   case "table":{
    if(!children.length)fail(loc,"空表格");
    const rows=children.map((row,r)=>(row.content??[]).map((cell,c)=>{
     if((cell.attrs?.colspan??1)!==1||(cell.attrs?.rowspan??1)!==1||cell.attrs?.colwidth!=null)fail(loc+"."+r+"."+c,"复杂表格合并/列宽不能安全转换");
     if(r===0&&cell.type!=="tableHeader"||r>0&&cell.type!=="tableCell")fail(loc,"GFM 表格只支持首行表头、后续普通单元格");
     if(cell.content?.length!==1||cell.content[0].type!=="paragraph")fail(loc,"单元格只允许一个普通段落");
     const paragraph=cell.content![0];if(Object.keys(paragraph.attrs??{}).some(k=>k!=="align"))fail(loc,"单元格排版不支持");
     const value=inline(paragraph.content??[],loc);if(value.includes("\n"))fail(loc,"单元格内换行不能安全转换");
     return value;
    }));
    if(rows.some(r=>r.length!==rows[0].length))fail(loc,"非矩形表格");
    const aligns=(children[0].content??[]).map(cell=>cell.content?.[0].attrs?.align??null);
    children.slice(1).forEach(row=>(row.content??[]).forEach((cell,c)=>{if((cell.content?.[0].attrs?.align??null)!==aligns[c])fail(loc,"每列的段落对齐不一致");}));
    const line=(cells:string[])=>"| "+cells.join(" | ")+" |";
    return [line(rows[0]),line(aligns.map(a=>a==="center"?":---:":a==="right"?"---:":a==="left"?":---":"---")),...rows.slice(1).map(line)].join("\n");
   }
   default:return fail(loc,"无法安全转换 "+n.type);
  }
 }).join("\n\n");
}
export type MarkdownProjection={source:string;status:"safe"|"representation-difference";notice:string};
export function toMarkdown(input:PMNode):MarkdownProjection{
 assertKnown(input);const normalized=canonical(input);const source=blocks(normalized.content??[],"document");
 const parsed=fromMarkdown(source);
 if(!equivalent(normalized,parsed))fail("document","往返校验发现结构、文字或属性差异，禁止有损提交");
 return {source,status:stable(input)===stable(normalized)?"safe":"representation-difference",notice:"语义往返校验通过；Markdown 空白、标记和格式书写不承诺逐字符一致。"};
}

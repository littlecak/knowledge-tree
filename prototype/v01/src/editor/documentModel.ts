export type PMNode={type:string;attrs?:Record<string,unknown>;text?:string;marks?:{type:string;attrs?:Record<string,unknown>}[];content?:PMNode[]};
export type DocumentContent={schemaVersion:1;document:PMNode;updatedAt:string};
export type Fingerprint={sha256:string;size:number;modifiedAtMs:string};
export type DocumentDto={nodeId:string;content:DocumentContent;fingerprint:Fingerprint;savedRevision:number|null};
export class ConversionError extends Error { readonly code="CONVERSION_UNSAFE"; location:string; constructor(location:string,message:string){super(location+"："+message);this.location=location;} }
const attributes:Record<string,string[]>={
 doc:[],paragraph:["align","indent","lineHeight","spacingBefore","spacingAfter"],heading:["level","align","indent","lineHeight","spacingBefore","spacingAfter"],
 text:[],hardBreak:[],bulletList:[],orderedList:["start"],listItem:[],taskList:[],taskItem:["checked"],blockquote:[],codeBlock:["language"],horizontalRule:[],
 table:[],tableRow:[],tableCell:["colspan","rowspan","colwidth"],tableHeader:["colspan","rowspan","colwidth"],
 resourceImage:["resourceId","alt","title","caption","width","height","align"],resourceLink:["resourceId"],inlineMath:["latex"],blockMath:["latex"],
};
export function assertKnown(node:PMNode,location="document"):void {
 if(!attributes[node.type])throw new ConversionError(location,"不支持节点 "+node.type+"，原内容保留");
 for(const k of Object.keys(node.attrs??{}))if(!attributes[node.type].includes(k))throw new ConversionError(location,"不支持属性 "+k);
 for(const mark of node.marks??[]){
  const allowed=mark.type==="link"?["href","title"]:mark.type==="textStyle"?["fontFamily","fontSize","color"]:["bold","italic","strike","underline"].includes(mark.type)?[]:null;
  if(!allowed)throw new ConversionError(location,"不支持 mark "+mark.type);
  for(const k of Object.keys(mark.attrs??{}))if(!allowed.includes(k))throw new ConversionError(location,"不支持 mark 属性 "+k);
 }
 for(const [i,child]of(node.content??[]).entries())assertKnown(child,location+".content["+i+"]");
}
export function canonical(node:PMNode):PMNode {
 const attrs:Record<string,unknown>={};
 for(const [k,v]of Object.entries(node.attrs??{})){
  if(v==null)continue;
  if(k==="align"&&v==="left"||k==="indent"&&v===0||k==="spacingBefore"&&v===0||k==="spacingAfter"&&v===0||
   k==="start"&&v===1||(k==="colspan"||k==="rowspan")&&v===1||["alt","title","caption"].includes(k)&&v===""||
   ["width","height"].includes(k)&&v==="auto")continue;
  attrs[k]=v;
 }
 const marks=(node.marks??[]).map(m=>({type:m.type,...(Object.keys(m.attrs??{}).some(k=>m.attrs![k]!=null)?{attrs:Object.fromEntries(Object.entries(m.attrs!).filter(([,v])=>v!=null))}:{})}))
  .filter(m=>m.type!=="textStyle"||Object.keys(m.attrs??{}).length>0).sort((a,b)=>a.type.localeCompare(b.type));
 const content:PMNode[]=[];
 for(const c of node.content??[]){
  const next=canonical(c),prior=content.at(-1);
  if(prior?.type==="text"&&next.type==="text"&&stable(prior.marks??[])===stable(next.marks??[]))prior.text=(prior.text??"")+(next.text??"");
  else content.push(next);
 }
 if(node.type==="doc"&&content.length===1&&content[0].type==="paragraph"&&!content[0].content&&!content[0].attrs)content.length=0;
 return {type:node.type,...(node.text!==undefined?{text:node.text}:{}),...(Object.keys(attrs).length?{attrs}:{}),...(marks.length?{marks}:{}),...(content.length||node.type==="doc"?{content}:{})};
}
export function stable(value:unknown):string {
 if(Array.isArray(value))return "["+value.map(stable).join(",")+"]";
 if(value&&typeof value==="object")return "{"+Object.entries(value).sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>JSON.stringify(k)+":"+stable(v)).join(",")+"}";
 return JSON.stringify(value);
}
export const equivalent=(a:PMNode,b:PMNode)=>stable(canonical(a))===stable(canonical(b));
export function fromEditor(node:PMNode):PMNode {
 const clean=structuredClone(node);
 function walk(n:PMNode){
  if(n.type==="orderedList"&&(n.attrs?.type==null||n.attrs.type==="1"))delete n.attrs?.type;
  if(n.type==="table"&&n.attrs?.style==null)delete n.attrs?.style;
  if(n.type==="tableCell"||n.type==="tableHeader"){if(n.attrs?.align==null)delete n.attrs?.align;}
  for(const c of n.content??[])walk(c);
 }
 walk(clean);assertKnown(clean);return canonical(clean);
}
export function safeHref(href:string){try{const u=new URL(href);return (u.protocol==="https:"||u.protocol==="http:")?href:null;}catch{return null;}}

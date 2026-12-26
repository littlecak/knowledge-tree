import {Extension,Mark,Node,mergeAttributes,type Extensions} from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import {TableKit} from "@tiptap/extension-table";
import {TaskList,TaskItem} from "@tiptap/extension-list";
import {invoke} from "@tauri-apps/api/core";
import katex from "katex";
import "katex/dist/katex.min.css";
import {safeHref} from "./documentModel.ts";

export function editorExtensions(sessionId:string,nodeId:string):Extensions {
 const Link=Mark.create({
  name:"link",inclusive:false,addAttributes(){return {href:{default:null},title:{default:null}};},
  parseHTML(){return [{tag:"a[href]",getAttrs:element=>safeHref((element as HTMLElement).getAttribute("href")??"")?null:false}];},
  renderHTML({HTMLAttributes}){return ["a",mergeAttributes(HTMLAttributes,{rel:"noopener noreferrer",target:"_blank"}),0];},
 });
 const TextStyle=Mark.create({
  name:"textStyle",addAttributes(){return {fontFamily:{default:null},fontSize:{default:null},color:{default:null}};},
  parseHTML(){return [{tag:"span[style]"}];},
  renderHTML({mark}){const a=mark.attrs;return ["span",{style:[a.fontFamily?"font-family:"+a.fontFamily:"",a.fontSize?"font-size:"+a.fontSize:"",a.color?"color:"+a.color:""].join(";")},0];},
 });
 const ParagraphAttrs=Extension.create({
  name:"documentParagraphAttributes",
  addGlobalAttributes(){return [{types:["paragraph","heading"],attributes:Object.fromEntries(["align","indent","lineHeight","spacingBefore","spacingAfter"].map(key=>[key,{default:null,rendered:false}]))}];},
 });
 const math=(name:"inlineMath"|"blockMath")=>Node.create({
  name,group:name==="inlineMath"?"inline":"block",inline:name==="inlineMath",atom:true,
  addAttributes(){return {latex:{default:""}};},
  parseHTML(){return [{tag:name==="inlineMath"?"span[data-inline-math]":"div[data-block-math]"}];},
  renderHTML({node}){return [name==="inlineMath"?"span":"div",{["data-"+(name==="inlineMath"?"inline":"block")+"-math"]:"", "data-latex":node.attrs.latex},node.attrs.latex];},
  addNodeView(){return ({node})=>{
   const dom=document.createElement(name==="inlineMath"?"span":"div");dom.className="math-node "+name;dom.dataset.latex=node.attrs.latex;dom.contentEditable="false";
   try{katex.render(node.attrs.latex,dom,{displayMode:name==="blockMath",throwOnError:true,trust:false,maxExpand:1000});}
   catch{dom.textContent=node.attrs.latex;dom.classList.add("math-error");dom.title="公式渲染失败，LaTeX 原文保留";}
   return {dom};
  };},
 });
 const ResourceImage=Node.create({
  name:"resourceImage",group:"block",atom:true,draggable:false,
  addAttributes(){return {resourceId:{default:null},alt:{default:""},title:{default:""},caption:{default:""},width:{default:"auto"},height:{default:"auto"},align:{default:"left"}};},
  parseHTML(){return [{tag:"figure[data-resource-id]"}];},
  renderHTML({node}){return ["figure",{"data-resource-id":node.attrs.resourceId},["figcaption",{},node.attrs.caption||node.attrs.alt||"图片"]];},
  addNodeView(){return ({node})=>{
   const dom=document.createElement("figure"),img=document.createElement("img"),caption=document.createElement("figcaption"),status=document.createElement("span");
   dom.className="resource-image";dom.dataset.resourceId=node.attrs.resourceId;dom.contentEditable="false";img.alt=node.attrs.alt;img.title=node.attrs.title;
   if(typeof node.attrs.width==="number")img.style.width=node.attrs.width+"px";if(typeof node.attrs.height==="number")img.style.height=node.attrs.height+"px";
   dom.style.textAlign=node.attrs.align;caption.textContent=node.attrs.caption;status.textContent="正在读取当前节点图片…";dom.append(img,caption,status);
   let active=true,request=0;const refresh=()=>{const ticket=++request;invoke<string>("resource_read_image",{sessionId,nodeId,resourceId:node.attrs.resourceId}).then(src=>{if(active&&ticket===request){img.src=src;status.remove();}}).catch(error=>{if(active&&ticket===request){if(!status.isConnected)dom.append(status);status.textContent="图片不可用，原引用保留："+(error?.message??String(error));status.className="resource-error";}});};const onRefresh=(event:Event)=>{const detail=(event as CustomEvent).detail;if(detail?.sessionId===sessionId&&detail?.nodeId===nodeId)refresh();};window.addEventListener("kg-resource-refresh",onRefresh);refresh();
   return {dom,destroy(){active=false;window.removeEventListener("kg-resource-refresh",onRefresh);}};
  };},
 });
 const ResourceLink=Node.create({
  name:"resourceLink",group:"inline",inline:true,content:"inline*",
  addAttributes(){return {resourceId:{default:null}};},
  parseHTML(){return [{tag:"span[data-resource-link]"}];},
  renderHTML({node}){return ["span",{"data-resource-link":node.attrs.resourceId,class:"resource-link"},0];},
 });
 return [StarterKit.configure({link:false,code:false,trailingNode:false}),Link,TextStyle,ParagraphAttrs,TableKit.configure({table:{resizable:false}}),TaskList,TaskItem.configure({nested:true}),math("inlineMath"),math("blockMath"),ResourceImage,ResourceLink];
}

import {useEffect,useRef} from "react";
import {EditorState} from "@codemirror/state";
import {EditorView,keymap,lineNumbers} from "@codemirror/view";
import {defaultKeymap,history,historyKeymap} from "@codemirror/commands";
import {markdown} from "@codemirror/lang-markdown";
export function MarkdownEditor({value,onChange}:{value:string;onChange:(value:string)=>void}){
 const host=useRef<HTMLDivElement>(null),change=useRef(onChange);change.current=onChange;
 useEffect(()=>{
  const view=new EditorView({parent:host.current!,state:EditorState.create({doc:value,extensions:[
   lineNumbers(),history(),keymap.of([...defaultKeymap,...historyKeymap]),markdown(),EditorView.lineWrapping,
   EditorView.contentAttributes.of({"aria-label":"Markdown 源码","data-testid":"markdown-content"}),
   EditorView.updateListener.of(update=>{if(update.docChanged)change.current(update.state.doc.toString());}),
   EditorView.theme({"&":{minHeight:"320px",border:"1px solid #ccd8e4"},".cm-content":{fontFamily:"Consolas, monospace",minHeight:"300px",padding:"16px"}}),
  ]})});
  return ()=>view.destroy();
 },[]);
 return <div data-testid="markdown-editor" ref={host}/>;
}

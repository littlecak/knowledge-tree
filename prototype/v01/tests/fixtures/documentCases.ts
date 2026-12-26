import type {PMNode} from "../../src/editor/documentModel.ts";
const t=(text:string,marks?:PMNode["marks"]):PMNode=>({type:"text",text,...marks?{marks}:{}});
const p=(...content:PMNode[]):PMNode=>({type:"paragraph",content});
const cell=(value:string,header=false):PMNode=>({type:header?"tableHeader":"tableCell",content:[p(t(value))]});
export const resourceId="33333333-3333-4333-8333-333333333333";
export const basic:PMNode={type:"doc",content:[
 {type:"heading",attrs:{level:1},content:[t("V03 技术验证")]},
 p(t("普通段落 & 中文，"),t("加粗",[{type:"bold"}]),t("，"),t("斜体",[{type:"italic"}]),t("，"),t("删除线",[{type:"strike"}]),t("，"),t("官方链接",[{type:"link",attrs:{href:"https://example.com/a?q=1&x=2",title:'标题 "引用"'}}])),
 {type:"orderedList",attrs:{start:3},content:[{type:"listItem",content:[p(t("第三项")),{type:"bulletList",content:[{type:"listItem",content:[p(t("嵌套条目"))]}]}]},{type:"listItem",content:[p(t("第四项"))]}]},
 {type:"taskList",content:[{type:"taskItem",attrs:{checked:true},content:[p(t("已完成"))]},{type:"taskItem",attrs:{checked:false},content:[p(t("未完成"))]}]},
 {type:"blockquote",content:[p(t("引文"))]},
 {type:"codeBlock",attrs:{language:"rust"},content:[t('let price = "$5";\n// '+String.fromCharCode(96).repeat(3)+' | <tag> & value\n')]},
 p(t("质能关系 "),{type:"inlineMath",attrs:{latex:"E=mc^2"}},t("。")),
 {type:"blockMath",attrs:{latex:"\\int_0^1 x^2\\,dx=\\frac{1}{3}"}},
 {type:"blockMath",attrs:{latex:"\\begin{bmatrix}1&2\\\\3&4\\end{bmatrix}"}},
 {type:"blockMath",attrs:{latex:"\\begin{aligned}x&=1\\\\y&=2\\end{aligned}"}},
 {type:"resourceImage",attrs:{resourceId,alt:"节点内图片",title:'图 "A" & B',caption:'中文说明 "引号" & <符号>\n第二行',width:320,height:180,align:"left"}},
 {type:"table",content:[{type:"tableRow",content:[cell("列|A",true),cell("单位",true),cell("值",true)]},{type:"tableRow",content:[cell("效率"),cell("% & keep"),cell("0.95")]}]},
]};
export const complex:PMNode={type:"doc",content:[{type:"table",content:[
 {type:"tableRow",content:[{type:"tableHeader",attrs:{colspan:2},content:[p(t("合并表头"))]}]},
 {type:"tableRow",content:[cell("左"),cell("右")]},
]}]};
export const styled:PMNode={type:"doc",content:[p(t("下划线原样保留",[{type:"underline"}]))]};

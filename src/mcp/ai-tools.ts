import type {McpServer} from "@modelcontextprotocol/sdk/server/mcp.js";
import {z} from "zod";
import {resolveSite,ToolError} from "./context";
import {aiDefaultPeriod,aiMetrics,compareAiPages,summarizeAiGroups,buildAiDailySeries,getAiSearchReport,previousAiPeriod,validateAiPeriod,type AiSearchType,type AiRow} from "../google/ai-search";
import {getPlatformPerformance} from "../google/platform-search";
import {getAiHistoryStatus} from "../sync/ai-search";

const args={site:z.string().max(300).optional(),start:z.string().optional(),end:z.string().optional(),type:z.enum(["web","webMultimodal","discover"]).optional(),limit:z.number().int().min(1).max(100).optional(),country:z.string().regex(/^[a-z]{3}$/i).optional(),device:z.enum(["DESKTOP","MOBILE","TABLET"]).optional()};
const outputSchema=z.object({summary:z.string()}).passthrough();
const annotations={readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:true} as const;
type Input={site?:string;start?:string;end?:string;type?:AiSearchType;limit?:number;page?:string;country?:string;device?:"DESKTOP"|"MOBILE"|"TABLET"};
const result=(data:{summary:string;[key:string]:unknown})=>({content:[{type:"text" as const,text:data.summary+"\n\n"+JSON.stringify(data)}],structuredContent:data});
const failure=(error:unknown)=>({isError:true,content:[{type:"text" as const,text:error instanceof ToolError?error.message:"AI Search request failed. Check service account access and Google API availability."}]});
async function guarded(handler:()=>Promise<ReturnType<typeof result>>){try{return await handler()}catch(e){return failure(e)}}

function demoReport(start:string,end:string,type:AiSearchType,page?:string){
  const daily:AiRow[]=[];
  const days=(Date.parse(end)-Date.parse(start))/86400000+1;
  const pages=["https://demo-store.example/products/hiking-boots","https://demo-store.example/collections/running","https://demo-store.example/blogs/guides/boots"].filter(url=>!page||page===url);
  const factor=type==="web"?1:type==="webMultimodal"?0.3:0.1;
  const current=pages.map((key,i)=>({key,...aiMetrics(Math.round(days*(i+3)*factor),Math.round(days*(i+3)*35*factor))}));
  const clicks=current.reduce((n,x)=>n+x.clicks,0),impressions=current.reduce((n,x)=>n+x.impressions,0);
  for(let i=0;i<days;i++){const key=new Date(Date.parse(start)+i*86400000).toISOString().slice(0,10);daily.push({key,...aiMetrics(Math.floor((i+1)*clicks/days)-Math.floor(i*clicks/days),Math.floor((i+1)*impressions/days)-Math.floor(i*impressions/days))});}
  const previousPeriod=previousAiPeriod(start,end);
  const previous=previousPeriod?current.map(row=>({key:row.key,...aiMetrics(Math.round(row.clicks*0.8),Math.round(row.impressions*0.8))})):[];
  const metrics=current.length?aiMetrics(clicks,impressions):null;
  return {period:{start,end},type,metrics,previousPeriod,previousMetrics:previousPeriod&&metrics?aiMetrics(previous.reduce((n,x)=>n+x.clicks,0),previous.reduce((n,x)=>n+x.impressions,0)):null,
    overallMetrics:metrics?aiMetrics(clicks*5,impressions*5):null,clickShare:metrics&&clicks>0?0.2:null,impressionShare:metrics&&impressions>0?0.2:null,daily,overallDaily:daily.map(row=>({key:row.key,...aiMetrics(row.clicks*5,row.impressions*5)})),dailySeries:buildAiDailySeries(start,end,daily,daily.map(row=>({key:row.key,...aiMetrics(row.clicks*5,row.impressions*5)}))),groups:summarizeAiGroups(current),priorPagesAvailable:previousPeriod!==null,pages:current,countries:[],devices:[],pageChanges:compareAiPages(current,previous),aggregation:"byProperty",pagesPossiblyTruncated:false,
    notes:["SYNTHETIC DEMO ONLY — not measured Google data.","AI queries and positions are unavailable."]};
}
async function report(input:Input){
  const site=await resolveSite(input.site);
  if(Boolean(input.start)!==Boolean(input.end))throw new ToolError("invalid_argument","Pass both start and end.");
  const period=input.start&&input.end?{start:input.start,end:input.end}:aiDefaultPeriod();
  validateAiPeriod(period.start,period.end);
  const demo=site.siteUrl==="sc-domain:demo-store.example";
  if(demo&&(input.country||input.device))throw new ToolError("invalid_argument","Synthetic demo does not include country or device breakdowns.");
  const data=demo?demoReport(period.start,period.end,input.type??"web",input.page):await getAiSearchReport(site.siteUrl,{...period,type:input.type,page:input.page,country:input.country,device:input.device,limit:100});
  return {summary:(demo?"SYNTHETIC DEMO: ":"")+(data.metrics?data.metrics.clicks+" AI clicks and "+data.metrics.impressions+" impressions.":"No AI rows returned."),site:site.displayName,source:demo?"synthetic":"google-search-console",...data};
}
export function registerAiTools(server:McpServer){
  if(process.env.GSC_AI_SEARCH_ENABLED!=="true")return;
  server.registerTool("get_ai_search_overview",{title:"Google AI Search overview",description:"Google AI clicks, impressions, CTR, daily trends and top pages; no AI queries or rank.",inputSchema:{...args,page:z.string().url().max(2048).optional()},outputSchema,annotations},input=>guarded(async()=>result(await report(input))));
  for(const [name,title,mode] of [["get_ai_top_pages","Top AI pages","top"],["find_ai_growing_pages","Growing AI pages","grow"],["find_ai_decaying_pages","Declining AI pages","drop"],["find_new_ai_pages","Pages unmatched in previous top rows","unmatched"],["find_ai_opportunities","High-impression pages to review","review"]] as const){
    server.registerTool(name,{title,description:"Bounded page breakdowns. Missing prior rows are not zero and not proof of new visibility.",inputSchema:args,outputSchema,annotations},input=>guarded(async()=>{
      const data=await report(input);
      const rows=data.pageChanges.filter(row=>mode==="grow"?row.clickChange!=null&&row.clickChange>0:mode==="drop"?row.clickChange!=null&&row.clickChange<0:mode==="unmatched"?data.priorPagesAvailable&&row.previousClicks==null:mode==="review"?row.impressions>=100&&row.ctr!=null:true);
      rows.sort((a,b)=>mode==="grow"?(b.clickChange??0)-(a.clickChange??0):mode==="drop"?(a.clickChange??0)-(b.clickChange??0):mode==="review"?(a.ctr??1)-(b.ctr??1):b.clicks-a.clicks);
      return result({summary:(data.source==="synthetic"?"SYNTHETIC DEMO: ":"")+title,site:data.site,source:data.source,period:data.period,items:rows.slice(0,input.limit??20),notes:data.notes});
    }));
  }
  server.registerTool("analyze_ai_page",{title:"Analyze AI performance for a URL",description:"Exact URL filter, no query or position data.",inputSchema:{...args,page:z.string().url().max(2048)},outputSchema,annotations},input=>guarded(async()=>result(await report(input))));
  server.registerTool("compare_ai_vs_search",{title:"AI and overall search",description:"Compare equivalent totals without double-counting AI.",inputSchema:args,outputSchema,annotations},input=>guarded(async()=>{const data=await report(input);return result({summary:data.summary,site:data.site,source:data.source,period:data.period,ai:data.metrics,overall:data.overallMetrics,clickShare:data.clickShare,impressionShare:data.impressionShare,notes:data.notes})}));
  server.registerTool("generate_ai_search_report",{title:"Generate AI report",description:"Deterministic AI report with limitations.",inputSchema:args,outputSchema,annotations},input=>guarded(async()=>{const data=await report(input);return result({...data,markdown:["# Google AI Search",data.summary,...data.pages.map(row=>"- "+row.key+": "+row.clicks+" clicks"),...data.notes].join("\n")})}));
  server.registerTool("get_ai_content_groups",{title:"AI visibility by content type",description:"Groups returned top page rows; not property totals.",inputSchema:args,outputSchema,annotations},input=>guarded(async()=>{const data=await report(input);return result({summary:"AI content groups.",site:data.site,source:data.source,period:data.period,items:data.groups,notes:data.notes})}));
  server.registerTool("get_platform_performance",{title:"Creator property Google performance",description:"Google visibility for a connected creator property; not native platform analytics.",inputSchema:{site:args.site,start:args.start,end:args.end,type:z.enum(["web","webMultimodal","discover","news","googleNews"]).optional(),limit:args.limit},outputSchema,annotations},input=>guarded(async()=>{const site=await resolveSite(input.site);if(Boolean(input.start)!==Boolean(input.end))throw new ToolError("invalid_argument","Pass both start and end.");const period=input.start&&input.end?{start:input.start,end:input.end}:aiDefaultPeriod();const data=await getPlatformPerformance(site.siteUrl,period,input.type,input.limit);return result({summary:data.metrics?data.metrics.clicks+" Google clicks.":"No Google rows returned.",site:site.displayName,...data});}));
  server.registerTool("get_ai_search_status",{title:"AI history sync status",description:"Number of finalized days imported per search surface.",inputSchema:{site:args.site},outputSchema,annotations},input=>guarded(async()=>{const site=await resolveSite(input.site);return result({summary:"AI history import status",site:site.displayName,items:await getAiHistoryStatus(site.siteUrl)})}));
  for(const [name,title,steps] of [["ai_visibility_audit","AI visibility audit","Call get_ai_search_overview, compare_ai_vs_search and find_ai_opportunities."],["weekly_ai_report","Weekly AI report","Call generate_ai_search_report for the last seven finalized days."],["ai_traffic_drop","AI traffic drop","Call get_ai_search_overview and find_ai_decaying_pages."],["ai_ecommerce_audit","Ecommerce AI audit","Call get_ai_top_pages and review product and collection URLs."],["ai_content_strategy","AI content strategy","Call find_ai_opportunities and analyze_ai_page."]] as const){
    server.registerPrompt(name,{title,description:steps,argsSchema:{site:args.site}},({site})=>({messages:[{role:"user",content:{type:"text",text:steps+" Site: "+(site??"resolve using list_sites")+". Do not invent AI queries, rank or missing values. Synthetic demo data is not Google data."}}]}));
  }
}

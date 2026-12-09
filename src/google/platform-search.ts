import {google} from "googleapis";
import {getGoogleAuth} from "./auth";
import {GscApiError,toGscApiError} from "./errors";
const isPlatformProperty=(siteUrl:string)=>siteUrl.startsWith("sc-creator-profile:");
import {aiMetrics,aiDefaultPeriod,type AiRow} from "./ai-search";
export const PLATFORM_SEARCH_TYPES=["web","webMultimodal","discover","news","googleNews"] as const;
export type PlatformSearchType=typeof PLATFORM_SEARCH_TYPES[number];
export function validatePlatformRange(start:string,end:string,now=new Date()){
    const valid=(v:string)=>/^\d{4}-\d{2}-\d{2}$/.test(v)&&Number.isFinite(Date.parse(v))&&new Date(Date.parse(v)).toISOString().slice(0,10)===v;
    if(!valid(start)||!valid(end)||start>end||Date.parse(end)-Date.parse(start)>=90*86400000||end>aiDefaultPeriod(now).end)throw new Error("Invalid finalized platform report range (1–90 days).");
    return {start,end};
}
export async function getPlatformPerformance(siteUrl:string,period:{start:string;end:string},type:PlatformSearchType="web",limit=100){
    if(!isPlatformProperty(siteUrl))throw new Error("A verified platform property is required.");
    validatePlatformRange(period.start,period.end);
    if(!PLATFORM_SEARCH_TYPES.includes(type)||!Number.isInteger(limit)||limit<1||limit>1000)throw new Error("Invalid report options.");
    const api=google.webmasters({version:"v3",auth:await getGoogleAuth()});
    async function query(dimension?:"date"|"page"|"country",rowLimit=limit){
        try{
            // The SDK schema lags the REST API search type field; preserve the wire request.
            const requestBody={startDate:period.start,endDate:period.end,type,dimensions:dimension?[dimension]:[],aggregationType:dimension==="page"?"auto":type==="discover"||type==="googleNews"?"byPage":"byProperty",rowLimit,dataState:"final"};
            const {data}=await api.searchanalytics.query({siteUrl,requestBody},{timeout:15000});
            const rows:AiRow[]=(data.rows??[]).map(row=>({key:row.keys?.[0]??"",...aiMetrics(row.clicks??0,row.impressions??0)}));
            return {rows,aggregation:data.responseAggregationType??null,possiblyTruncated:Boolean(dimension)&&rows.length===rowLimit};
        }catch(e){throw toGscApiError(e,"Platform Search Analytics");}
    }
    const total=await query(undefined,1);
    const notes=["Platform performance is visibility in Google Search, not platform-native views, followers or revenue.","Search surfaces are separate; do not sum overlapping metrics.","No rows are not measured zero. Page rows may be incomplete."];
    async function optional(op:ReturnType<typeof query>,label:string){try{return await op;}catch(e){if(e instanceof GscApiError&&e.code==="invalid_argument"){notes.push(label+" unavailable.");return null;}throw e;}}
    const [daily,pages,countries]=await Promise.all([optional(query("date",90),"Daily trend"),optional(query("page"),"Content"),optional(query("country",300),"Countries")]);
    return {period,type,metrics:total.rows[0]??null,aggregation:total.aggregation,daily:daily?.rows??[],pages:pages?.rows??[],countries:countries?.rows??[],notes};
}

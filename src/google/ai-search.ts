import {google} from "googleapis";
import {getGoogleAuth} from "./auth";
import {GscApiError, toGscApiError} from "./errors";

export const AI_HISTORY_START = "2026-05-18";
export type AiSearchType = "web" | "webMultimodal" | "discover";
export type AiDimension = "page" | "country" | "device" | "date";
export type AiMetrics = {clicks: number; impressions: number; ctr: number | null};
export type AiRow = AiMetrics & {key: string};

export function aiMetrics(clicks: number, impressions: number): AiMetrics {
    return {clicks, impressions, ctr: impressions > 0 ? clicks / impressions : null};
}
function day(value: string): number {
    const ms = Date.parse(value + "T00:00:00Z");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== value) {
        throw new Error("Invalid date; expected YYYY-MM-DD.");
    }
    return ms;
}
const DAY = 86400000;
export function aiDefaultPeriod(now = new Date()) {
    // Search Console reports in Pacific time. Leave three days for finalization.
    const pt = new Intl.DateTimeFormat("en-CA", {timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit"}).formatToParts(now);
    const part = (type: string) => pt.find(p => p.type === type)?.value;
    const endMs = day(part("year") + "-" + part("month") + "-" + part("day")) - 3 * DAY;
    const end = new Date(endMs).toISOString().slice(0, 10);
    const start = new Date(endMs - 27 * DAY).toISOString().slice(0, 10);
    return {start: start < AI_HISTORY_START ? AI_HISTORY_START : start, end};
}
export function validateAiPeriod(start: string, end: string, now = new Date()) {
    const a = day(start), b = day(end);
    if (start < AI_HISTORY_START || b < a || b - a >= 90 * DAY || end > aiDefaultPeriod(now).end) {
        throw new Error("Use a finalized date range of 1–90 days starting on or after 2026-05-18 and ending at least three Pacific-calendar days ago.");
    }
    return {start, end};
}
export function previousAiPeriod(start: string, end: string) {
    const a = day(start), b = day(end);
    const previous = {start: new Date(a - (b - a + DAY)).toISOString().slice(0, 10), end: new Date(a - DAY).toISOString().slice(0, 10)};
    return previous.start < AI_HISTORY_START ? null : previous;
}

export type AiSearchRequestOptions = {
    start: string; end: string; type?: AiSearchType; dimension?: AiDimension; limit?: number; page?: string;
    scope?: "generativeAi" | "overall";
    startRow?: number; country?: string; device?: "DESKTOP" | "MOBILE" | "TABLET";
};

export function buildAiSearchRequest(options: AiSearchRequestOptions, now = new Date()) {
    validateAiPeriod(options.start, options.end, now);
    const type = options.type ?? "web";
    if (!["web", "webMultimodal", "discover"].includes(type)) throw new Error("Unsupported search type.");
    const scope = options.scope ?? "generativeAi";
    if (scope !== "generativeAi" && scope !== "overall") throw new Error("Unsupported search scope.");
    const dimension = options.dimension;
    if (dimension && !["date", "page", "country", "device"].includes(dimension)) throw new Error("Unsupported AI dimension.");
    if (type === "discover" && (dimension === "device" || options.device)) throw new Error("Device breakdowns and filters are unavailable for Discover.");
    const limit = options.limit ?? 1000;
    if (!Number.isInteger(limit) || limit < 1 || limit > 25000) throw new Error("Limit must be 1–25000.");
    const startRow = options.startRow ?? 0;
    if (!Number.isInteger(startRow) || startRow < 0 || startRow > 50000) throw new Error("Invalid page offset.");
    if (options.country && !/^[a-z]{3}$/i.test(options.country)) throw new Error("Invalid country.");
    if (options.device && !["DESKTOP","MOBILE","TABLET"].includes(options.device)) throw new Error("Invalid device.");
    const filters = [
        ...(options.page ? [{dimension:"page",operator:"equals",expression:options.page}] : []),
        ...(options.country ? [{dimension:"country",operator:"equals",expression:options.country.toLowerCase()}] : []),
        ...(options.device ? [{dimension:"device",operator:"equals",expression:options.device}] : []),
    ];
    return {
        startDate: options.start, endDate: options.end, type,
        ...(scope === "generativeAi" ? {scope} : {}),
        dimensions: dimension ? [dimension] : [],
        aggregationType: dimension === "page" || options.page ? "auto" : type === "discover" ? "byPage" : "byProperty",
        ...(filters.length ? {dimensionFilterGroups:[{groupType:"and",filters}]} : {}),
        rowLimit: limit, startRow, dataState: "final",
    };
}
/** Explicit generativeAi scope; separate from existing query/ranking data. */
export async function queryAiSearch(siteUrl: string, options: AiSearchRequestOptions) {
    const requestBody = buildAiSearchRequest(options);
    const limit = requestBody.rowLimit;
    const dimension = options.dimension;
    try {
        const api = google.webmasters({version: "v3", auth: await getGoogleAuth()});
        const {data} = await api.searchanalytics.query({siteUrl, requestBody}, {timeout: 15000});
        const rows: AiRow[] = (data.rows ?? []).map(row => ({key: row.keys?.[0] ?? "", ...aiMetrics(row.clicks ?? 0, row.impressions ?? 0)}));
        return {rows, aggregation: data.responseAggregationType ?? null, possiblyTruncated: rows.length === limit && Boolean(dimension)};
    } catch (error) {
        throw toGscApiError(error, "searchanalytics.query AI");
    }
}
export type AiReportOptions=Omit<AiSearchRequestOptions,"dimension"|"scope"|"startRow">;
export async function queryAiPageRows(siteUrl:string,options:AiReportOptions,budget=1000){
    if(!Number.isInteger(budget)||budget<1||budget>50000)throw new Error("Invalid page budget.");
    const rows:AiRow[]=[];const seen=new Set<string>();let aggregation:string|null=null;let possiblyTruncated=false;
    for(let offset=0;offset<budget;){
        const size=Math.min(25000,budget-offset);
        const page=await queryAiSearch(siteUrl,{...options,dimension:"page",limit:size,startRow:offset});
        if(offset>0&&aggregation!==page.aggregation)throw new Error("Aggregation changed during pagination.");
        aggregation=page.aggregation;
        for(const row of page.rows){if(!seen.has(row.key)){seen.add(row.key);rows.push(row);}}
        offset+=page.rows.length;
        if(page.rows.length<size)break;
        if(offset>=budget)possiblyTruncated=true;
    }
    return {rows,aggregation,possiblyTruncated};
}
export async function getAiSearchReport(siteUrl:string,options:AiReportOptions){
    validateAiPeriod(options.start,options.end);
    const previous=previousAiPeriod(options.start,options.end);
    const warnings:string[]=[];
    const query=(changes:Partial<AiSearchRequestOptions>={})=>queryAiSearch(siteUrl,{...options,...changes});
    // A real AI total is mandatory; never substitute ordinary search.
    const total=await query({limit:1});
    async function optional(op:Promise<Awaited<ReturnType<typeof queryAiSearch>>>,label:string){
        try{return await op;}catch(e){
            if(e instanceof GscApiError&&e.code==="invalid_argument"){warnings.push(label+" unavailable for this property or filters.");return null;}
            throw e;
        }
    }
    const [daily,pages,countries,devices,overall,prior,priorPages,overallDaily]=await Promise.all([
        optional(query({dimension:"date",limit:90}),"AI daily trend"),
        optional(queryAiPageRows(siteUrl,options,options.limit??1000),"Pages"),
        optional(query({dimension:"country",limit:300}),"Countries"),
        options.type==="discover"?Promise.resolve(null):optional(query({dimension:"device",limit:10}),"Devices"),
        optional(query({scope:"overall",limit:1}),"Overall search"),
        previous?optional(query({...previous,limit:1}),"Previous period"):Promise.resolve(null),
        previous?optional(queryAiPageRows(siteUrl,{...options,...previous},Math.max(1000,options.limit??1000)),"Previous pages"):Promise.resolve(null),
        optional(query({scope:"overall",dimension:"date",limit:90}),"Overall daily trend"),
    ]);
    const metrics=total.rows[0]??null,overallMetrics=overall?.rows[0]??null;
    const comparable=overall!==null&&total.aggregation!==null&&total.aggregation===overall.aggregation;
    const priorMetrics=prior&&total.aggregation!==null&&prior.aggregation===total.aggregation?prior.rows[0]??null:null;
    const share=(a:number|undefined,b:number|undefined)=>comparable&&a!==undefined&&b!==undefined&&b>0&&a<=b?a/b:null;
    const dailyRows=(daily?.rows??[]).sort((a,b)=>a.key.localeCompare(b.key));
    const overallDailyRows=daily&&overallDaily&&daily.aggregation!==null&&daily.aggregation===overallDaily.aggregation?overallDaily.rows:[];
    const pageRows=pages?.rows??[];
    const priorPagesAvailable=Boolean(pages&&priorPages&&pages.aggregation!==null&&pages.aggregation===priorPages.aggregation);
    return {
        period:{start:options.start,end:options.end},type:options.type??"web",
        metrics,previousPeriod:previous,previousMetrics:priorMetrics,overallMetrics:comparable?overallMetrics:null,
        clickShare:share(metrics?.clicks,overallMetrics?.clicks),impressionShare:share(metrics?.impressions,overallMetrics?.impressions),
        daily:dailyRows,overallDaily:overallDailyRows,dailySeries:buildAiDailySeries(options.start,options.end,dailyRows,overallDailyRows),
        pages:pageRows,countries:countries?.rows??[],devices:devices?.rows??[],
        pageChanges:compareAiPages(pageRows,priorPagesAvailable?priorPages!.rows:[]),groups:summarizeAiGroups(pageRows),priorPagesAvailable,
        aggregation:total.aggregation,pagesPossiblyTruncated:pages?.possiblyTruncated??false,
        filters:{country:options.country??null,device:options.device??null,page:options.page??null},
        unavailableBreakdowns:warnings.sort(),
        notes:["AI Overviews and AI Mode are combined in Google Search.","Google does not provide AI queries or position.","Missing rows are not measured zero.","Page comparisons cover URLs returned in both periods; absence from top rows does not establish a newly visible or lost page.","Page groups aggregate returned page rows, not equivalent property totals.","AI impression fraction is not Google's query-group impression share.",...warnings.sort()],
    };
}
export type AiSearchReport = Awaited<ReturnType<typeof getAiSearchReport>>;

export function aiPageGroup(url: string): "product" | "collection" | "blog" | "other" {
    try {
        const path = new URL(url).pathname.split("/").filter(Boolean);
        if (path.includes("products")) return "product";
        if (path.includes("collections")) return "collection";
        if (path.includes("blogs")) return "blog";
    } catch { /* malformed URL */ }
    return "other";
}
export function compareAiPages(current: AiRow[], previous: AiRow[]) {
    const byPage = new Map(previous.map(row => [row.key, row]));
    return current.map(row => {
        const before = byPage.get(row.key);
        return {...row, group: aiPageGroup(row.key), previousClicks: before?.clicks ?? null,
            previousImpressions: before?.impressions ?? null,
            clickChange: before ? row.clicks - before.clicks : null,
            impressionChange: before ? row.impressions - before.impressions : null};
    });
}
/** Newest missing finalized dates first. Never enqueue dates older than retention or launch. */
export function planAiHistoryDays(loaded: ReadonlySet<string>, maxDays: number, now = new Date()): string[] {
    const {end} = aiDefaultPeriod(now);
    const oldest = new Date(day(end));
    oldest.setUTCDate(1);
    oldest.setUTCMonth(oldest.getUTCMonth() - 15);
    const first = Math.max(day(AI_HISTORY_START), oldest.getTime());
    const dates: string[] = [];
    for (let cursor = day(end); cursor >= first && dates.length < maxDays; cursor -= DAY) {
        const date = new Date(cursor).toISOString().slice(0, 10);
        if (!loaded.has(date)) dates.push(date);
    }
    return dates;
}

export function aiRangeForDays(days: 7 | 28 | 90, now = new Date()) {
    const {end} = aiDefaultPeriod(now);
    const start = new Date(day(end) - (days - 1) * DAY).toISOString().slice(0, 10);
    return {start: start < AI_HISTORY_START ? AI_HISTORY_START : start, end};
}

export function summarizeAiGroups(rows:AiRow[]){
    const groups=new Map<ReturnType<typeof aiPageGroup>,{clicks:number;impressions:number;pages:number}>();
    for(const row of rows){const group=aiPageGroup(row.key);const v=groups.get(group)??{clicks:0,impressions:0,pages:0};v.clicks+=row.clicks;v.impressions+=row.impressions;v.pages++;groups.set(group,v);}
    return Array.from(groups,([group,v])=>({group,pages:v.pages,...aiMetrics(v.clicks,v.impressions)})).sort((a,b)=>b.clicks-a.clicks);
}
export function buildAiDailySeries(start:string,end:string,ai:AiRow[],overall:AiRow[]){
    const aa=new Map(ai.map(x=>[x.key,x])),oo=new Map(overall.map(x=>[x.key,x]));
    const out:Array<{date:string;aiClicks:number|null;overallClicks:number|null;aiImpressions:number|null;overallImpressions:number|null}>=[];
    for(let t=day(start);t<=day(end)&&out.length<90;t+=DAY){
        const date=new Date(t).toISOString().slice(0,10),a=aa.get(date),o=oo.get(date);
        out.push({date,aiClicks:a?.clicks??null,overallClicks:o?.clicks??null,aiImpressions:a?.impressions??null,overallImpressions:o?.impressions??null});
    }
    return out;
}

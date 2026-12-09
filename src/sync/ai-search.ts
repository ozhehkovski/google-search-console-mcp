import {insert,query} from "../db/clickhouse";
import {queryAiSearch,queryAiPageRows,planAiHistoryDays,type AiSearchType} from "../google/ai-search";

export async function syncAiHistory(site: string): Promise<void> {
  if (process.env.GSC_AI_SEARCH_ENABLED !== "true") return;
  for (const [type,limit] of [["web",7],["webMultimodal",2],["discover",2]] as const) {
    try {
      const loaded = await query<{day:string}>("SELECT DISTINCT toString(gsc_date) AS day FROM gsc_ai_day WHERE site={site:String} AND search_type={type:String}",{site,type});
      for (const date of planAiHistoryDays(new Set(loaded.map(row=>row.day)),limit)) {
        const args={start:date,end:date,type};
        const [total,overall,pages,countries,devices] = await Promise.all([
          queryAiSearch(site,args),queryAiSearch(site,{...args,scope:"overall"}),queryAiPageRows(site,args,1000),
          queryAiSearch(site,{...args,dimension:"country",limit:300}),
          type==="discover"?Promise.resolve(null):queryAiSearch(site,{...args,dimension:"device",limit:10}),
        ]);
        await insert("gsc_ai_day",[{site,gsc_date:date,search_type:type,total_json:JSON.stringify(total),overall_json:JSON.stringify(overall),pages_json:JSON.stringify(pages),countries_json:JSON.stringify(countries),devices_json:JSON.stringify(devices)}]);
      }
    } catch (error) {
      // A failure in a new search surface must not interrupt existing SEO collection.
      console.warn("[ai-sync]",type,error instanceof Error?error.name:"unknown");
    }
  }
}

export async function getAiHistoryStatus(site: string) {
  const rows=await query<{type:AiSearchType;days:string|number;firstDate:string;lastDate:string}>(`SELECT search_type AS type,countDistinct(gsc_date) AS days,toString(min(gsc_date)) AS firstDate,toString(max(gsc_date)) AS lastDate FROM gsc_ai_day WHERE site={site:String} GROUP BY search_type ORDER BY search_type`,{site});
  return rows.map(row=>({...row,days:Number(row.days)}));
}

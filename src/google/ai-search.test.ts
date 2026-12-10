import {test} from "node:test";
import assert from "node:assert/strict";
import {aiMetrics, aiDefaultPeriod, validateAiPeriod, previousAiPeriod, planAiHistoryDays, compareAiPages, aiPageGroup, buildAiSearchRequest, summarizeAiGroups, buildAiDailySeries, type AiSearchRequestOptions} from "./ai-search";
test("CTR is weighted from counts, undefined for zero impressions", () => {
    assert.equal(aiMetrics(3, 10).ctr, 0.3);
    assert.equal(aiMetrics(0, 0).ctr, null);
});
test("date range uses Pacific calendar, 28 days and finalized data", () => {
    const now = new Date("2026-12-09T01:00:00Z");
    assert.deepEqual(aiDefaultPeriod(now), {start: "2026-11-08", end: "2026-12-05"});
    assert.throws(() => validateAiPeriod("2026-05-17", "2026-05-18", now));
    assert.throws(() => validateAiPeriod("2026-11-31", "2026-12-01", now));
    assert.throws(() => validateAiPeriod("2026-12-06", "2026-12-07", now));
    assert.throws(() => validateAiPeriod("2026-05-18", "2026-12-01", now));
});
test("previous range never invents history before launch", () => {
    assert.equal(previousAiPeriod("2026-05-18", "2026-05-20"), null);
    assert.deepEqual(previousAiPeriod("2026-11-01", "2026-11-03"), {start: "2026-10-29", end: "2026-10-31"});
});

test("AI history is bounded, newest first and independent of regular SEO", () => {
    const now = new Date("2026-12-09T01:00:00Z");
    assert.deepEqual(planAiHistoryDays(new Set(["2026-12-04"]), 3, now), ["2026-12-05", "2026-12-03", "2026-12-02"]);
    const early = new Date("2026-05-22T20:00:00Z");
    assert.deepEqual(planAiHistoryDays(new Set(), 20, early), ["2026-05-19", "2026-05-18"]);
});
test("absence of previous top-page rows must not create artificial growth", () => {
    const row = {key: "https://shop.example/pl/collections/sale/products/shirt", ...aiMetrics(10, 100)};
    assert.equal(aiPageGroup(row.key), "product");
    assert.equal(compareAiPages([row], [])[0].clickChange, null);
    assert.equal(compareAiPages([row], [{key: row.key, ...aiMetrics(3, 25)}])[0].clickChange, 7);
});

test("request body uses explicit AI scope and no unsupported query or position dimensions",()=>{
    const now=new Date("2026-12-09T01:00:00Z");
    const options={start:"2026-11-01",end:"2026-11-30"} as const;
    const ai=buildAiSearchRequest({...options,dimension:"page"},now);
    assert.equal(ai.scope,"generativeAi");
    assert.deepEqual(ai.dimensions,["page"]);
    assert.equal(ai.aggregationType,"auto");
    const overall=buildAiSearchRequest({...options,scope:"overall"},now);
    assert.ok(!("scope" in overall));
    assert.deepEqual(overall.dimensions,[]);
    const url=buildAiSearchRequest({...options,page:"https://shop.example/products/a"},now);
    assert.equal(url.dimensionFilterGroups?.[0].filters[0].expression,"https://shop.example/products/a");
});

test("AI request supports filters and explicit pagination",()=>{
 const now=new Date("2026-12-09T01:00:00Z");
 const req=buildAiSearchRequest({start:"2026-11-01",end:"2026-11-30",dimension:"page",limit:25000,startRow:25000,country:"POL",device:"MOBILE"},now);
 assert.equal(req.scope,"generativeAi");assert.equal(req.startRow,25000);
 assert.deepEqual(req.dimensionFilterGroups?.[0].filters,[{dimension:"country",operator:"equals",expression:"pol"},{dimension:"device",operator:"equals",expression:"MOBILE"}]);
});

test("Discover requests require page aggregation and reject device options", () => {
    const now = new Date("2026-12-09T01:00:00Z");
    const options = {start: "2026-11-01", end: "2026-11-30", type: "discover"} as const;
    assert.equal(buildAiSearchRequest(options, now).aggregationType, "byPage");
    assert.throws(() => buildAiSearchRequest({...options, dimension: "device"}, now), /unavailable for Discover/);
    assert.throws(() => buildAiSearchRequest({...options, device: "MOBILE"}, now), /unavailable for Discover/);
});

test("unknown scopes cannot silently return overall performance", () => {
    const now = new Date("2026-12-09T01:00:00Z");
    const options = {start: "2026-11-01", end: "2026-11-30", scope: "generativeAI" as AiSearchRequestOptions["scope"]};
    assert.throws(() => buildAiSearchRequest(options, now), /Unsupported search scope/);
});
test("daily trends keep unknown dates and group CTR is weighted",()=>{
 const rows=[{key:"https://shop.example/products/a",...aiMetrics(10,100)},{key:"https://shop.example/products/b",...aiMetrics(1,1000)}];
 assert.deepEqual(summarizeAiGroups(rows),[{group:"product",pages:2,...aiMetrics(11,1100)}]);
 assert.deepEqual(buildAiDailySeries("2026-11-01","2026-11-02",[{key:"2026-11-02",...aiMetrics(1,10)}],[]).map(row=>row.aiClicks),[null,1]);
});

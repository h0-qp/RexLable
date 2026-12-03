// Shared print-log sync for the shop label site (rexlable.vercel.app).
// Stores the maintenance records, staff PIN hashes and the label
// counter in a Redis store (Upstash / Vercel KV) through its REST API,
// so every device at the shop shares one log. No dependencies: plain
// fetch against the store's REST endpoint, configured by env vars
// (KV_REST_API_* or UPSTASH_REDIS_REST_*). Without a store configured
// it answers 501 {error:"nostore"} and the app stays in local mode.
"use strict";

var REC_KEY = "syn:records", USR_KEY = "syn:users", CNT_KEY = "syn:counter";

function redisCfg(){
  // Accept the REST URL/token under any prefix: the Vercel/Upstash
  // connection may inject them as KV_REST_API_*, UPSTASH_REDIS_REST_*
  // or with a custom prefix such as STORAGE_REST_*.
  var url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || "";
  var tok = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || "";
  if(!url || !tok){
    Object.keys(process.env).forEach(function(k){
      var v = process.env[k] || "";
      if(!url && /REST_URL$/.test(k) && /^https:\/\//.test(v)) url = v;
      if(!tok && /REST_TOKEN$/.test(k) && !/READ_ONLY/.test(k)) tok = v;
    });
  }
  return (url && tok) ? { url: url.replace(/\/+$/, ""), tok: tok } : null;
}
async function redis(cfg, cmd){
  var r = await fetch(cfg.url, {
    method: "POST",
    headers: { "Authorization": "Bearer " + cfg.tok, "Content-Type": "application/json" },
    body: JSON.stringify(cmd)
  });
  var j = await r.json();
  if(j && j.error) throw new Error(j.error);
  return j ? j.result : null;
}
function readBody(req){
  if(req.body && typeof req.body === "object") return Promise.resolve(req.body);
  if(typeof req.body === "string" && req.body){
    try { return Promise.resolve(JSON.parse(req.body)); } catch(e){ return Promise.resolve({}); }
  }
  return new Promise(function(resolve){
    var data = "";
    req.on("data", function(c){ data += c; });
    req.on("end", function(){ try{ resolve(data ? JSON.parse(data) : {}); }catch(e){ resolve({}); } });
    req.on("error", function(){ resolve({}); });
  });
}
async function allRecords(cfg){
  var rows = await redis(cfg, ["LRANGE", REC_KEY, "0", "-1"]) || [];
  return rows.map(function(s){ try{ return JSON.parse(s); }catch(e){ return null; } }).filter(Boolean);
}

module.exports = async function(req, res){
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  var cfg = redisCfg();
  if(!cfg){ res.statusCode = 501; res.end(JSON.stringify({ ok:false, error:"nostore" })); return; }
  try{
    if(req.method === "GET"){
      var recs = await allRecords(cfg);
      var usersRaw = await redis(cfg, ["GET", USR_KEY]);
      var cnt = await redis(cfg, ["GET", CNT_KEY]);
      res.end(JSON.stringify({
        ok: true,
        records: recs,
        users: usersRaw ? JSON.parse(usersRaw) : null,
        next: (cnt == null ? null : (parseInt(cnt, 10) + 1))
      }));
      return;
    }
    if(req.method !== "POST"){ res.statusCode = 405; res.end(JSON.stringify({ ok:false })); return; }
    var b = await readBody(req);
    var action = b && b.action;

    if(action === "alloc"){
      // floor = the caller's local next number; raise the shared
      // counter past it so pre-sync labels can never collide.
      if(typeof b.floor === "number" && b.floor >= 1){
        var cur = await redis(cfg, ["GET", CNT_KEY]);
        if(cur == null || parseInt(cur, 10) < b.floor - 1){
          await redis(cfg, ["SET", CNT_KEY, String(b.floor - 1)]);
        }
      }
      var n = await redis(cfg, ["INCR", CNT_KEY]);
      res.end(JSON.stringify({ ok:true, num: n }));
      return;
    }
    if(action === "add"){
      var rec = b.record;
      if(!rec || typeof rec.num !== "string"){ res.statusCode = 400; res.end(JSON.stringify({ ok:false })); return; }
      var existing = await allRecords(cfg);
      if(!existing.some(function(r){ return r.num === rec.num; })){
        await redis(cfg, ["LPUSH", REC_KEY, JSON.stringify(rec)]);
      }
      res.end(JSON.stringify({ ok:true }));
      return;
    }
    if(action === "update"){
      var rec2 = b.record;
      if(!rec2 || typeof rec2.num !== "string"){ res.statusCode = 400; res.end(JSON.stringify({ ok:false })); return; }
      var rows = await redis(cfg, ["LRANGE", REC_KEY, "0", "-1"]) || [];
      for(var i=0;i<rows.length;i++){
        try{ if(JSON.parse(rows[i]).num === rec2.num){ await redis(cfg, ["LSET", REC_KEY, String(i), JSON.stringify(rec2)]); break; } }catch(e){}
      }
      res.end(JSON.stringify({ ok:true }));
      return;
    }
    if(action === "del"){
      var rows2 = await redis(cfg, ["LRANGE", REC_KEY, "0", "-1"]) || [];
      for(var j=0;j<rows2.length;j++){
        try{ if(JSON.parse(rows2[j]).num === b.num){ await redis(cfg, ["LREM", REC_KEY, "1", rows2[j]]); break; } }catch(e){}
      }
      res.end(JSON.stringify({ ok:true }));
      return;
    }
    if(action === "users"){
      if(Array.isArray(b.users)) await redis(cfg, ["SET", USR_KEY, JSON.stringify(b.users)]);
      res.end(JSON.stringify({ ok:true }));
      return;
    }
    res.statusCode = 400;
    res.end(JSON.stringify({ ok:false, error:"bad action" }));
  }catch(e){
    res.statusCode = 500;
    res.end(JSON.stringify({ ok:false, error: String((e && e.message) || e) }));
  }
};

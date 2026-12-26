// Shared print-log sync for the shop label site (rexlable.vercel.app).
// Stores the maintenance records and the label counter in a Redis store
// (Upstash / Vercel KV) through its REST API, so every device at the shop
// shares one log. No dependencies: plain fetch against the store's REST
// endpoint, configured by env vars (KV_REST_API_* or UPSTASH_REDIS_REST_*).
// Without a store configured it answers 501 {error:"nostore"} and the app
// stays in local mode.
//
// Auth: every action except "login" requires a Bearer token. Login checks
// the account's fixed PD code against its SHA-256 hash (same "syn-salt::"
// scheme as the page) and returns an HMAC-signed token (30 days). Delete
// additionally requires the admin account (id 1). The server stamps who
// printed each record from the token, and only the record's owner (or
// admin) can edit its contents — other staff can only add reprint events.
// Customer records are never returned to unauthenticated callers.
// GET accepts ?v=<version>: when nothing changed since that version it
// answers {unchanged:true} instead of the whole log.
"use strict";

var crypto = require("crypto");

var REC_KEY = "syn:records", CNT_KEY = "syn:counter", VER_KEY = "syn:ver";
var MAX_RECORDS = 5000;
var USER_NAMES = { 1:"حسين", 2:"يوسف", 3:"علي", 4:"محمد", 5:"عباس", 6:"فاطمة" };
var ADMIN_ID = 1;
var TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
var MAX_BODY = 64 * 1024;

// Fixed account code hashes — identical to the page's FIXED_HASHES.
// Plaintext codes are held by the owner only.
var FIXED_HASHES = {
  1: "sha256:69d06192458016e3fb601026ffe968fe3cdcb228cb63037e1bedda8141db7194",
  2: "sha256:4090ffb7cae69853c4baf72d3c5a1af9dd686d093620a1702c2b9bddac951e10",
  3: "sha256:680ca1e1316070382030cb153d5b9e209181782e11a434076d9780afc173467d",
  4: "sha256:ef6275d85eda70ae61398a8ea35b555e2847434c8a6c7b7bb6a230449461fcbf",
  5: "sha256:23613cb3b89806443122ff1a7bb91ba4a726d285a071ef6c676afca91f200870",
  6: "sha256:2cab2de1b55d8df9ae345a4f4153df39435df3b1371a7d8b77411d89687b7226"
};

function redisCfg(){
  // Known pairs first; otherwise accept a custom prefix (e.g. STORAGE_*)
  // only when BOTH its URL and token exist, so a URL is never paired with
  // another integration's token.
  var pairs = [
    [process.env.KV_REST_API_URL, process.env.KV_REST_API_TOKEN],
    [process.env.UPSTASH_REDIS_REST_URL, process.env.UPSTASH_REDIS_REST_TOKEN]
  ];
  for(var i=0;i<pairs.length;i++){
    if(pairs[i][0] && pairs[i][1]) return { url: String(pairs[i][0]).replace(/\/+$/, ""), tok: pairs[i][1] };
  }
  var prefixes = {};
  Object.keys(process.env).forEach(function(k){
    var m = k.match(/^(.*)REST_URL$/);
    if(m && /^https:\/\//.test(process.env[k] || "")) prefixes[m[1]] = process.env[k];
  });
  var found = Object.keys(prefixes);
  for(var j=0;j<found.length;j++){
    var tok = process.env[found[j] + "REST_TOKEN"];
    if(tok && !/READ_ONLY/.test(found[j])) return { url: String(prefixes[found[j]]).replace(/\/+$/, ""), tok: tok };
  }
  return null;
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
    if(req.body.length > MAX_BODY) return Promise.resolve({});
    try { return Promise.resolve(JSON.parse(req.body)); } catch(e){ return Promise.resolve({}); }
  }
  return new Promise(function(resolve){
    var data = "", over = false;
    req.on("data", function(c){
      if(over) return;
      data += c;
      if(data.length > MAX_BODY){ over = true; data = ""; }
    });
    req.on("end", function(){ try{ resolve(data ? JSON.parse(data) : {}); }catch(e){ resolve({}); } });
    req.on("error", function(){ resolve({}); });
  });
}
async function allRecords(cfg){
  var rows = await redis(cfg, ["LRANGE", REC_KEY, "0", "-1"]) || [];
  return rows.map(function(s){ try{ return JSON.parse(s); }catch(e){ return null; } }).filter(Boolean);
}

/* ---------- auth ---------- */
function hashCode(code){
  return "sha256:" + crypto.createHash("sha256").update("syn-salt::" + code).digest("hex");
}
function authKey(cfg){
  return process.env.SYNC_SECRET || ("syn-auth::" + cfg.tok);
}
function signToken(cfg, userId){
  var payload = userId + "." + (Date.now() + TOKEN_TTL_MS);
  var sig = crypto.createHmac("sha256", authKey(cfg)).update(payload).digest("hex");
  return Buffer.from(payload).toString("base64url") + "." + sig;
}
function verifyToken(cfg, req){
  var h = (req.headers && (req.headers.authorization || req.headers.Authorization)) || "";
  var m = /^Bearer\s+(.+)$/.exec(h);
  if(!m) return null;
  var parts = m[1].split(".");
  if(parts.length !== 2) return null;
  var payload;
  try { payload = Buffer.from(parts[0], "base64url").toString("utf8"); } catch(e){ return null; }
  var expect = crypto.createHmac("sha256", authKey(cfg)).update(payload).digest("hex");
  var a = Buffer.from(parts[1]), b = Buffer.from(expect);
  if(a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  var seg = payload.split(".");
  var userId = parseInt(seg[0], 10), exp = parseInt(seg[1], 10);
  if(!FIXED_HASHES[userId] || !exp || exp < Date.now()) return null;
  return userId;
}

/* ---------- record validation ----------
   Rebuild the record from whitelisted fields with type/length caps, so a
   crafted payload can never store markup, giant strings, or odd types. */
function cleanStr(v, max){
  return (typeof v === "string") ? v.slice(0, max) : "";
}
function cleanRecord(rec){
  if(!rec || typeof rec !== "object") return null;
  var num = cleanStr(rec.num, 10);
  if(!/^\d{1,10}$/.test(num)) return null;
  var copies = parseInt(rec.copies, 10);
  if(!(copies >= 1 && copies <= 99)) copies = 1;
  var method = (rec.method === "bluetooth" || rec.method === "noprint") ? rec.method : "bluetooth";
  var byId = parseInt(rec.printedById, 10);
  var reprints = [];
  if(Array.isArray(rec.reprints)){
    reprints = rec.reprints.slice(0, 50).map(function(ev){
      if(!ev || typeof ev !== "object") return null;
      var evById = parseInt(ev.byId, 10);
      return {
        by: cleanStr(ev.by, 50),
        byId: FIXED_HASHES[evById] ? evById : null,
        at: cleanStr(ev.at, 40),
        method: "bluetooth"
      };
    }).filter(Boolean);
  }
  return {
    num: num,
    customer: cleanStr(rec.customer, 100),
    phone: cleanStr(rec.phone, 30),
    problem: cleanStr(rec.problem, 500),
    notes: cleanStr(rec.notes, 500),
    receiveDate: cleanStr(rec.receiveDate, 10),
    receiveTime: cleanStr(rec.receiveTime, 5),
    printedByLabel: cleanStr(rec.printedByLabel, 60),
    printedBy: cleanStr(rec.printedBy, 50),
    printedById: FIXED_HASHES[byId] ? byId : null,
    printedAt: cleanStr(rec.printedAt, 40),
    copies: copies,
    method: method,
    size: "60x40",
    reprints: reprints
  };
}

function clientIp(req){
  var xff = (req.headers && (req.headers["x-forwarded-for"] || req.headers["X-Forwarded-For"])) || "";
  var ip = String(xff).split(",")[0].trim().slice(0, 45);
  return /^[0-9a-fA-F.:]+$/.test(ip) ? ip : "unknown";
}

module.exports = async function(req, res){
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  var cfg = redisCfg();
  if(!cfg){ res.statusCode = 501; res.end(JSON.stringify({ ok:false, error:"nostore" })); return; }
  try{
    var b = (req.method === "POST") ? await readBody(req) : null;

    // Login is the only unauthenticated action.
    if(b && b.action === "login"){
      var userId = parseInt(b.userId, 10);
      var code = cleanStr(b.code, 20).trim().toUpperCase();
      if(!FIXED_HASHES[userId] || !code){ res.statusCode = 401; res.end(JSON.stringify({ ok:false })); return; }
      /* Atomic attempt counter per account+IP: INCR first, so parallel
         guesses cannot race past the limit, and an attacker only ever
         locks out their own IP — never the shop. A successful login
         clears the counter. */
      var failKey = "syn:lf:" + userId + ":" + clientIp(req);
      var attempts = await redis(cfg, ["INCR", failKey]);
      if(attempts === 1) await redis(cfg, ["EXPIRE", failKey, "600"]);
      if(attempts > 20){ res.statusCode = 429; res.end(JSON.stringify({ ok:false, error:"locked" })); return; }
      if(hashCode(code) !== FIXED_HASHES[userId]){
        res.statusCode = 401; res.end(JSON.stringify({ ok:false })); return;
      }
      await redis(cfg, ["DEL", failKey]);
      res.end(JSON.stringify({ ok:true, token: signToken(cfg, userId) }));
      return;
    }

    var caller = verifyToken(cfg, req);
    if(caller == null){ res.statusCode = 401; res.end(JSON.stringify({ ok:false, error:"auth" })); return; }

    if(req.method === "GET"){
      var verRaw = await redis(cfg, ["GET", VER_KEY]);
      var ver = (verRaw == null ? 0 : parseInt(verRaw, 10));
      var cnt = await redis(cfg, ["GET", CNT_KEY]);
      var next = (cnt == null ? null : (parseInt(cnt, 10) + 1));
      var qv = /[?&]v=(\d+)/.exec(req.url || "");
      if(qv && parseInt(qv[1], 10) === ver){
        res.end(JSON.stringify({ ok: true, unchanged: true, ver: ver, next: next }));
        return;
      }
      var recs = await allRecords(cfg);
      res.end(JSON.stringify({ ok: true, records: recs, next: next, ver: ver }));
      return;
    }
    if(req.method !== "POST"){ res.statusCode = 405; res.end(JSON.stringify({ ok:false })); return; }
    var action = b && b.action;

    if(action === "alloc"){
      // floor = the caller's local next number; raise the shared
      // counter past it so pre-sync labels can never collide.
      // Capped so a bad client cannot wreck the numbering.
      if(typeof b.floor === "number" && b.floor >= 1 && b.floor <= 10000000){
        var cur = await redis(cfg, ["GET", CNT_KEY]);
        var curN = (cur == null ? 0 : parseInt(cur, 10));
        if(curN < b.floor - 1 && b.floor - 1 <= curN + 100){
          await redis(cfg, ["SET", CNT_KEY, String(b.floor - 1)]);
        }
      }
      var n = await redis(cfg, ["INCR", CNT_KEY]);
      res.end(JSON.stringify({ ok:true, num: n }));
      return;
    }
    if(action === "add"){
      var rec = cleanRecord(b.record);
      if(!rec){ res.statusCode = 400; res.end(JSON.stringify({ ok:false })); return; }
      /* Identity comes from the token, never the payload. Admin seeding
         an old local record may keep its original attribution. */
      if(!(caller === ADMIN_ID && rec.printedById)){
        rec.printedById = caller;
        rec.printedBy = USER_NAMES[caller] || "";
        rec.printedByLabel = caller + " — " + rec.printedBy;
      }
      var existing = await allRecords(cfg);
      if(!existing.some(function(r){ return r.num === rec.num; })){
        await redis(cfg, ["LPUSH", REC_KEY, JSON.stringify(rec)]);
        await redis(cfg, ["LTRIM", REC_KEY, "0", String(MAX_RECORDS - 1)]);
        await redis(cfg, ["INCR", VER_KEY]);
      }
      res.end(JSON.stringify({ ok:true }));
      return;
    }
    if(action === "update"){
      var rec2 = cleanRecord(b.record);
      if(!rec2){ res.statusCode = 400; res.end(JSON.stringify({ ok:false })); return; }
      var rows = await redis(cfg, ["LRANGE", REC_KEY, "0", "-1"]) || [];
      for(var i=0;i<rows.length;i++){
        var old = null;
        try{ old = JSON.parse(rows[i]); }catch(e){}
        if(!old || old.num !== rec2.num) continue;
        /* Attribution and print time are immutable. Owner/admin may edit
           contents; anyone else may only append reprint events. */
        var merged;
        var oldReprints = (old.reprints || []).length;
        if(caller === ADMIN_ID || old.printedById === caller){
          merged = rec2;
          merged.printedBy = old.printedBy;
          merged.printedById = old.printedById;
          merged.printedAt = old.printedAt;
          merged.printedByLabel = old.printedByLabel;
        } else {
          merged = old;
          merged.reprints = rec2.reprints;
        }
        if((merged.reprints || []).length > oldReprints){
          merged.printedByLabel = caller + " — " + (USER_NAMES[caller] || "");
        }
        await redis(cfg, ["LSET", REC_KEY, String(i), JSON.stringify(merged)]);
        await redis(cfg, ["INCR", VER_KEY]);
        break;
      }
      res.end(JSON.stringify({ ok:true }));
      return;
    }
    if(action === "del"){
      if(caller !== ADMIN_ID){ res.statusCode = 403; res.end(JSON.stringify({ ok:false })); return; }
      var num = cleanStr(b.num, 10);
      var rows2 = await redis(cfg, ["LRANGE", REC_KEY, "0", "-1"]) || [];
      for(var j=0;j<rows2.length;j++){
        try{ if(JSON.parse(rows2[j]).num === num){ await redis(cfg, ["LREM", REC_KEY, "1", rows2[j]]); await redis(cfg, ["INCR", VER_KEY]); break; } }catch(e){}
      }
      res.end(JSON.stringify({ ok:true }));
      return;
    }
    res.statusCode = 400;
    res.end(JSON.stringify({ ok:false, error:"bad action" }));
  }catch(e){
    res.statusCode = 500;
    res.end(JSON.stringify({ ok:false, error:"server" }));
  }
};

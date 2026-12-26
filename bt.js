/* Shared Bluetooth printer module — REX-P323B (Xprinter XP-P323B).
   One copy for all five label pages (صيانة/ضمان/جاهز/QR/مخصص), loaded via
   <script src="bt.js"></script> before each page's own script. Served with
   Cache-Control: no-cache (vercel.json) so a fresh page can never pair
   with a stale module after a deploy.

   Real GATT printing: the label is rasterized to a 203dpi monochrome
   bitmap and sent as TSPL (this model's language), so Arabic prints
   correctly as an image. The byte path (inverted bitmap, SIZE/GAP/CLS/
   BITMAP/PRINT) is proven on the physical printer — do not "clean it up"
   without a paper test.

   Page hooks (optional, set window.btPage in the page script):
     ui()      — re-render the page's printer status widgets
     err(msg)  — show/clear a Bluetooth error line ("" clears)
     toast(msg)— transient success/info message
     canAuto() — may auto-connect / tap-to-pair run right now?
                 (index: a user is logged in; custom: owner account) */
"use strict";

var BT_SERVICES = [
  "0000ffe0-0000-1000-8000-00805f9b34fb",
  "0000ff00-0000-1000-8000-00805f9b34fb",
  "0000ae30-0000-1000-8000-00805f9b34fb",
  "0000fff0-0000-1000-8000-00805f9b34fb",
  "49535343-fe7d-4ae5-8fa9-9fafd205e455"
];
var bt = { device:null, ch:null, useWWR:false, name:"", printing:false, connecting:false, autoOff:false, noGrant:false, inflight:null };

function btHook(name){
  var p = window.btPage;
  return (p && typeof p[name] === "function") ? p[name] : null;
}
function btSupported(){ return !!(window.navigator && navigator.bluetooth); }
function btConnected(){ return !!(bt.device && bt.device.gatt && bt.device.gatt.connected && bt.ch); }
function btUI(){ var f = btHook("ui"); if(f) f(); }
function btErr(msg){ var f = btHook("err"); if(f) f(msg); }
function btToast(msg){ var f = btHook("toast"); if(f) f(msg); }
function btCanAuto(){ var f = btHook("canAuto"); return f ? !!f() : true; }

function btErrText(e){
  if(!e) return "صارت مشكلة غير معروفة بالبلوتوث.";
  if(e.name === "NotFoundError") return "انلغى اختيار الطابعة أو ما اخترت جهاز. اضغط «ربط الطابعة بالبلوتوث» واختر الجهاز اللي يظهر باسم 4B-2033PA من القائمة.";
  if(e.name === "SecurityError") return "المتصفح منع البلوتوث — لازم الموقع يكون على HTTPS وتسمح للموقع باستخدام البلوتوث.";
  if(e.name === "NetworkError") return "ما قدرنا نوصل للطابعة — تأكد إنها مشغّلة وقريبة وبلوتوثها مفتوح، وحاول مرة ثانية.";
  if(e.name === "NotSupportedError") return "هذا المتصفح لا يدعم بلوتوث الويب — افتح الموقع بمتصفح Chrome على أندرويد أو ويندوز.";
  return "مشكلة بالبلوتوث: " + (e.message || e);
}

function btAttach(dev){
  if(dev._btAttached) return;
  dev._btAttached = true;
  dev.addEventListener("gattserverdisconnected", function(){
    bt.ch = null;
    btUI();
    if(!bt.autoOff) btToast("انقطع اتصال الطابعة — أحاول إعادة الاتصال تلقائياً…");
    btScheduleRetry();
  });
}

/* Discover the first writable characteristic across every advertised
   service — printer firmware varies, so no single UUID is assumed. */
function btFindChar(server){
  return server.getPrimaryServices().then(function(services){
    var chain = Promise.resolve(null);
    services.forEach(function(svc){
      chain = chain.then(function(found){
        if(found) return found;
        return svc.getCharacteristics().then(function(chars){
          var w = null, wwr = null, i;
          for(i=0;i<chars.length;i++){
            if(chars[i].properties.writeWithoutResponse && !wwr) wwr = chars[i];
            else if(chars[i].properties.write && !w) w = chars[i];
          }
          if(wwr) return { ch: wwr, wwr: true };
          if(w) return { ch: w, wwr: false };
          return null;
        }).catch(function(){ return null; });
      });
    });
    return chain.then(function(found){
      if(!found) throw new Error("وصلنا للطابعة بس ما لقينا قناة كتابة بيها — تأكد إنها طابعة ملصقات حرارية وحاول مرة ثانية.");
      return found;
    });
  });
}

function delayMs(ms){ return new Promise(function(r){ setTimeout(r, ms); }); }
function btTimeout(p, ms){
  return Promise.race([p, new Promise(function(_, reject){
    setTimeout(function(){ var e = new Error("timeout"); e.name = "NetworkError"; reject(e); }, ms);
  })]);
}

/* ===== Auto-connect — once the printer has been paired through the
   picker a single time, the browser remembers the permission, so
   later visits reconnect silently with no tap and no picker. ===== */
function btRemember(){
  try{ if(bt.device && bt.device.id) localStorage.setItem("syn_printer_id", bt.device.id); }catch(e){}
}
function btSilentConnect(){
  if(btConnected()) return Promise.resolve(true);
  if(bt.inflight) return bt.inflight;
  if(!btSupported() || bt.autoOff) return Promise.resolve(false);
  bt.connecting = true; btUI();
  bt._noteUnsupported = false;
  var getDev;
  if(bt.device){
    getDev = Promise.resolve(bt.device);
  } else if(navigator.bluetooth.getDevices){
    getDev = navigator.bluetooth.getDevices().then(function(devs){
      var savedId = null;
      try{ savedId = localStorage.getItem("syn_printer_id"); }catch(e){}
      var pick = null;
      (devs || []).forEach(function(d){
        if(savedId && d.id === savedId) pick = d;
        else if(!pick && d.name && d.name.indexOf("4B-2033PA") === 0) pick = d;
      });
      if(!pick){ bt.noGrant = true; return null; }
      bt.device = pick; bt.name = pick.name || "";
      btAttach(pick);
      return pick;
    }).catch(function(){ bt.noGrant = true; return null; });
  } else {
    bt.noGrant = true;
    bt._noteUnsupported = true;
    getDev = Promise.resolve(null);
  }
  var p = getDev.then(function(dev){
    if(!dev){
      bt.connecting = false; btUI();
      btAutoNote(bt._noteUnsupported
        ? "الربط التلقائي غير مدعوم بهذا المتصفح — اضغط «ربط الطابعة»"
        : "كروم ما حافظ إذن الطابعة — فعّل «البلوتوث» لهذا الموقع من إعدادات كروم، أو اضغط «ربط الطابعة»");
      return false;
    }
    return btTimeout(dev.gatt.connect(), 12000)
      .then(function(server){ return btFindChar(server); })
      .then(function(found){
        bt.ch = found.ch; bt.useWWR = found.wwr; bt.noGrant = false;
        bt.connecting = false; btUI();
        btRemember();
        return true;
      })
      .catch(function(){
        bt.connecting = false; btUI();
        btAutoNote("لكينا الطابعة بس فشل الربط — تأكد إنها مشغّلة ومو مربوطة بتطبيق ثاني");
        return false;
      });
  });
  bt.inflight = p.then(function(ok){ bt.inflight = null; return ok; });
  return bt.inflight;
}

var btRetry = { timer:null, left:0 };
function btScheduleRetry(){
  if(bt.autoOff) return;
  btRetry.left = 6;
  clearTimeout(btRetry.timer);
  var attempt = function(){
    if(btConnected() || bt.connecting || bt.autoOff) return;
    if(bt.printing){ btRetry.timer = setTimeout(attempt, 3000); return; }
    if(btRetry.left-- <= 0) return;
    btSilentConnect().then(function(ok){
      if(!ok && btRetry.left > 0) btRetry.timer = setTimeout(attempt, 10000);
    });
  };
  btRetry.timer = setTimeout(attempt, 3000);
}

function btAutoNote(msg){
  var el = document.getElementById("statusTxt") || document.getElementById("btStateTxt");
  if(el && !btConnected() && !bt.connecting) el.textContent = msg;
}

document.addEventListener("visibilitychange", function(){
  if(!document.hidden && btCanAuto()) btSilentConnect();
});
if(navigator.bluetooth && navigator.bluetooth.addEventListener){
  navigator.bluetooth.addEventListener("availabilitychanged", function(e){
    if(e.value && btCanAuto()) btSilentConnect();
  });
}
document.addEventListener("pointerdown", function(e){
  if(btConnected() || bt.connecting) return;
  if(!btCanAuto()) return;
  if(e.target && e.target.closest && e.target.closest("#connectBtn,#btConnectBtn,#printBtn,#btPrintBtn")) return;
  btSilentConnect();
}, { passive:true });
/* Fallback when the browser holds no printer permission (bt.noGrant):
   the first tap anywhere on the page (outside fields/buttons) opens the
   pairing picker, which is filtered to the shop printer only. This is
   the load-bearing workaround for Chrome not persisting the Bluetooth
   permission on the owner's phone. */
var btTapTried = false;
document.addEventListener("click", function(e){
  if(btTapTried || btConnected() || bt.connecting || bt.autoOff) return;
  if(!btSupported()) return;
  if(!bt.noGrant) return;
  if(!btCanAuto()) return;
  if(e.target && e.target.closest && e.target.closest("button,input,textarea,select,a,label")) return;
  btTapTried = true;
  btConnect().catch(function(){});
});

function btPickDevice(){
  /* The shop printer advertises as 4B-2033PA-xxxx — filter the picker
     to it so pairing is one tap on the only item. A fast rejection
     means it is not advertising under that name: fall back to showing
     every device. A slow rejection is the user cancelling: respect it. */
  var t0 = Date.now();
  return navigator.bluetooth.requestDevice({ filters: [{ namePrefix: "4B-2033PA" }], optionalServices: BT_SERVICES })
    .catch(function(e){
      if(e && e.name === "NotFoundError" && Date.now() - t0 < 1500){
        return navigator.bluetooth.requestDevice({ acceptAllDevices: true, optionalServices: BT_SERVICES })
          .catch(function(){ throw e; });
      }
      throw e;
    });
}

/* Manual connect always opens the picker, so a wrong/stale device can
   never trap the user; silent auto-connect handles the rest. */
function btConnect(){
  if(btConnected()) return Promise.resolve();
  if(bt.inflight) return bt.inflight.then(function(ok){ return ok ? undefined : btConnect(); });
  if(!btSupported()){
    var uerr = new Error("unsupported"); uerr._btShown = true;
    btErr("هذا المتصفح لا يدعم بلوتوث الويب — افتح الموقع بمتصفح Chrome على أندرويد أو ويندوز.");
    return Promise.reject(uerr);
  }
  bt.autoOff = false;
  bt.connecting = true; btUI(); btErr("");
  return Promise.resolve()
    .then(function(){ return btPickDevice(); })
    .then(function(dev){
      bt.device = dev; bt.name = dev.name || "";
      btAttach(dev);
      return btTimeout(dev.gatt.connect(), 12000);
    })
    .then(function(server){ return btFindChar(server); })
    .then(function(found){
      bt.ch = found.ch; bt.useWWR = found.wwr;
      bt.connecting = false; btUI();
      btRemember();
      btToast("ارتبطت الطابعة بالبلوتوث: " + (bt.name || "REX-P323B"));
    })
    .catch(function(e){
      bt.connecting = false;
      bt.device = null; bt.ch = null;
      btUI();
      btErr(btErrText(e)); e._btShown = true;
      throw e;
    });
}

function btReconnect(){
  if(bt.device && bt.device.gatt){
    bt.autoOff = false;
    bt.connecting = true; btUI(); btErr("");
    return Promise.resolve()
      .then(function(){ return btTimeout(bt.device.gatt.connect(), 12000); })
      .then(function(server){ return btFindChar(server); })
      .then(function(found){
        bt.ch = found.ch; bt.useWWR = found.wwr;
        bt.connecting = false; btUI();
        btRemember();
        btToast("رجع الاتصال بالطابعة: " + (bt.name || "REX-P323B"));
      })
      .catch(function(e){
        bt.connecting = false; btUI();
        btErr(btErrText(e));
      });
  }
  return btConnect().catch(function(){});
}

function btDisconnect(){
  bt.autoOff = true;
  if(bt.device && bt.device.gatt && bt.device.gatt.connected) bt.device.gatt.disconnect();
  bt.ch = null;
  btUI();
}

/* 60-byte chunks (one bitmap row) with a short pause. The proven-safe
   size was 20 bytes (~5s of pacing per label); 60 cuts that to ~1.6s.
   Write-without-response drops are silent, so this size stands only
   while real labels print complete — if a label ever truncates, set
   CHUNK back to 20. */
function btWriteAll(bytes, onProg){
  var CHUNK = 60, off = 0, ch = bt.ch, wwr = bt.useWWR, lastPct = -1;
  function step(){
    if(off >= bytes.length){ if(onProg) onProg(1); return Promise.resolve(); }
    if(!btConnected() || bt.ch !== ch){
      var e = new Error("disconnected mid-print"); e.name = "NetworkError";
      return Promise.reject(e);
    }
    var end = Math.min(off + CHUNK, bytes.length);
    var chunk = bytes.subarray(off, end);
    var p = wwr ? ch.writeValueWithoutResponse(chunk) : ch.writeValue(chunk);
    off = end;
    if(onProg){
      var pct = Math.round(off / bytes.length * 100);
      if(pct !== lastPct){ lastPct = pct; onProg(off / bytes.length); }
    }
    return btTimeout(p, 5000).then(function(){ return delayMs(5); }).then(step);
  }
  return step();
}

/* ===== Label raster -> TSPL bytes (60x40mm @203dpi = 480x320 dots) ===== */
function canvasToMono(cv){
  var W = cv.width, H = cv.height;
  var img = cv.getContext("2d").getImageData(0, 0, W, H).data;
  var wBytes = Math.ceil(W / 8);
  var out = new Uint8Array(wBytes * H);
  for(var yy=0; yy<H; yy++){
    for(var xx=0; xx<W; xx++){
      var idx = (yy * W + xx) * 4;
      var lum = 0.299 * img[idx] + 0.587 * img[idx + 1] + 0.114 * img[idx + 2];
      if(img[idx + 3] > 128 && lum < 160) out[yy * wBytes + (xx >> 3)] |= (0x80 >> (xx & 7));
    }
  }
  return { data: out, wBytes: wBytes, h: H };
}
function strBytes(s){
  var a = new Uint8Array(s.length);
  for(var i=0;i<s.length;i++) a[i] = s.charCodeAt(i) & 0xff;
  return a;
}
function concatBytes(){
  var total = 0, i;
  for(i=0;i<arguments.length;i++) total += arguments[i].length;
  var out = new Uint8Array(total), off = 0;
  for(i=0;i<arguments.length;i++){ out.set(arguments[i], off); off += arguments[i].length; }
  return out;
}
function buildTSPL(mono, numCopies){
  var head = "SIZE 60 mm,40 mm\r\n" +
             "GAP 2 mm,0 mm\r\n" +
             "CLS\r\n" +
             "BITMAP 0,0," + mono.wBytes + "," + mono.h + ",0,";
  var tail = "\r\nPRINT 1," + numCopies + "\r\n";
  /* Polarity proven on this printer: invert every bitmap byte
     (bitwise NOT) so the white background stays white and only the
     black design prints. */
  var inv = new Uint8Array(mono.data.length);
  for(var i=0;i<mono.data.length;i++) inv[i] = (~mono.data[i]) & 0xff;
  return concatBytes(strBytes(head), inv, strBytes(tail));
}

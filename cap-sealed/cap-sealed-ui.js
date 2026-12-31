/* CAP 1.8.1 — cap-sealed-ui.js: thin UI for Sealed Chat (1.8.0) merged into the 1.6.0 redesign:
   the Chat sheet, the Inbox sheet and the redesign's Send sheet (window.CAPSendSources + window.CAPSendImpl).
   All logic lives in cap-messages.js (window.CAPMessages); this file only draws.
   Peer-supplied text (names, messages) is always set with textContent, never HTML. */
(function () {
  "use strict";
  var M = window.CAPMessages;
  var CFG = window.CAP_SEALED_CONFIG || { supabaseUrl: "https://ybfqhbbpntfsvzkixrmd.supabase.co", supabaseKey: "sb_publishable_eql-gimqJiKlIG7jFeb5ew_uw_QuQa1" };
  var current = null, ready = false, viewing = null, modeLabel = "starting";
  function $(id) { return document.getElementById(id); }
  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
  var tt = null;
  function toast(msg) {
    var t = $("toast"); if (!t) return;
    t.textContent = msg; t.style.display = "block";
    clearTimeout(tt); tt = setTimeout(function () { t.style.display = "none"; }, 3200);
  }
  function fmt(ts) { var d = new Date(ts); return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }); }
  function left(ms) { var s = Math.max(0, Math.round(ms / 1000)); return s < 90 ? s + "s" : s < 5400 ? Math.round(s / 60) + "m" : Math.round(s / 3600) + "h"; }
  function label(f) { return f.name || f.handle || "Capper"; }

  var TEMPLATE =
    '<section class="panel" id="csRoot">' +
    '<h2>🔒 <span class="gold">Sealed Chat</span> <span class="cs-badge" id="csMode">STARTING…</span></h2>' +
    '<p class="fineprint" style="font-size:.82rem;margin-top:4px">Photos and texts are locked on this phone before they travel. CAP\'s server only ever holds sealed ciphertext it can\'t open — no name, no location, no photo it can see. Friends only, after both of you approve.</p>' +
    '<div id="csStatus" class="none" style="display:none"></div>' +
    '<div id="csHome">' +
      '<div class="pa-head" style="margin-top:12px">YOUR CAP CODE</div>' +
      '<div class="chatrow" style="align-items:center"><span class="cs-code" id="csMyCode">…</span>' +
      '<button class="cs-ghost" id="csCopy" type="button">Copy</button></div>' +
      '<a class="invitebtn" id="csShare" href="#">📱 Text my CAP code to a friend</a>' +
      '<div class="pa-head" style="margin-top:12px">ADD A FRIEND BY CAP CODE</div>' +
      '<div class="chatrow"><input type="text" id="csAddInput" maxlength="24" placeholder="CAP-XXXX-XXXX-XXXX" autocomplete="off" autocapitalize="characters" spellcheck="false">' +
      '<button class="openbtn" id="csAddBtn" type="button">Add</button></div>' +
      '<div id="csParentAsk" style="display:none" class="chatrow"><input type="password" id="csParentCode" inputmode="numeric" maxlength="6" placeholder="Parent: family code to approve"><button class="openbtn" id="csParentBtn" type="button">Approve</button></div>' +
      '<div id="csRequests"></div>' +
      '<div class="pa-head" style="margin-top:12px">FRIENDS</div>' +
      '<div id="csFriends"><div class="none">No sealed friends yet — share your CAP code or add theirs.</div></div>' +
      '<details style="margin-top:14px"><summary class="fineprint" style="cursor:pointer">How sealed chat protects you — and its limits</summary>' +
      '<p class="fineprint">Each phone makes its own keys; the private key can\'t be exported. Every photo and text gets a fresh AES-GCM key, locked to your friend\'s phone (ECDH P-256) and signed by yours. Photos are redrawn on this phone first, which drops hidden location data, and must pass the on-device clothing-on check before sending. The server deletes ciphertext when it\'s opened, or when it expires unopened (24 hours).</p>' +
      '<p class="fineprint">Honest limits: a browser app can\'t stop screenshots or another camera. The server can see which CAP codes talk and when, and roughly how big a message is. Compare safety numbers in person to be sure no one is in the middle. Your hero name is shared only with friends you add or accept, sealed the same way.</p>' +
      '<button class="cs-danger" id="csWipe" type="button" style="margin-top:8px">🗑️ Erase sealed chat from this phone</button></details>' +
    '</div>' +
    '<div id="csThread" style="display:none">' +
      '<div class="chatrow" style="align-items:center"><button class="openbtn" id="csBack" type="button">←</button>' +
      '<strong id="csName" style="flex:1;text-align:center"></strong><button class="cs-ghost" id="csSafety" type="button" title="Safety number">🔢</button></div>' +
      '<div id="csWarn" class="none" style="display:none;color:#ff8f8f"></div>' +
      '<div class="chatlist" id="csList"></div>' +
      '<div class="chatrow"><input type="text" id="csText" maxlength="2000" placeholder="Sealed message…" autocomplete="off" enterkeyhint="send">' +
      '<button class="openbtn" id="csSend" type="button">Send</button></div>' +
      '<div class="chatrow" style="align-items:center"><label class="fineprint" for="csKeep" style="margin:0">Texts vanish</label>' +
      '<select id="csKeep"><option value="10">10 sec after read</option><option value="60" selected>1 min after read</option><option value="3600">1 hour after read</option><option value="86400">24 hours after read</option></select></div>' +
      '<div class="chatrow"><button class="openbtn" id="csPhoto" type="button" style="flex:1">📷 Send my covered CAP</button></div>' +
      '<p class="fineprint">Photo view time follows Captain Control → View timer. Unopened CAPs vanish after 24 hours.</p>' +
    '</div>' +
    '</section>';

  function mount() {
    var panel = $("panel-chat"); if (!panel) return false;
    var oldSection = panel.querySelector("section.panel");
    var wrap = document.createElement("div"); wrap.innerHTML = TEMPLATE;
    panel.insertBefore(wrap.firstChild, panel.firstChild);
    /* Keep the 1.5.5 GALA chat working, but say plainly what it is. */
    if (oldSection) {
      var d = document.createElement("details"); d.id = "capLegacyChat";
      var s = el("summary", null, "Older GALA chat — needs a GALA sign-in, and is NOT end-to-end encrypted");
      d.appendChild(s); panel.insertBefore(d, oldSection); d.appendChild(oldSection);
    }
    var v = el("div"); v.id = "csViewer";
    v.innerHTML = '<div class="msgwho" id="csViewFrom" style="color:#aaa;margin-bottom:8px"></div><img id="csViewImg" alt="A sealed CAP sent to you"><div class="cs-count" id="csViewCount"></div><button class="openbtn" id="csViewClose" type="button">Close</button>';
    document.body.appendChild(v);
    var m = el("div"); m.id = "csModal";
    m.innerHTML = '<div class="card"><h3>🔢 Safety number</h3><p class="fineprint" id="csModalWho"></p><div class="sn" id="csModalSN"></div><p class="fineprint">Open this screen on both phones, side by side or on a call. If all 60 digits match, no one is in the middle. Then tap Verified.</p><div class="chatrow"><button class="openbtn" id="csVerify" type="button" style="flex:1">✅ They match — Verified</button><button class="cs-ghost" id="csModalClose" type="button">Close</button></div></div>';
    document.body.appendChild(m);
    var ip = $("panel-inbox");
    if (ip) {
      var sec = el("section", "panel"); sec.id = "csInbox"; sec.style.display = "none";
      var h = el("h2"); h.appendChild(document.createTextNode("🔒 ")); h.appendChild(el("span", "gold", "Sealed")); h.appendChild(document.createTextNode(" "));
      var cnt = el("span", "cs-badge", "0"); cnt.id = "csInboxCount"; h.appendChild(cnt); sec.appendChild(h);
      var lst = el("div"); lst.id = "csInboxList"; sec.appendChild(lst);
      ip.insertBefore(sec, ip.firstChild);
    }
    return true;
  }

  function setMode(text, cls) { var b = $("csMode"); b.textContent = text; b.className = "cs-badge" + (cls ? " " + cls : ""); }
  function status(msg) { var s = $("csStatus"); s.textContent = msg || ""; s.style.display = msg ? "block" : "none"; }

  function renderHome() {
    var me = M.me(); if (!me) return;
    $("csMyCode").textContent = me.handle;
    var url = location.origin + "/cap-app#add=" + me.handle;
    $("csShare").href = "sms:?&body=" + encodeURIComponent("Add me on CAP — Certified American Project. My CAP code: " + me.handle + " " + url);
    var list = M.listFriends();
    var req = $("csRequests"); req.innerHTML = "";
    list.filter(function (f) { return f.state !== "friend"; }).forEach(function (f) {
      var r = el("div", "cs-row");
      var nm = el("div", "nm", (f.state === "incoming" ? "📨 " : "⏳ ") + label(f));
      nm.appendChild(el("small", null, f.handle + (f.state === "incoming" ? " · wants to be friends" : " · waiting for them to approve")));
      r.appendChild(nm);
      if (f.state === "incoming") {
        var a = el("button", "openbtn", "Accept"); a.type = "button";
        a.addEventListener("click", function (e) { e.stopPropagation(); accept(f); });
        var dcl = el("button", "cs-ghost", "No"); dcl.type = "button";
        dcl.addEventListener("click", function (e) { e.stopPropagation(); M.declineFriend(f.userId).then(function () { toast("Request declined."); }); });
        var blk = el("button", "cs-danger", "Block"); blk.type = "button";
        blk.addEventListener("click", function (e) { e.stopPropagation(); if (confirm("Block " + label(f) + "? You won't be friends any more, and neither of you can send requests, photos or messages to the other.")) M.blockFriend(f.userId).then(function () { toast("Blocked."); }); });
        r.appendChild(a); r.appendChild(dcl); r.appendChild(blk);
      } else {
        var c = el("button", "cs-ghost", "Cancel"); c.type = "button";
        c.addEventListener("click", function (e) { e.stopPropagation(); M.removeFriend(f.userId); });
        r.appendChild(c);
      }
      req.appendChild(r);
    });
    var box = $("csFriends"); box.innerHTML = "";
    var fr = list.filter(function (f) { return f.state === "friend"; });
    if (!fr.length) box.appendChild(el("div", "none", "No sealed friends yet — share your CAP code or add theirs."));
    fr.forEach(function (f) {
      var r = el("div", "cs-row");
      var nm = el("div", "nm", (f.keyChanged ? "⚠️ " : f.verified ? "🛡️ " : "🧢 ") + label(f));
      nm.appendChild(el("small", null, f.handle + (f.needsParent ? " · needs a parent's OK" : "")));
      r.appendChild(nm);
      if (f.unread) r.appendChild(el("span", "cs-unread", String(f.unread)));
      r.addEventListener("click", function () { openThread(f.userId); });
      box.appendChild(r);
    });
  }

  var parentFor = null;
  function askParent(what, fn) {
    parentFor = fn;
    $("csParentAsk").style.display = "flex";
    $("csParentCode").focus();
    toast("🛡️ " + what + " — CAP's first law: a parent approves friends for heroes under 18.");
  }
  function why(res) {
    if (res.why === "no-code") toast("A parent sets the family code first in Captain & Control → Parent Approval.");
    else if (res.why === "wrong-code") toast("That code doesn't match — a parent enters the family code.");
  }
  function addFriend(code) {
    var h = code || $("csAddInput").value;
    M.addFriend(h, {}).then(function (res) {
      if (res.status === "needs-parent") {
        why(res);
        if (res.why !== "no-code") askParent("A parent approves this request", function (pc) {
          return M.addFriend(h, { parentCode: pc });
        });
        return;
      }
      $("csAddInput").value = ""; toast("📨 Request sent. You're friends once they approve.");
    }, function (e) { toast(e.message); });
  }
  function accept(f) {
    M.acceptFriend(f.userId, {}).then(function (res) {
      if (res.status === "needs-parent") {
        why(res);
        if (res.why !== "no-code") askParent("A parent approves " + label(f), function (pc) { return M.acceptFriend(f.userId, { parentCode: pc }); });
        return;
      }
      toast("✅ You and " + label(f) + " are sealed friends.");
    }, function (e) { toast(e.message); });
  }

  function openThread(uid) {
    current = uid;
    $("csHome").style.display = "none"; $("csThread").style.display = "block";
    renderThread();
    M.markThreadRead(uid);
  }
  function closeThread() { current = null; $("csThread").style.display = "none"; $("csHome").style.display = "block"; renderHome(); }
  function friend(uid) { return M.listFriends().filter(function (f) { return f.userId === uid; })[0]; }

  function renderThread() {
    if (!current) return;
    var f = friend(current);
    if (!f) { closeThread(); return; }
    $("csName").textContent = (f.verified ? "🛡️ " : "") + label(f);
    var warn = f.keyChanged ? "⚠️ This Capper's safety key changed. Sending is paused. Remove and re-add them only after checking in person."
      : f.needsParent ? "🛡️ Under 18: a parent approves this friend before you can send." : "";
    $("csWarn").textContent = warn; $("csWarn").style.display = warn ? "block" : "none";
    var list = $("csList"), atBottom = list.scrollTop + list.clientHeight >= list.scrollHeight - 30;
    list.innerHTML = "";
    var items = M.thread(current);
    if (!items.length) list.appendChild(el("div", "none", "Say the first sealed hello 🧢"));
    var t = Date.now();
    items.forEach(function (it) {
      var row = el("div", "msg" + (it.dir === "out" ? " mine" : ""));
      row.appendChild(el("div", "msgwho", (it.dir === "out" ? "You" : label(f)) + " · " + fmt(it.at)));
      var b = el("div", "bubble");
      if (it.kind === "text") b.textContent = it.body;
      else if (it.kind === "photo" && it.dir === "in") {
        var pb = el("button", "cs-photo-btn", "📷 Tap to view sealed CAP"); pb.type = "button";
        pb.addEventListener("click", function () { viewPhoto(it.id); });
        b.appendChild(pb);
      } else if (it.kind === "photo") b.textContent = "📷 Sealed CAP";
      else b.textContent = "🔒 Sealed — opening…";
      var sub = "";
      if (it.dir === "out") sub = it.status === "sending" ? "Sealing…" : it.status === "sent" ? "Delivered · unopened" : it.status === "opened" ? "Opened ✓" : it.status === "failed" ? "Not sent" : it.status === "expired" ? "Expired unopened" : "";
      if (it.deleteAt && (it.status === "opened" || it.dir === "in")) sub += (sub ? " · " : "") + "vanishes in " + left(it.deleteAt - t);
      if (sub) b.appendChild(el("span", "cs-sub", sub));
      if (it.dir === "out" && it.status === "sent") {
        var u = el("button", "cs-link", "Unsend"); u.type = "button";
        u.addEventListener("click", function () { M.unsend(it.id).then(function () { toast("Unsent — deleted from the server."); }, function (e) { toast(e.message); }); });
        b.appendChild(u);
      }
      row.appendChild(b); list.appendChild(row);
    });
    if (atBottom) list.scrollTop = list.scrollHeight;
  }

  function viewPhoto(id) {
    M.openPhoto(id).then(function (v) {
      viewing = v;
      var box = $("csViewer"), img = $("csViewImg"), cnt = $("csViewCount");
      $("csViewFrom").textContent = "From " + M.friendName(v.from) + " · this CAP disappears when the timer ends";
      img.src = v.url; box.style.display = "flex";
      var n = v.viewSeconds; cnt.textContent = n;
      v.iv = setInterval(function () { n--; cnt.textContent = n; if (n <= 0) closeViewer(); }, 1000);
    }, function (e) { toast(e.message); });
  }
  function closeViewer() {
    if (!viewing) return;
    clearInterval(viewing.iv);
    $("csViewImg").removeAttribute("src");
    $("csViewer").style.display = "none";
    viewing.close(); viewing = null;
    toast("💨 That CAP is gone.");
  }

  function coveredCanvas() {
    var B = window.CAPBridge;
    if (!B || !B.getRaw || !B.getRaw() || !B.getScanned()) return null;
    try { return B.composite(); } catch (e) { return null; }
  }
  function viewSeconds() { var r = $("timerRange"); return r ? +r.value || 10 : 10; }
  function sendPhotoTo(uid) {
    var c = coveredCanvas();
    if (!c) return false;
    toast("🧢 Checking clothing-on, on this phone…");
    M.sendCap([uid], c, { viewSeconds: viewSeconds() }).then(function (res) {
      var ok = res.filter(function (r) { return r.ok; }).length;
      toast(ok ? "🔒 Sealed CAP sent to " + M.friendName(uid) + "." : "Not sent: " + (res[0] && res[0].error || "unknown error"));
    }, function (e) { toast(e.message); });
    return true;
  }
  function photoButton() {
    if (!current) return;
    if (sendPhotoTo(current)) return;
    /* No covered photo yet: back to the camera. When CAP.SI has covered it, tap Send to… — this friend is already ticked. */
    var uid = current;
    window.CAPSealedPreselect = "sealed:" + uid;
    var sc = $("sheetClose"); if (sc) sc.click();
    toast("📷 Take a photo and let CAP.SI cover it, then tap Send — " + M.friendName(uid) + " is already picked.");
  }

  function wire() {
    $("csCopy").addEventListener("click", function () {
      var me = M.me(); if (!me) return;
      if (navigator.clipboard) navigator.clipboard.writeText(me.handle).then(function () { toast("Copied your CAP code."); }, function () { toast(me.handle); });
      else toast(me.handle);
    });
    $("csAddBtn").addEventListener("click", function () { addFriend(); });
    $("csAddInput").addEventListener("keydown", function (e) { if (e.key === "Enter") addFriend(); });
    $("csParentBtn").addEventListener("click", function () {
      var pc = $("csParentCode").value; $("csParentCode").value = "";
      if (!parentFor) return;
      var fn = parentFor;
      fn(pc).then(function (res) {
        if (res && res.status === "needs-parent") { why(res); return; }
        parentFor = null; $("csParentAsk").style.display = "none";
        toast("✅ Parent approved.");
      }, function (e) { toast(e.message); });
    });
    $("csBack").addEventListener("click", closeThread);
    $("csSend").addEventListener("click", sendText);
    $("csText").addEventListener("keydown", function (e) { if (e.key === "Enter") sendText(); });
    $("csPhoto").addEventListener("click", photoButton);
    $("csViewClose").addEventListener("click", closeViewer);
    $("csViewer").addEventListener("contextmenu", function (e) { e.preventDefault(); });
    $("csSafety").addEventListener("click", function () {
      var uid = current, f = friend(uid); if (!f) return;
      M.safetyNumber(uid).then(function (sn) {
        $("csModalWho").textContent = "You and " + label(f) + " (" + f.handle + ")";
        $("csModalSN").textContent = sn;
        $("csModal").style.display = "flex";
        $("csVerify").onclick = function () { M.setVerified(uid, true); $("csModal").style.display = "none"; toast("🛡️ Verified."); };
      });
    });
    $("csModalClose").addEventListener("click", function () { $("csModal").style.display = "none"; });
    $("csWarn").addEventListener("click", function () {
      var f = friend(current);
      if (f && f.needsParent && !f.keyChanged) askParent("A parent approves " + label(f), function (pc) { return M.parentApprove(f.userId, pc); });
    });
    $("csWipe").addEventListener("click", function () {
      if (!confirm("Erase sealed chat from this phone? Your keys, friends and messages here are deleted. This can't be undone.")) return;
      var recall = confirm("Also recall the CAPs you sent that haven't been opened yet?");
      M.wipeDevice({ recallUnopened: recall }).then(function () { toast("🗑️ Sealed chat erased from this phone."); setTimeout(function () { location.reload(); }, 900); });
    });
  }
  function sendText() {
    if (!current) return;
    var inp = $("csText"), txt = inp.value;
    if (!txt.replace(/\s/g, "")) return;
    inp.value = "";
    M.sendText(current, txt, { keepSeconds: +$("csKeep").value }).catch(function (e) { toast(e.message); inp.value = inp.value || txt; });
  }

  function setBrand() {
    var b = $("capBrandSub"); if (!b) return;
    b.textContent = modeLabel === "live" ? "CAP 1.9.0 · Sealed Chat" : modeLabel === "mock" ? "CAP 1.9.0 · Mock test" : "CAP 1.9.0 · Demo";
  }

  /* ---- the redesign's Send sheet: Sealed friends appear here; sending uses CAPMessages.sendCap ---- */
  function friendWhy(f) { return f.keyChanged ? "Safety key changed — sending is paused" : f.needsParent ? "Needs a parent's OK first" : ""; }
  var sendSource = {
    recipients: function () {
      if (!ready || modeLabel === "off") return [];
      return M.listFriends().filter(function (f) { return f.state === "friend"; }).sort(function (a, b) { return (b.lastAt || 0) - (a.lastAt || 0); }).map(function (f) {
        var why = friendWhy(f);
        return { id: "sealed:" + f.userId, kind: "sealed", sealed: true, userId: f.userId, name: label(f), bestHint: !!f.verified, disabled: !!why, why: why, base: "Sealed" };
      });
    },
    note: function () {
      if (modeLabel === "off") return "🔒 Sealed Chat isn't switched on yet, so only the demo Captain and GALA friends show here.";
      if (!ready) return "🔒 Sealed Chat is starting…";
      if (!M.listFriends().some(function (f) { return f.state === "friend"; })) return "🔒 No sealed friends yet — open Friends and add one by CAP code. Sealed CAPs are checked for clothing-on on this phone, then encrypted on this phone.";
      return "";
    }
  };
  (window.CAPSendSources = window.CAPSendSources || []).push(sendSource);

  /* window.CAPSendImpl: sealed recipients → CAPMessages.sendCap (encrypted, clothing-on check fails closed);
     everything else (demo Captain, GALA friends) → the redesign's own demoSend, untouched. */
  function sendImpl(recipients, blob, opts) {
    var sealed = recipients.filter(function (r) { return r.kind === "sealed"; });
    var other = recipients.filter(function (r) { return r.kind !== "sealed"; });
    var demo = (window.CAPSend && window.CAPSend.demoSend) ? window.CAPSend.demoSend : null;
    var pOther = other.length && demo ? demo(other, blob, opts) : Promise.resolve({ ok: true, results: [] });
    var pSealed;
    if (!sealed.length) pSealed = Promise.resolve([]);
    else if (!ready || modeLabel === "off") pSealed = Promise.resolve(sealed.map(function (r) { return { recipient: r, ok: false, error: "Sealed Chat isn't switched on yet, so nothing was sent." }; }));
    else {
      var go = [], res = [];
      sealed.forEach(function (r) {
        var f = friend(r.userId), why = !f ? "Not friends (any more)." : friendWhy(f);
        if (why) res.push({ recipient: r, ok: false, error: why + "." }); else go.push(r);
      });
      pSealed = !go.length ? Promise.resolve(res) :
        M.sendCap(go.map(function (r) { return r.userId; }), blob, { viewSeconds: opts && opts.ttl }).then(function (out) {
          return res.concat(go.map(function (r) {
            var o = out.filter(function (x) { return x.userId === r.userId; })[0] || {};
            return { recipient: r, ok: !!o.ok, error: o.ok ? undefined : (o.error || "Not sent.") };
          }));
        }, function (e) {
          /* clothing-on blocked / couldn't run / no metadata strip → NOTHING was sent (fail closed) */
          return res.concat(go.map(function (r) { return { recipient: r, ok: false, error: (e && e.message) || "Not sent." }; }));
        });
    }
    return Promise.all([pOther, pSealed]).then(function (a) {
      var results = (a[0].results || []).concat(a[1]);
      return { ok: results.length > 0 && results.every(function (x) { return x.ok; }), results: results };
    });
  }
  window.CAPSendImpl = sendImpl;

  /* ---- Inbox sheet: sealed photos + texts waiting for me ---- */
  function incoming() {
    var out = [];
    if (!ready) return out;
    M.listFriends().forEach(function (f) {
      if (f.state !== "friend") return;
      M.thread(f.userId).forEach(function (it) { if (it.dir === "in" && it.status === "new") out.push({ f: f, it: it }); });
    });
    return out.sort(function (a, b) { return b.it.at - a.it.at; });
  }
  window.CAPSealedInbox = { count: function () { try { return incoming().length; } catch (e) { return 0; } } };
  function renderInboxSealed() {
    var sec = $("csInbox"); if (!sec) return;
    var list = incoming(), box = $("csInboxList");
    if (window.CAPBridge && CAPBridge.renderInboxBadge) CAPBridge.renderInboxBadge();
    sec.style.display = list.length ? "block" : "none";
    $("csInboxCount").textContent = String(list.length);
    box.innerHTML = "";
    list.forEach(function (x) {
      var row = el("div", "inbox-item cs-inrow"), meta = el("div", "meta");
      var isPhoto = x.it.kind === "photo";
      meta.appendChild(el("div", "from", (isPhoto ? "📷 Sealed CAP from " : "💬 Sealed text from ") + label(x.f)));
      meta.appendChild(el("div", "sub", (isPhoto ? "Opens once, then it's gone" : "Locked until you open the chat") + " · " + fmt(x.it.at)));
      row.appendChild(meta);
      var b = el("button", "openbtn", isPhoto ? "Open CAP" : "Read"); b.type = "button";
      b.setAttribute("aria-label", (isPhoto ? "Open the sealed CAP from " : "Read the sealed text from ") + label(x.f));
      b.addEventListener("click", function () {
        if (isPhoto && x.it.kind === "photo") { viewPhoto(x.it.id); return; }
        if (window.CAPBridge && CAPBridge.openSheet) CAPBridge.openSheet("chat");
        openThread(x.f.userId);
      });
      row.appendChild(b); box.appendChild(row);
    });
  }

  function start() {
    if (!M || !mount()) return;
    wire();
    var m = location.hash.match(/add=(CAP-[A-Z2-7-]{14})/i);
    M.onMessage(function (ev) {
      if (!ready) return;
      renderHome(); renderInboxSealed();
      if (current) { renderThread(); var sheetOpen = $("sheet") && $("sheet").className === "open"; if (ev.type === "message" && sheetOpen && document.visibilityState === "visible") M.markThreadRead(current); }
      if (ev.type === "status" && ev.error) status("⚠️ " + ev.error); else if (ev.type === "friends") status("");
    });
    setInterval(function () { if (current) renderThread(); }, 1000);
    M.init(CFG).then(function (me) {
      ready = true;
      setMode(me.mode === "mock" ? "MOCK · LOCAL TEST" : "END-TO-END ENCRYPTED", me.mode === "mock" ? "mock" : "");
      modeLabel = me.mode === "mock" ? "mock" : "live"; setBrand();
      renderHome(); renderInboxSealed();
      if (m) { $("csAddInput").value = m[1].toUpperCase(); }
    }, function (e) {
      setMode("NOT SWITCHED ON", "off"); modeLabel = "off"; setBrand();
      status("Sealed chat is built into this version, but its server isn't switched on yet, so nothing can be sent. " + (e && e.message ? "(" + e.message + ")" : ""));
      $("csHome").style.display = "none";
    });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start); else start();
  window.CAPSealedUI = { version: "1.9.0", openThread: function (uid) { openThread(uid); }, ready: function () { return ready; }, mode: function () { return modeLabel; } };
})();

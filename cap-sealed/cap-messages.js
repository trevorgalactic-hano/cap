/* CAP 1.8.0 — cap-messages.js: sealed CAP-to-CAP photos + texts (Certified American Project).
   UI-free core so any CAP screen (1.5.5 Chat panel, the 1.6.0 redesign send
   sheet, …) can drive it. Depends on cap-crypto.js, cap-transport.js,
   cap-clothing-on.js (all first-party).

   PUBLIC API — window.CAPMessages (every call returns a Promise unless noted)
     init({ mode?: "auto"|"mock"|"live", profile?, supabaseUrl, supabaseKey, displayName? }) -> me
     me()                                   -> { userId, handle, fingerprint, mode, alg } (sync)
     listFriends()                          -> [Friend] (sync; cached, refreshed on change)
        Friend = { userId, handle, name, fingerprint, state: "friend"|"incoming"|"outgoing",
                   verified, keyChanged, needsParent, unread, lastAt }
     addFriend(handle, { parentCode? })     -> { status: "requested"|"needs-parent" }
     acceptFriend(userId, { parentCode? })  -> { status: "accepted"|"needs-parent" }
     declineFriend(userId) / removeFriend(userId) / blockFriend(userId)
     safetyNumber(userId) -> "12345 67890 …";  setVerified(userId, bool); parentApprove(userId, familyCode)
     sendText(userId, text, { keepSeconds?, expiresInMs? })                 -> { id }
     sendCap(recipients[], blob|File|canvas, { viewSeconds?, expiresInMs? }) -> [{ userId, ok, id?, error? }]
        Runs: re-encode on canvas (drops EXIF/GPS) -> clothing-on gate (fail-closed) -> seal per recipient -> send.
     thread(userId)        -> [Item] (sync). Item = { id, dir: "in"|"out", kind: "text"|"photo"|"sealed",
                              body?, at, status: "sending"|"sent"|"opened"|"new"|"failed", deleteAt? }
     markThreadRead(userId) -> opens the new TEXTS in that thread (server ciphertext wiped, local timer starts)
     openPhoto(id)          -> { url, viewSeconds, close() } ; ciphertext wiped on open, plaintext kept in memory only
     unsend(id)             -> deletes an unopened sent item from the server
     wipeDevice({ recallUnopened })  -> clears every sealed key, message and friend on this device
     onMessage(fn)          -> fn({ type: "message"|"friends"|"receipt"|"expired"|"status", userId? }) (sync)
     setParentGate({ isUnder18(): bool, verifyCode(code): bool, hasCode(): bool })  (sync)
   Storage: IndexedDB "capSealedV1" (private keys as non-extractable CryptoKeys,
   friend pins, local text copies with delete times). Decrypted photos are never stored. */
(function (root) {
  "use strict";
  var C = root.CAPCrypto, T = root.CAPTransport, G = root.CAPClothingOn;
  var VERSION = "1.8.0";
  var DAY = 864e5;
  var DEFAULT_EXPIRES = DAY;              /* unopened ciphertext lives at most 24h; server-enforced max 24h (CAP 2.0.1) */
  var INTRO_EXPIRES = 30 * DAY;
  var MAX_PHOTO_EDGE = 1280;
  var transport = null, identity = null, myId = null, mode = "", db = null, dbName = "capSealedV1";
  var friends = {};          /* userId -> local pin record { name, handle, fp, bundle, verified, parentOk, keyChanged } */
  var local = {};            /* id -> persisted item (texts + photo placeholders) */
  var pendingText = {};      /* id -> decrypted, not yet viewed text (memory only) */
  var photoCache = {};       /* id -> { bytes, meta } decrypted photo (memory only) */
  var remote = [];           /* latest metadata rows from transport */
  var linkRows = [];
  var friendList = [];
  var listeners = [];
  var displayName = "";
  var parentGate = {
    isUnder18: function () { var b = root.CAPBridge; return !!(b && b.getPaState && b.getPaState().under18); },
    hasCode: function () { var b = root.CAPBridge; return !!(b && b.getPaState && b.getPaState().codeHash); },
    verifyCode: function (code) {
      var b = root.CAPBridge; if (!b || !b.getPaState || !b.paHash) return false;
      var h = b.getPaState().codeHash; return !!h && b.paHash(String(code || "")) === h;
    }
  };

  /* ---------- tiny IndexedDB kv ---------- */
  function idbOpen(name) {
    return new Promise(function (res, rej) {
      var rq = indexedDB.open(name, 1);
      rq.onupgradeneeded = function () { rq.result.createObjectStore("kv"); };
      rq.onsuccess = function () { res(rq.result); };
      rq.onerror = function () { rej(rq.error); };
    });
  }
  function kvGet(k) { return new Promise(function (res, rej) { var r = db.transaction("kv").objectStore("kv").get(k); r.onsuccess = function () { res(r.result); }; r.onerror = function () { rej(r.error); }; }); }
  function kvSet(k, v) { return new Promise(function (res, rej) { var tx = db.transaction("kv", "readwrite"); tx.objectStore("kv").put(v, k); tx.oncomplete = function () { res(); }; tx.onerror = function () { rej(tx.error); }; }); }
  function kvClear() { return new Promise(function (res, rej) { var tx = db.transaction("kv", "readwrite"); tx.objectStore("kv").clear(); tx.oncomplete = function () { res(); }; tx.onerror = function () { rej(tx.error); }; }); }
  var saveTimer = null;
  function persist() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(function () { kvSet("friends", friends); kvSet("local", local); }, 50);
  }

  function emit(ev) { listeners.forEach(function (f) { try { f(ev); } catch (e) { /* listener error */ } }); }
  function now() { return Date.now(); }
  function ms(v) { return typeof v === "number" ? v : Date.parse(v); }

  /* ---------- init ---------- */
  function pickMode(opt) {
    var q = new URLSearchParams(root.location.search);
    var localHost = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(root.location.hostname);
    var m = opt.mode || "auto";
    if (m === "auto") m = (localHost && q.get("capmock") === "1") ? "mock" : "live";
    if (m === "mock" && !localHost) m = "live";   /* the mock never runs on the real site */
    return m;
  }
  function init(opt) {
    opt = opt || {};
    mode = pickMode(opt);
    var q = new URLSearchParams(root.location.search);
    var profile = mode === "mock" ? (opt.profile || q.get("capdev") || "A").replace(/[^A-Za-z0-9]/g, "").slice(0, 12) : "";
    dbName = "capSealedV1" + (profile ? ":" + profile : "");
    displayName = opt.displayName || (mode === "mock" && q.get("capname")) || (root.CAPNameDoor && root.CAPNameDoor.name()) || "Capper";
    transport = mode === "mock" ? new T.MockTransport(profile) : new T.SupabaseTransport(opt.supabaseUrl, opt.supabaseKey);
    return idbOpen(dbName).then(function (d) {
      db = d;
      return Promise.all([kvGet("identity"), kvGet("friends"), kvGet("local")]);
    }).then(function (r) {
      friends = r[1] || {}; local = r[2] || {};
      if (r[0]) return r[0];
      return C.createIdentity().then(function (id) { return kvSet("identity", id).then(function () { return id; }); });
    }).then(function (id) {
      identity = id;
      return transport.start();
    }).then(function (uid) {
      myId = uid;
      return transport.register(identity.handle, identity.bundle);
    }).then(function () {
      transport.onChange(function () { refresh(); });
      setInterval(sweep, 1000);
      return refresh();
    }).then(function () { return me(); });
  }
  function me() { return identity ? { userId: myId, handle: identity.handle, fingerprint: identity.fingerprint, mode: mode, alg: identity.bundle.alg, name: displayName } : null; }

  /* ---------- refresh from transport ---------- */
  var refreshing = null, again = false;
  function refresh() {
    if (refreshing) { again = true; return refreshing; }
    refreshing = Promise.all([transport.links(), transport.messages()]).then(function (r) {
      linkRows = r[0] || []; remote = r[1] || [];
      var ids = linkRows.map(function (l) { return l.requester === myId ? l.addressee : l.requester; });
      return transport.devices(ids);
    }).then(function (devs) {
      var byId = {};
      (devs || []).forEach(function (d) { byId[d.user_id] = d; });
      return Promise.all(linkRows.map(function (l) { return syncLink(l, byId[l.requester === myId ? l.addressee : l.requester]); }));
    }).then(function () {
      return syncMessages();
    }).then(function () {
      rebuildFriendList();
      emit({ type: "friends" });
    }).catch(function (e) {
      emit({ type: "status", error: String(e && e.message || e) });
    }).then(function () {
      refreshing = null;
      if (again) { again = false; return refresh(); }
    });
    return refreshing;
  }
  function syncLink(l, dev) {
    var other = l.requester === myId ? l.addressee : l.requester;
    if (!dev) return Promise.resolve();
    return C.describe(dev.bundle).then(function (d) {
      var f = friends[other];
      if (!f) { f = friends[other] = { name: "", handle: d.handle, fp: d.fingerprint, bundle: dev.bundle, verified: false, parentOk: false, keyChanged: false }; persist(); }
      else if (f.fp !== d.fingerprint) { f.keyChanged = true; persist(); }   /* never silently accept a new key */
      f.handle = f.handle || d.handle;
      var sealedIntro = l.requester === myId ? l.intro_resp : l.intro_req;
      if (!f.name && sealedIntro && !f.keyChanged) {
        var env; try { env = JSON.parse(sealedIntro); } catch (e) { return; }
        return C.open({ envelope: env, myId: myId, identity: identity, senderBundle: f.bundle }).then(function (o) {
          if (o.meta && o.meta.t === "intro") { f.name = String(o.meta.name || "").slice(0, 40); persist(); }
        }, function () { /* unreadable intro: show the handle only */ });
      }
    });
  }
  function linkWith(uid) {
    return linkRows.filter(function (l) { return (l.requester === myId && l.addressee === uid) || (l.addressee === myId && l.requester === uid); })[0];
  }
  function syncMessages() {
    var jobs = [];
    var seen = {};
    remote.forEach(function (m) {
      seen[m.id] = true;
      if (m.sender === myId) {
        var it = local[m.id];
        if (it && m.opened_at && it.status !== "opened") {
          it.status = "opened"; it.openedAt = ms(m.opened_at);
          if (it.kind === "text") it.deleteAt = it.openedAt + (it.keepSeconds || 60) * 1000;
          else it.deleteAt = it.openedAt + 60000;   /* the "opened" receipt line stays a minute */
          persist(); emit({ type: "receipt", userId: m.recipient });
        }
        return;
      }
      if (m.recipient !== myId || m.opened_at || !m.sealed) return;
      if (local[m.id] || pendingText[m.id] || photoCache[m.id]) return;
      var f = friends[m.sender];
      if (!f || f.keyChanged) return;
      jobs.push(transport.fetch(m.id).then(function (raw) {
        if (!raw) return;
        return C.open({ envelope: JSON.parse(raw), myId: myId, identity: identity, senderBundle: f.bundle }).then(function (o) {
          if (o.header.id !== m.id) throw new Error("id mismatch");
          if (o.meta.t === "text") pendingText[m.id] = { id: m.id, peer: m.sender, body: String(o.meta.body || ""), at: o.meta.sentAt || ms(m.created_at), keepSeconds: clampKeep(o.meta.keepSeconds) };
          else if (o.meta.t === "photo") photoCache[m.id] = { peer: m.sender, at: o.meta.sentAt || ms(m.created_at), meta: o.meta, bytes: o.body };
          emit({ type: "message", userId: m.sender });
        });
      }).catch(function () { /* undecryptable: leave sealed; it expires server-side */ }));
    });
    /* sent items the server no longer has (expired / deleted) */
    Object.keys(local).forEach(function (id) {
      var it = local[id];
      if (it.dir === "out" && it.status === "sent" && !seen[id]) { it.status = "expired"; it.deleteAt = now() + 30000; persist(); }
    });
    return Promise.all(jobs);
  }
  function clampKeep(s) { s = +s || 60; return Math.max(5, Math.min(s, DAY / 1000)); }

  function rebuildFriendList() {
    friendList = linkRows.map(function (l) {
      var other = l.requester === myId ? l.addressee : l.requester;
      var f = friends[other] || {};
      var st = l.state === "accepted" ? "friend" : (l.requester === myId ? "outgoing" : "incoming");
      var unread = 0, lastAt = ms(l.created_at) || 0;
      Object.keys(pendingText).forEach(function (k) { if (pendingText[k].peer === other) { unread++; lastAt = Math.max(lastAt, pendingText[k].at); } });
      Object.keys(photoCache).forEach(function (k) { if (photoCache[k].peer === other && !photoCache[k].opened) { unread++; lastAt = Math.max(lastAt, photoCache[k].at); } });
      Object.keys(local).forEach(function (k) { if (local[k].peer === other) lastAt = Math.max(lastAt, local[k].at); });
      return { userId: other, linkId: l.id, handle: f.handle || "", name: f.name || "", fingerprint: f.fp || "", state: st,
        verified: !!f.verified, keyChanged: !!f.keyChanged, needsParent: parentGate.isUnder18() && !f.parentOk, unread: unread, lastAt: lastAt };
    }).sort(function (a, b) { return b.lastAt - a.lastAt; });
  }
  function listFriends() { return friendList.slice(); }

  /* ---------- friends ---------- */
  function parentCheck(uid, opts) {
    if (!parentGate.isUnder18()) return { ok: true };
    var f = friends[uid];
    if (f && f.parentOk) return { ok: true };
    if (!parentGate.hasCode()) return { ok: false, why: "no-code" };
    if (opts && opts.parentCode && parentGate.verifyCode(opts.parentCode)) { if (f) { f.parentOk = true; persist(); } return { ok: true, fresh: true }; }
    return { ok: false, why: opts && opts.parentCode ? "wrong-code" : "needs-code" };
  }
  function sealIntro(uid, bundle) {
    return C.seal({ identity: identity, senderId: myId, recipients: [{ id: uid, bundle: bundle }], meta: { t: "intro", name: displayName, sentAt: now() }, expiresAt: now() + INTRO_EXPIRES })
      .then(function (env) { return JSON.stringify(env); });
  }
  function addFriend(handle, opts) {
    var h = C.normalizeHandle(handle);
    if (!h) return Promise.reject(new Error("That doesn't look like a CAP code (CAP-XXXX-XXXX-XXXX)."));
    if (h === identity.handle) return Promise.reject(new Error("That's your own CAP code."));
    return transport.lookup(h).then(function (row) {
      if (!row) throw new Error("No Capper has that code yet.");
      return C.describe(row.bundle).then(function (d) {
        if (d.handle !== h) throw new Error("The server returned a key that doesn't match that code. Not added.");
        if (!friends[row.user_id]) friends[row.user_id] = { name: "", handle: h, fp: d.fingerprint, bundle: row.bundle, verified: false, parentOk: false, keyChanged: false };
        var pc = parentCheck(row.user_id, opts);
        if (!pc.ok) { persist(); return { status: "needs-parent", why: pc.why, userId: row.user_id }; }
        return sealIntro(row.user_id, row.bundle).then(function (intro) {
          return transport.requestLink(row.user_id, intro);
        }).then(function () { persist(); return refresh(); }).then(function () { return { status: "requested", userId: row.user_id }; });
      });
    });
  }
  function acceptFriend(uid, opts) {
    var l = linkWith(uid), f = friends[uid];
    if (!l || l.state !== "pending" || l.addressee !== myId || !f) return Promise.reject(new Error("Request not found."));
    if (f.keyChanged) return Promise.reject(new Error("This Capper's key changed. Not accepted."));
    var pc = parentCheck(uid, opts);
    if (!pc.ok) return Promise.resolve({ status: "needs-parent", why: pc.why });
    return sealIntro(uid, f.bundle).then(function (intro) { return transport.acceptLink(l.id, intro); })
      .then(refresh).then(function () { return { status: "accepted" }; });
  }
  function dropLocal(uid) {
    Object.keys(local).forEach(function (k) { if (local[k].peer === uid) delete local[k]; });
    Object.keys(pendingText).forEach(function (k) { if (pendingText[k].peer === uid) delete pendingText[k]; });
    Object.keys(photoCache).forEach(function (k) { if (photoCache[k].peer === uid) delete photoCache[k]; });
    delete friends[uid]; persist();
  }
  function removeFriend(uid) {
    var l = linkWith(uid);
    return (l ? transport.removeLink(l.id) : Promise.resolve()).then(function () { dropLocal(uid); return refresh(); });
  }
  function declineFriend(uid) { return removeFriend(uid); }
  function blockFriend(uid) { return transport.block(uid).then(function () { return removeFriend(uid); }); }
  function safetyNumber(uid) {
    var f = friends[uid];
    if (!f) return Promise.reject(new Error("Unknown Capper."));
    return C.safetyNumber(identity.bundle, f.bundle);
  }
  function parentApprove(uid, code) {
    var f = friends[uid];
    if (!f) return Promise.reject(new Error("Unknown Capper."));
    if (!parentGate.hasCode()) return Promise.reject(new Error("A parent sets the family code first in Captain & Control → Parent Approval."));
    if (!parentGate.verifyCode(code)) return Promise.reject(new Error("That code doesn't match — a parent enters the family code."));
    f.parentOk = true; persist(); rebuildFriendList(); emit({ type: "friends" });
    return Promise.resolve(true);
  }
  function setVerified(uid, v) { if (friends[uid]) { friends[uid].verified = !!v; persist(); rebuildFriendList(); emit({ type: "friends" }); } }

  /* ---------- sending ---------- */
  function sendable(uid) {
    var l = linkWith(uid), f = friends[uid];
    if (!l || l.state !== "accepted" || !f) throw new Error("You can only send to friends who approved you.");
    if (f.keyChanged) throw new Error("This Capper's safety key changed — sending is paused for your protection.");
    if (parentGate.isUnder18() && !f.parentOk) throw new Error("Under 18: a parent approves this friend first (family code).");
    return f;
  }
  function expiryFrom(opts) {
    var e = (opts && +opts.expiresInMs) || DEFAULT_EXPIRES;
    return now() + Math.max(60000, Math.min(e, T.MAX_TTL_MS));
  }
  function sendText(uid, text, opts) {
    text = String(text || "").replace(/^\s+|\s+$/g, "").slice(0, 2000);
    if (!text) return Promise.reject(new Error("Type a message first."));
    var f;
    try { f = sendable(uid); } catch (e) { return Promise.reject(e); }
    var keep = clampKeep(opts && opts.keepSeconds);
    var id = C.uuid(), exp = expiryFrom(opts);
    local[id] = { id: id, peer: uid, dir: "out", kind: "text", body: text, at: now(), status: "sending", keepSeconds: keep, deleteAt: exp };
    persist(); emit({ type: "message", userId: uid });
    return C.seal({ id: id, identity: identity, senderId: myId, recipients: [{ id: uid, bundle: f.bundle }], meta: { t: "text", body: text, keepSeconds: keep, sentAt: now() }, expiresAt: exp })
      .then(function (env) { return transport.send({ id: id, recipient: uid, envelope: JSON.stringify(env), expires_at: exp }); })
      .then(function () { local[id].status = "sent"; persist(); emit({ type: "message", userId: uid }); return { id: id }; },
        function (e) { local[id].status = "failed"; local[id].deleteAt = now() + 60000; persist(); emit({ type: "message", userId: uid }); throw e; });
  }

  /* Photo pipeline: draw to a fresh canvas (this drops EXIF/GPS/maker notes),
     run the clothing-on gate on exactly those pixels, then JPEG-encode. */
  function toCanvas(src) {
    function fit(w, h) { var s = Math.min(1, MAX_PHOTO_EDGE / Math.max(w, h)); return [Math.max(1, Math.round(w * s)), Math.max(1, Math.round(h * s))]; }
    function draw(img, w, h) {
      var d = fit(w, h), c = document.createElement("canvas");
      c.width = d[0]; c.height = d[1];
      var g = c.getContext("2d"); g.fillStyle = "#000"; g.fillRect(0, 0, c.width, c.height);
      g.drawImage(img, 0, 0, c.width, c.height);
      return c;
    }
    if (src && src.getContext) return Promise.resolve(draw(src, src.width, src.height));
    if (root.createImageBitmap && src instanceof Blob) {
      return createImageBitmap(src, { imageOrientation: "from-image" }).then(function (bm) { var c = draw(bm, bm.width, bm.height); if (bm.close) bm.close(); return c; }, function () { return viaImg(src); });
    }
    return viaImg(src);
    function viaImg(blob) {
      return new Promise(function (res, rej) {
        var url = URL.createObjectURL(blob), im = new Image();
        im.onload = function () { URL.revokeObjectURL(url); res(draw(im, im.naturalWidth, im.naturalHeight)); };
        im.onerror = function () { URL.revokeObjectURL(url); rej(new Error("That file could not be read as a photo.")); };
        im.src = url;
      });
    }
  }
  function canvasJpeg(c) {
    return new Promise(function (res, rej) {
      c.toBlob(function (b) { if (!b) return rej(new Error("Could not encode the photo.")); b.arrayBuffer().then(function (a) { res(new Uint8Array(a)); }, rej); }, "image/jpeg", 0.85);
    });
  }
  /* Defense in depth: refuse to send a JPEG that still carries an EXIF/XMP APP1 block. */
  function hasMetadata(b) {
    if (b[0] !== 0xFF || b[1] !== 0xD8) return true;
    var i = 2;
    while (i + 4 < b.length && b[i] === 0xFF) {
      var mk = b[i + 1], len = (b[i + 2] << 8) | b[i + 3];
      if (mk === 0xDA) break;                       /* start of scan: no more headers */
      if (mk === 0xE1) return true;                 /* APP1 = Exif / XMP (GPS lives here) */
      i += 2 + len;
    }
    return false;
  }
  function sendCap(recipients, src, opts) {
    opts = opts || {};
    recipients = (recipients || []).slice(0, 16);
    if (!recipients.length) return Promise.reject(new Error("Pick at least one friend."));
    var bundles;
    try { bundles = recipients.map(function (uid) { return { uid: uid, f: sendable(uid) }; }); } catch (e) { return Promise.reject(e); }
    var view = Math.max(1, Math.min(+opts.viewSeconds || 10, 30));
    var canvas;
    return toCanvas(src).then(function (c) {
      canvas = c;
      return G.check(canvas);
    }).then(function (verdict) {
      if (!verdict.ok) {
        var err = new Error(verdict.reason === "blocked" ? G.MESSAGE : "The clothing-on check couldn't run on this device, so the photo was not sent (CAP fails closed). Try again in a moment.");
        err.code = verdict.reason === "blocked" ? "clothing-on-blocked" : "clothing-on-unavailable";
        throw err;
      }
      return canvasJpeg(canvas);
    }).then(function (jpeg) {
      if (hasMetadata(jpeg)) throw new Error("Photo metadata could not be removed — not sent.");
      var exp = expiryFrom(opts);
      return Promise.all(bundles.map(function (r) {
        var id = C.uuid();
        local[id] = { id: id, peer: r.uid, dir: "out", kind: "photo", at: now(), status: "sending", deleteAt: exp };
        emit({ type: "message", userId: r.uid });
        return C.seal({ id: id, identity: identity, senderId: myId, recipients: [{ id: r.uid, bundle: r.f.bundle }], meta: { t: "photo", mime: "image/jpeg", view: view, w: canvas.width, h: canvas.height, sentAt: now() }, body: jpeg, expiresAt: exp })
          .then(function (env) { return transport.send({ id: id, recipient: r.uid, envelope: JSON.stringify(env), expires_at: exp }); })
          .then(function () { local[id].status = "sent"; persist(); emit({ type: "message", userId: r.uid }); return { userId: r.uid, ok: true, id: id }; },
            function (e) { local[id].status = "failed"; local[id].deleteAt = now() + 60000; persist(); emit({ type: "message", userId: r.uid }); return { userId: r.uid, ok: false, error: String(e.message || e) }; });
      }));
    }).then(function (res) {
      canvas.width = canvas.height = 0;   /* drop the pixels */
      return res;
    });
  }

  /* ---------- reading ---------- */
  function thread(uid) {
    var items = [];
    Object.keys(local).forEach(function (k) { var it = local[k]; if (it.peer === uid) items.push({ id: it.id, dir: it.dir, kind: it.kind, body: it.body, at: it.at, status: it.status, deleteAt: it.deleteAt }); });
    Object.keys(pendingText).forEach(function (k) { var p = pendingText[k]; if (p.peer === uid) items.push({ id: p.id, dir: "in", kind: "text", body: p.body, at: p.at, status: "new" }); });
    Object.keys(photoCache).forEach(function (k) { var p = photoCache[k]; if (p.peer === uid && !p.opened) items.push({ id: k, dir: "in", kind: "photo", at: p.at, status: "new" }); });
    remote.forEach(function (m) {   /* still sealed / not yet decrypted */
      if (m.sender === uid && m.recipient === myId && m.sealed && !m.opened_at && !local[m.id] && !pendingText[m.id] && !photoCache[m.id]) items.push({ id: m.id, dir: "in", kind: "sealed", at: ms(m.created_at), status: "new" });
    });
    return items.sort(function (a, b) { return a.at - b.at; });
  }
  function markThreadRead(uid) {
    var ids = Object.keys(pendingText).filter(function (k) { return pendingText[k].peer === uid; });
    return Promise.all(ids.map(function (id) {
      var p = pendingText[id];
      local[id] = { id: id, peer: uid, dir: "in", kind: "text", body: p.body, at: p.at, status: "opened", openedAt: now(), deleteAt: now() + p.keepSeconds * 1000 };
      delete pendingText[id];
      return transport.markOpened(id).catch(function () { /* cron still deletes it at expiry */ });
    })).then(function () { persist(); if (ids.length) { rebuildFriendList(); emit({ type: "message", userId: uid }); } });
  }
  function openPhoto(id) {
    var p = photoCache[id];
    if (!p) return Promise.reject(new Error("This CAP is gone."));
    p.opened = true;
    var url = URL.createObjectURL(new Blob([p.bytes], { type: "image/jpeg" }));
    var view = Math.max(1, Math.min(+p.meta.view || 10, 30));
    return transport.markOpened(id).catch(function () { /* cron still deletes it */ }).then(function () {
      rebuildFriendList(); emit({ type: "message", userId: p.peer });
      return {
        url: url, viewSeconds: view, from: p.peer,
        close: function () {
          URL.revokeObjectURL(url);
          if (p.bytes && p.bytes.fill) p.bytes.fill(0);
          delete photoCache[id];
          rebuildFriendList(); emit({ type: "message", userId: p.peer });
        }
      };
    });
  }
  function unsend(id) {
    var it = local[id];
    if (!it || it.dir !== "out" || it.status === "opened") return Promise.reject(new Error("Only unopened sent CAPs can be unsent."));
    return transport.remove(id).then(function () { delete local[id]; persist(); emit({ type: "message", userId: it.peer }); return refresh(); });
  }
  function sweep() {
    var t = now(), changed = {};
    Object.keys(local).forEach(function (k) { var it = local[k]; if (it.deleteAt && it.deleteAt <= t) { changed[it.peer] = true; delete local[k]; } });
    var peers = Object.keys(changed);
    if (peers.length) { persist(); rebuildFriendList(); peers.forEach(function (p) { emit({ type: "expired", userId: p }); }); }
  }
  function wipeDevice(opts) {
    var outs = Object.keys(local).filter(function (k) { return local[k].dir === "out" && local[k].status === "sent"; });
    var recall = opts && opts.recallUnopened ? Promise.all(outs.map(function (id) { return transport.remove(id).catch(function () {}); })) : Promise.resolve();
    return recall.then(function () { return transport.forgetMe().catch(function () {}); }).then(function () {
      friends = {}; local = {}; pendingText = {}; photoCache = {}; remote = []; linkRows = []; friendList = []; identity = null;
      return kvClear();
    }).then(function () { emit({ type: "friends" }); return true; });
  }

  root.CAPMessages = {
    version: VERSION, init: init, me: me, listFriends: listFriends, refresh: refresh,
    addFriend: addFriend, acceptFriend: acceptFriend, declineFriend: declineFriend, removeFriend: removeFriend, blockFriend: blockFriend,
    safetyNumber: safetyNumber, setVerified: setVerified, parentApprove: parentApprove,
    sendText: sendText, sendCap: sendCap, thread: thread, markThreadRead: markThreadRead, openPhoto: openPhoto, unsend: unsend,
    wipeDevice: wipeDevice,
    onMessage: function (f) { listeners.push(f); },
    setParentGate: function (g) { parentGate = g; },
    friendName: function (uid) { var f = friends[uid]; return f ? (f.name || f.handle) : ""; },
    _hasMetadata: hasMetadata
  };
})(typeof self !== "undefined" ? self : this);

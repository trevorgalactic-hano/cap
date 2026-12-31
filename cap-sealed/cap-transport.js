/* CAP 1.8.0 — cap-transport.js: sealed transport (Certified American Project).
   Two interchangeable transports with the same async interface:
   - MockTransport: NO backend. A pretend "server" kept in this browser's
     localStorage and announced over BroadcastChannel, so two tabs on one
     machine (?capmock=1&capdev=A / B, localhost only) can talk. It enforces
     the same rules as the RLS policies in the 1.8.0 migration. Testing only.
   - SupabaseTransport: tables cap_devices / cap_links / cap_blocks / cap_messages
     (supabase/migrations/20261203_cap_sealed_1_8_0.sql — NOT applied; Muse
     applies). Uses its OWN auth storage key and an anonymous session, so the
     sealed identity is not tied to a GALA account. Only ciphertext envelopes
     and routing ids ever leave the device.
   Interface (all return Promises): start() -> userId, register(handle, bundle),
   lookup(handle), devices(ids), links(), requestLink(userId, sealedIntro),
   acceptLink(linkId, sealedIntro), removeLink(linkId), block(userId),
   send({id, recipient, envelope, expires_at}), messages() (metadata only),
   fetch(id) -> envelope|null, markOpened(id), remove(id), forgetMe();
   onChange(fn) for change nudges. */
(function (root) {
  "use strict";
  var OPEN_RECEIPT_KEEP_MS = 24 * 3600 * 1000;   /* opened receipt row (no ciphertext) kept 24h — matches cron */
  var MAX_TTL_MS = 24 * 3600 * 1000;   /* CAP 2.0.1: server (2.0.1 E4) rejects expiry beyond 24 hours */
  function now() { return Date.now(); }
  function iso(t) { return new Date(t).toISOString(); }
  function ms(v) { return typeof v === "number" ? v : Date.parse(v); }
  function uuid() { return root.CAPCrypto.uuid(); }

  /* ------------------------------ Mock ------------------------------ */
  function MockTransport(profile) {
    this.mode = "mock";
    this.profile = profile || "A";
    this.key = "capMockServerV1";
    this.uidKey = "capSealedMockUid:" + this.profile;
    this.listeners = [];
    var self = this;
    try { this.bc = new BroadcastChannel("cap-mock-server"); this.bc.onmessage = function () { self._emit(); }; } catch (e) { this.bc = null; }
    root.addEventListener("storage", function (e) { if (e.key === self.key) self._emit(); });
    setInterval(function () { self._emit(); }, 5000);   /* lets TTL sweeps show up */
  }
  var M = MockTransport.prototype;
  M._db = function () {
    var d = null;
    try { d = JSON.parse(localStorage.getItem(this.key)); } catch (e) { d = null; }
    d = d || { devices: [], links: [], blocks: [], messages: [] };
    var t = now();
    d.messages = d.messages.filter(function (m) { return ms(m.expires_at) > t && !(m.opened_at && ms(m.opened_at) + OPEN_RECEIPT_KEEP_MS < t); });
    return d;
  };
  M._save = function (d) {
    localStorage.setItem(this.key, JSON.stringify(d));
    if (this.bc) this.bc.postMessage({ t: "change" });
    this._emit();
  };
  M._emit = function () { this.listeners.forEach(function (f) { try { f(); } catch (e) { /* listener error */ } }); };
  M.onChange = function (f) { this.listeners.push(f); };
  M.start = function () {
    var uid = localStorage.getItem(this.uidKey);
    if (!uid) { uid = "mock-" + uuid(); localStorage.setItem(this.uidKey, uid); }
    this.uid = uid;
    return Promise.resolve(uid);
  };
  function pair(l, a, b) { return (l.requester === a && l.addressee === b) || (l.requester === b && l.addressee === a); }
  M.register = function (handle, bundle) {
    var d = this._db(), me = this.uid;
    if (!d.devices.some(function (x) { return x.user_id === me; })) { d.devices.push({ user_id: me, handle: handle, bundle: bundle, created_at: iso(now()) }); this._save(d); }
    return Promise.resolve(true);
  };
  M.lookup = function (handle) {
    var r = this._db().devices.filter(function (x) { return x.handle === handle; })[0];
    return Promise.resolve(r ? { user_id: r.user_id, handle: r.handle, bundle: r.bundle } : null);
  };
  M.devices = function (ids) {
    var d = this._db(), me = this.uid;
    return Promise.resolve(d.devices.filter(function (x) {
      return ids.indexOf(x.user_id) >= 0 && (x.user_id === me || d.links.some(function (l) { return pair(l, me, x.user_id); }));
    }).map(function (x) { return { user_id: x.user_id, handle: x.handle, bundle: x.bundle }; }));
  };
  M.links = function () {
    var me = this.uid;
    return Promise.resolve(this._db().links.filter(function (l) { return l.requester === me || l.addressee === me; }));
  };
  M.requestLink = function (addressee, intro) {
    var d = this._db(), me = this.uid;
    if (addressee === me) return Promise.reject(new Error("That is your own CAP code."));
    if (d.blocks.some(function (b) { return (b.blocker === addressee && b.blocked === me) || (b.blocker === me && b.blocked === addressee); })) return Promise.reject(new Error("This request can't be sent."));
    if (d.links.some(function (l) { return pair(l, me, addressee); })) return Promise.reject(new Error("You already have a request or friendship with this Capper."));
    d.links.push({ id: uuid(), requester: me, addressee: addressee, state: "pending", intro_req: intro, intro_resp: null, created_at: iso(now()) });
    this._save(d); return Promise.resolve(true);
  };
  M.acceptLink = function (id, intro) {
    var d = this._db(), me = this.uid;
    var l = d.links.filter(function (x) { return x.id === id && x.addressee === me && x.state === "pending"; })[0];
    if (!l) return Promise.reject(new Error("Request not found."));
    l.state = "accepted"; l.intro_resp = intro; this._save(d); return Promise.resolve(true);
  };
  M.removeLink = function (id) {
    var d = this._db(), me = this.uid, gone = null;
    d.links = d.links.filter(function (l) { var hit = l.id === id && (l.requester === me || l.addressee === me); if (hit) gone = l; return !hit; });
    if (gone) d.messages = d.messages.filter(function (m) { return !((m.sender === gone.requester && m.recipient === gone.addressee) || (m.sender === gone.addressee && m.recipient === gone.requester)); });
    this._save(d); return Promise.resolve(true);
  };
  M.block = function (userId) {
    var d = this._db(); d.blocks.push({ blocker: this.uid, blocked: userId, created_at: iso(now()) });
    this._save(d); return Promise.resolve(true);
  };
  M.send = function (row) {
    var d = this._db(), me = this.uid;
    if (!d.links.some(function (l) { return l.state === "accepted" && pair(l, me, row.recipient); })) return Promise.reject(new Error("Not friends yet — both Cappers must approve first."));
    var exp = ms(row.expires_at);
    if (!(exp > now()) || exp > now() + MAX_TTL_MS + 60000) return Promise.reject(new Error("Bad expiry."));
    if (typeof row.envelope !== "string" || row.envelope.length > 3000000) return Promise.reject(new Error("Too large."));
    if (d.messages.some(function (m) { return m.id === row.id; })) return Promise.reject(new Error("Duplicate."));
    d.messages.push({ id: row.id, sender: me, recipient: row.recipient, envelope: row.envelope, created_at: iso(now()), expires_at: iso(exp), opened_at: null });
    try { this._save(d); } catch (e) { return Promise.reject(new Error("Mock server full (browser storage quota).")); }
    return Promise.resolve(true);
  };
  function metaRow(m) { return { id: m.id, sender: m.sender, recipient: m.recipient, created_at: m.created_at, expires_at: m.expires_at, opened_at: m.opened_at, sealed: m.envelope != null }; }
  M.messages = function () {
    var me = this.uid;
    return Promise.resolve(this._db().messages.filter(function (m) { return m.sender === me || m.recipient === me; }).map(metaRow));
  };
  M.fetch = function (id) {
    var me = this.uid;
    var m = this._db().messages.filter(function (x) { return x.id === id && (x.recipient === me || x.sender === me); })[0];
    return Promise.resolve(m ? m.envelope : null);
  };
  M.markOpened = function (id) {
    var d = this._db(), me = this.uid;
    var m = d.messages.filter(function (x) { return x.id === id && x.recipient === me && !x.opened_at; })[0];
    if (m) { m.envelope = null; m.opened_at = iso(now()); this._save(d); }
    return Promise.resolve(!!m);
  };
  M.remove = function (id) {
    var d = this._db(), me = this.uid;
    d.messages = d.messages.filter(function (m) { return !(m.id === id && (m.sender === me || m.recipient === me)); });
    this._save(d); return Promise.resolve(true);
  };
  M.forgetMe = function () {
    var d = this._db(), me = this.uid;
    d.devices = d.devices.filter(function (x) { return x.user_id !== me; });
    d.links = d.links.filter(function (l) { return l.requester !== me && l.addressee !== me; });
    d.messages = d.messages.filter(function (m) { return m.sender !== me && m.recipient !== me; });
    d.blocks = d.blocks.filter(function (b) { return b.blocker !== me; });
    this._save(d); localStorage.removeItem(this.uidKey); return Promise.resolve(true);
  };

  /* ---------------------------- Supabase ---------------------------- */
  function SupabaseTransport(url, key) {
    this.mode = "live"; this.url = url; this.key = key;
    this.listeners = []; this.sb = null; this.uid = null; this.chan = null; this.poll = null;
  }
  var S = SupabaseTransport.prototype;
  function chk(r) { if (r && r.error) throw new Error(r.error.message || "server error"); return r ? r.data : null; }
  S.onChange = M.onChange;
  S._emit = M._emit;
  S.start = function () {
    var self = this;
    if (!root.supabase || !root.supabase.createClient) return Promise.reject(new Error("Sealed chat needs the CAP server library — check your connection."));
    /* Separate storage key: never shares the GALA / Fairy Instant Messenger session. */
    this.sb = root.supabase.createClient(this.url, this.key, { auth: { storageKey: "capSealedAuthV1", persistSession: true, autoRefreshToken: true, detectSessionInUrl: false } });
    return this.sb.auth.getSession().then(function (r) {
      var s = r && r.data && r.data.session;
      if (s) return s;
      /* CAP 2.0.0 PRO (Dec 3, 2026): anonymous sign-ins stay OFF until Muse's RLS audit is reviewed
         (CAP Privacy & Safety). With the switch off, no anonymous sign-up request is sent at all, so
         the page makes no failing request; Sealed Chat shows "NOT SWITCHED ON". The localhost mock
         (?capmock=1) never uses this transport. */
      if (!(root.CAP_SEALED_CONFIG && root.CAP_SEALED_CONFIG.anonymousSignIns === true)) {
        return Promise.reject(new Error("Anonymous sign-ins are switched off for CAP until the server rules are reviewed."));
      }
      return self.sb.auth.signInAnonymously().then(function (a) {
        if (a.error) throw new Error("The CAP sealed server isn't switched on yet (" + a.error.message + ").");
        return a.data.session;
      });
    }).then(function (s) { self.uid = s.user.id; self._subscribe(); return self.uid; });
  };
  S._subscribe = function () {
    var self = this, uid = this.uid, kick = function () { self._emit(); };
    /* Realtime only nudges a refetch; ciphertext is never read from event payloads. */
    this.chan = this.sb.channel("cap-sealed-" + uid)
      .on("postgres_changes", { event: "*", schema: "public", table: "cap_messages", filter: "recipient=eq." + uid }, kick)
      .on("postgres_changes", { event: "*", schema: "public", table: "cap_messages", filter: "sender=eq." + uid }, kick)
      .on("postgres_changes", { event: "*", schema: "public", table: "cap_links", filter: "addressee=eq." + uid }, kick)
      .on("postgres_changes", { event: "*", schema: "public", table: "cap_links", filter: "requester=eq." + uid }, kick)
      .subscribe();
    this.poll = setInterval(kick, 15000);   /* fallback if Realtime is unavailable */
  };
  S.register = function (handle, bundle) {
    return this.sb.from("cap_devices").insert({ handle: handle, bundle: bundle }).then(function (r) {
      if (r.error && r.error.code !== "23505") throw new Error(r.error.message);
      return true;
    });
  };
  S.lookup = function (handle) { return this.sb.rpc("cap_lookup", { p_handle: handle }).then(function (r) { var d = chk(r); return d && d[0] ? d[0] : null; }); };
  S.devices = function (ids) {
    if (!ids.length) return Promise.resolve([]);
    return this.sb.from("cap_devices").select("user_id,handle,bundle").in("user_id", ids).then(chk);
  };
  S.links = function () { return this.sb.from("cap_links").select("id,requester,addressee,state,intro_req,intro_resp,created_at").then(chk); };
  S.requestLink = function (addressee, intro) {
    return this.sb.from("cap_links").insert({ addressee: addressee, intro_req: intro }).then(function (r) {
      if (r.error) throw new Error(r.error.code === "23505" ? "You already have a request or friendship with this Capper." : "This request can't be sent.");
      return true;
    });
  };
  S.acceptLink = function (id, intro) { return this.sb.rpc("cap_accept", { p_link: id, p_intro: intro }).then(chk); };
  S.removeLink = function (id) { return this.sb.from("cap_links").delete().eq("id", id).then(chk); };
  S.block = function (userId) { return this.sb.from("cap_blocks").insert({ blocked: userId }).then(chk); };
  S.send = function (row) {
    return this.sb.from("cap_messages").insert({ id: row.id, recipient: row.recipient, envelope: row.envelope, expires_at: new Date(row.expires_at).toISOString() }).then(chk);
  };
  S.messages = function () { return this.sb.from("cap_messages").select("id,sender,recipient,created_at,expires_at,opened_at,sealed").then(chk); };
  S.fetch = function (id) {
    return this.sb.from("cap_messages").select("envelope").eq("id", id).maybeSingle().then(function (r) { var d = chk(r); return d ? d.envelope : null; });
  };
  S.markOpened = function (id) { return this.sb.rpc("cap_open", { p_id: id }).then(chk); };
  S.remove = function (id) { return this.sb.from("cap_messages").delete().eq("id", id).then(chk); };
  S.forgetMe = function () { var self = this; return this.sb.rpc("cap_forget_me").then(chk).then(function () { return self.sb.auth.signOut(); }); };

  root.CAPTransport = { MockTransport: MockTransport, SupabaseTransport: SupabaseTransport, MAX_TTL_MS: MAX_TTL_MS };
})(typeof self !== "undefined" ? self : this);

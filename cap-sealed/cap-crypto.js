/* CAP 1.8.0 — cap-crypto.js: sealed crypto core (Certified American Project).
   Web Crypto only. No third-party crypto. Runs in the browser (window.CAPSealedCrypto)
   and in Node 20+ (module.exports) for the headless round-trip test.
   Design (CAP-SEAL-1):
   - Device identity: ECDH P-256 (key agreement) + Ed25519 signing where the
     browser supports it, else ECDSA P-256/SHA-256. Private keys are generated
     non-extractable; only CryptoKey handles are stored (IndexedDB).
   - Handle: "CAP-XXXX-XXXX-XXXX" = first 60 bits (base32) of the SHA-256
     fingerprint of the public bundle, so a typed handle pins the key.
   - Message: fresh random 256-bit AES-GCM content key per message; payload is
     padded to a size bucket, then encrypted with AAD = canonical header.
     The content key is wrapped per recipient with AES-GCM under
     HKDF-SHA-256(ECDH(ephemeral, recipient static)). The sender signs
     header || iv || ciphertext with its identity signing key.
   - Honest limits: no forward-secret ratchet (a stolen recipient device key
     could open ciphertext still held by the server until TTL deletion);
     metadata (sender id, recipient id, time, size bucket) is visible to the
     server. */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(globalThis.crypto);
  else root.CAPCrypto = factory(root.crypto);
})(typeof self !== "undefined" ? self : this, function (cryptoObj) {
  "use strict";
  var subtle = cryptoObj && cryptoObj.subtle;
  var VERSION = "CAP-SEAL-1";
  var te = new TextEncoder();
  var td = new TextDecoder();
  var ECDH = { name: "ECDH", namedCurve: "P-256" };
  var ECDSA = { name: "ECDSA", namedCurve: "P-256" };

  function u8(buf) { return buf instanceof Uint8Array ? buf : new Uint8Array(buf); }
  function concat() {
    var len = 0, i, off = 0;
    for (i = 0; i < arguments.length; i++) len += arguments[i].length;
    var out = new Uint8Array(len);
    for (i = 0; i < arguments.length; i++) { out.set(arguments[i], off); off += arguments[i].length; }
    return out;
  }
  function b64(bytes) {
    bytes = u8(bytes);
    var s = "", i, CH = 0x8000;
    for (i = 0; i < bytes.length; i += CH) s += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
    return btoa(s);
  }
  function unb64(str) {
    var s = atob(String(str)), out = new Uint8Array(s.length), i;
    for (i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  }
  function hex(bytes) { return Array.prototype.map.call(u8(bytes), function (b) { return (b < 16 ? "0" : "") + b.toString(16); }).join(""); }
  var B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  function base32(bytes, chars) {
    var bits = 0, value = 0, out = "", i;
    bytes = u8(bytes);
    for (i = 0; i < bytes.length && out.length < chars; i++) {
      value = (value << 8) | bytes[i]; bits += 8;
      while (bits >= 5 && out.length < chars) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
    }
    return out;
  }
  function rand(n) { var a = new Uint8Array(n); cryptoObj.getRandomValues(a); return a; }
  function uuid() {
    if (cryptoObj.randomUUID) return cryptoObj.randomUUID();
    var b = rand(16); b[6] = (b[6] & 15) | 64; b[8] = (b[8] & 63) | 128;
    var h = hex(b); return h.slice(0, 8) + "-" + h.slice(8, 12) + "-" + h.slice(12, 16) + "-" + h.slice(16, 20) + "-" + h.slice(20);
  }
  /* Canonical JSON: sorted keys, no whitespace — the same bytes on every device. */
  function canon(v) {
    if (v === null || typeof v !== "object") return JSON.stringify(v);
    if (Array.isArray(v)) return "[" + v.map(canon).join(",") + "]";
    return "{" + Object.keys(v).sort().filter(function (k) { return v[k] !== undefined; }).map(function (k) { return JSON.stringify(k) + ":" + canon(v[k]); }).join(",") + "}";
  }
  function sha256(bytes) { return subtle.digest("SHA-256", bytes).then(u8); }
  function sigParams(alg) { return alg === "Ed25519" ? { name: "Ed25519" } : { name: "ECDSA", hash: "SHA-256" }; }

  var sigAlgPromise = null;
  function detectSigAlg() {
    if (!sigAlgPromise) {
      sigAlgPromise = Promise.resolve().then(function () {
        return subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"]);
      }).then(function (kp) {
        return subtle.sign({ name: "Ed25519" }, kp.privateKey, te.encode("cap")).then(function () { return "Ed25519"; });
      }).catch(function () { return "ECDSA-P256"; });
    }
    return sigAlgPromise;
  }

  /* Create a device identity. Private keys are NON-extractable. */
  function createIdentity() {
    return detectSigAlg().then(function (alg) {
      return Promise.all([
        subtle.generateKey(ECDH, false, ["deriveBits"]),
        alg === "Ed25519" ? subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"]) : subtle.generateKey(ECDSA, false, ["sign", "verify"])
      ]).then(function (kps) {
        return Promise.all([
          subtle.exportKey("spki", kps[0].publicKey),
          subtle.exportKey("spki", kps[1].publicKey)
        ]).then(function (pubs) {
          var bundle = { v: 1, suite: VERSION, alg: alg, ecdh: b64(pubs[0]), sig: b64(pubs[1]) };
          return describe(bundle).then(function (d) {
            return { ecdhPrivate: kps[0].privateKey, sigPrivate: kps[1].privateKey, bundle: bundle, fingerprint: d.fingerprint, handle: d.handle, createdAt: Date.now() };
          });
        });
      });
    });
  }

  function validBundle(b) {
    return !!b && b.v === 1 && b.suite === VERSION && (b.alg === "Ed25519" || b.alg === "ECDSA-P256") &&
      typeof b.ecdh === "string" && typeof b.sig === "string" && b.ecdh.length < 400 && b.sig.length < 400;
  }
  /* Fingerprint + handle for a public bundle. */
  function describe(bundle) {
    if (!validBundle(bundle)) return Promise.reject(new Error("bad bundle"));
    var bytes = te.encode(canon({ alg: bundle.alg, ecdh: bundle.ecdh, sig: bundle.sig, suite: bundle.suite, v: 1 }));
    return sha256(bytes).then(function (h) {
      var code = base32(h, 12);
      return { fingerprint: hex(h), handle: "CAP-" + code.slice(0, 4) + "-" + code.slice(4, 8) + "-" + code.slice(8, 12) };
    });
  }
  function normalizeHandle(s) {
    var c = String(s || "").toUpperCase().replace(/[^A-Z2-7]/g, "");
    if (c.indexOf("CAP") === 0 && c.length === 15) c = c.slice(3);
    if (c.length !== 12) return "";
    return "CAP-" + c.slice(0, 4) + "-" + c.slice(4, 8) + "-" + c.slice(8, 12);
  }
  /* Safety number: same 60 digits on both phones, compare out loud or in person. */
  function safetyNumber(bundleA, bundleB) {
    return Promise.all([describe(bundleA), describe(bundleB)]).then(function (d) {
      var fps = [d[0].fingerprint, d[1].fingerprint].sort();
      return subtle.digest("SHA-512", te.encode(VERSION + "|safety|" + fps[0] + "|" + fps[1]));
    }).then(function (h) {
      h = u8(h);
      var groups = [], i, j, n;
      for (i = 0; i < 12; i++) {
        n = 0;
        for (j = 0; j < 5; j++) n = (n * 256 + h[i * 5 + j]) % 100000;
        groups.push(("00000" + n).slice(-5));
      }
      return groups.join(" ");
    });
  }

  function importEcdhPub(b64spki) { return subtle.importKey("spki", unb64(b64spki), ECDH, false, []); }
  function importSigPub(bundle) {
    return subtle.importKey("spki", unb64(bundle.sig), bundle.alg === "Ed25519" ? { name: "Ed25519" } : ECDSA, false, ["verify"]);
  }
  function wrapKeyFor(ephPrivate, recipientPub, salt, info) {
    return subtle.deriveBits({ name: "ECDH", public: recipientPub }, ephPrivate, 256).then(function (bits) {
      return subtle.importKey("raw", bits, "HKDF", false, ["deriveKey"]);
    }).then(function (ikm) {
      return subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: salt, info: te.encode(info) }, ikm, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
    });
  }

  /* Payload framing: [4-byte big-endian JSON length][JSON meta][binary body][zero padding].
     Padding buckets hide exact sizes: 512 B for small items, 16 KiB above 8 KiB. */
  function bucket(n) { return n <= 8192 ? Math.ceil(n / 512) * 512 : Math.ceil(n / 16384) * 16384; }
  function frame(meta, body) {
    var m = te.encode(JSON.stringify(meta));
    body = body ? u8(body) : new Uint8Array(0);
    var raw = 4 + m.length + body.length;
    var out = new Uint8Array(bucket(raw + 4));
    var dv = new DataView(out.buffer);
    dv.setUint32(0, m.length);
    out.set(m, 4);
    out.set(body, 4 + m.length);
    dv.setUint32(out.length - 4, body.length);   /* body length trailer */
    return out;
  }
  function unframe(bytes) {
    var dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    var mlen = dv.getUint32(0);
    var blen = dv.getUint32(bytes.length - 4);
    if (4 + mlen + blen > bytes.length - 4) throw new Error("bad frame");
    var meta = JSON.parse(td.decode(bytes.subarray(4, 4 + mlen)));
    return { meta: meta, body: bytes.slice(4 + mlen, 4 + mlen + blen) };
  }

  /* Seal a message for one or more recipients.
     opts: { identity, senderId, recipients: [{ id, bundle }], meta: {...}, body: Uint8Array?, expiresAt: ms }
     Returns { header, iv, ct, sig, keys: { recipientId: { iv, wk } } } — every field base64/plain JSON.
     Each recipient row on the server should carry only its own keys[recipientId]. */
  function seal(opts) {
    var id = opts.id || uuid();
    var payload = frame(opts.meta || {}, opts.body);
    var cek = rand(32), iv = rand(12);
    var eph;
    return subtle.generateKey(ECDH, true, ["deriveBits"]).then(function (kp) {
      eph = kp;
      return subtle.exportKey("raw", kp.publicKey);
    }).then(function (epkRaw) {
      var header = {
        suite: VERSION, id: id, from: String(opts.senderId), fromFp: opts.identity.fingerprint,
        to: opts.recipients.map(function (r) { return String(r.id); }).sort(),
        exp: Math.floor(opts.expiresAt || (Date.now() + 864e5)), epk: b64(epkRaw)
      };
      var aad = te.encode(canon(header));
      return subtle.importKey("raw", cek, { name: "AES-GCM" }, false, ["encrypt"]).then(function (k) {
        return subtle.encrypt({ name: "AES-GCM", iv: iv, additionalData: aad }, k, payload);
      }).then(function (ct) {
        ct = u8(ct);
        return Promise.all(opts.recipients.map(function (r) {
          return Promise.all([importEcdhPub(r.bundle.ecdh), describe(r.bundle)]).then(function (x) {
            return sha256(te.encode(id)).then(function (salt) {
              return wrapKeyFor(eph.privateKey, x[0], salt, VERSION + "|wrap|" + header.fromFp + "|" + x[1].fingerprint);
            });
          }).then(function (wkKey) {
            var wiv = rand(12);
            return subtle.encrypt({ name: "AES-GCM", iv: wiv, additionalData: aad }, wkKey, cek).then(function (wk) {
              return [String(r.id), { iv: b64(wiv), wk: b64(wk) }];
            });
          });
        })).then(function (pairs) {
          var toSign = concat(aad, iv, ct);
          return subtle.sign(sigParams(opts.identity.bundle.alg), opts.identity.sigPrivate, toSign).then(function (sig) {
            var keys = {};
            pairs.forEach(function (p) { keys[p[0]] = p[1]; });
            cek.fill(0);
            return { header: header, iv: b64(iv), ct: b64(ct), sig: b64(sig), keys: keys };
          });
        });
      });
    });
  }

  /* Open a sealed envelope addressed to me.
     opts: { envelope, myId, identity, senderBundle, now? }
     Verifies: suite, recipient, sender fingerprint pin, signature, expiry, then decrypts. */
  function open(opts) {
    var env = opts.envelope, h = env && env.header;
    if (!h || h.suite !== VERSION) return Promise.reject(new Error("unknown suite"));
    var me = String(opts.myId);
    if (h.to.indexOf(me) < 0 || !env.keys || !env.keys[me]) return Promise.reject(new Error("not addressed to this device"));
    var now = opts.now || Date.now();
    if (h.exp < now) return Promise.reject(new Error("expired"));
    var aad = te.encode(canon(h));
    var iv = unb64(env.iv), ct = unb64(env.ct);
    return describe(opts.senderBundle).then(function (d) {
      if (d.fingerprint !== h.fromFp) throw new Error("sender key does not match the pinned friend");
      return importSigPub(opts.senderBundle);
    }).then(function (pub) {
      return subtle.verify(sigParams(opts.senderBundle.alg), pub, unb64(env.sig), concat(aad, iv, ct));
    }).then(function (ok) {
      if (!ok) throw new Error("bad signature");
      return Promise.all([
        subtle.importKey("raw", unb64(h.epk), ECDH, false, []),
        sha256(te.encode(h.id))
      ]);
    }).then(function (x) {
      return wrapKeyFor(opts.identity.ecdhPrivate, x[0], x[1], VERSION + "|wrap|" + h.fromFp + "|" + opts.identity.fingerprint);
    }).then(function (wkKey) {
      var k = env.keys[me];
      return subtle.decrypt({ name: "AES-GCM", iv: unb64(k.iv), additionalData: aad }, wkKey, unb64(k.wk));
    }).then(function (cek) {
      return subtle.importKey("raw", cek, { name: "AES-GCM" }, false, ["decrypt"]);
    }).then(function (k) {
      return subtle.decrypt({ name: "AES-GCM", iv: iv, additionalData: aad }, k, ct);
    }).then(function (pt) {
      var f = unframe(u8(pt));
      return { header: h, meta: f.meta, body: f.body };
    });
  }

  /* Split a multi-recipient envelope into the per-recipient copy the server stores. */
  function forRecipient(env, rid) {
    var keys = {}; keys[String(rid)] = env.keys[String(rid)];
    return { header: env.header, iv: env.iv, ct: env.ct, sig: env.sig, keys: keys };
  }

  return {
    VERSION: VERSION, detectSigAlg: detectSigAlg, createIdentity: createIdentity, describe: describe,
    validBundle: validBundle, normalizeHandle: normalizeHandle, safetyNumber: safetyNumber,
    seal: seal, open: open, forRecipient: forRecipient, uuid: uuid, b64: b64, unb64: unb64,
    canon: canon, bucket: bucket, _frame: frame, _unframe: unframe
  };
});

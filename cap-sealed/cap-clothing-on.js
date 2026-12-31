/* CAP 1.8.0 — cap-clothing-on.js: the clothing-on gate (plan rung 1.6.2).
   Certified American Project is clothing-on only. Every photo is checked ON
   THIS DEVICE before it is sealed and sent. The photo is never uploaded to be
   checked. FAIL-CLOSED: if the model has not loaded, errors, or times out,
   the send is blocked.

   Default checker: the open-source NSFW.js MobileNetV2 model (MIT, Infinite
   Red, nsfwjs@4.4.0) run with TensorFlow.js 4.22.0 (Apache-2.0), both served
   FIRST-PARTY from /cap-models/ (no CDN). The weights are a one-time download
   to the device; inference stays local.

   HONEST STATUS: accuracy, false positives/negatives and iPhone speed are
   UNKNOWN — not measured. THRESHOLDS BELOW ARE UNTUNED PLACEHOLDERS that need
   CAP QA on a documented test set before any claim is made. A classifier can
   miss content or wrongly block a clothed photo.

   API: CAPClothingOn.check(canvas) -> Promise<{ ok, reason, checker, scores? }>
        reason: "passed" | "blocked" | "unavailable" | "error"
        CAPClothingOn.register(name, fn)  // swap in another on-device checker:
          fn(canvas) -> Promise<{ ok: boolean, scores?: object }>
        CAPClothingOn.load(), .status(), .thresholds, .MESSAGE */
(function (root) {
  "use strict";
  var BASE = (root.CAP_MODEL_BASE || "/cap-models/");
  var TF_URL = BASE + "tfjs-4.22.0/tf.min.js";
  var MODEL_URL = BASE + "nsfw-mobilenet-v2/model.json";
  var CLASSES = ["Drawing", "Hentai", "Neutral", "Porn", "Sexy"];
  var thresholds = { explicit: 0.35, sexy: 0.6 };   /* UNTUNED — CAP QA must set these */
  var MESSAGE = "Clothing-on only. You are beautiful with clothing on. 🧢 This photo can't be sent.";
  var state = "unloaded", model = null, loading = null, custom = null, customName = "";

  function loadScript(src) {
    return new Promise(function (res, rej) {
      if (root.tf && root.tf.loadLayersModel) return res();
      var s = document.createElement("script");
      s.src = src; s.async = true;
      s.onload = function () { res(); };
      s.onerror = function () { rej(new Error("model runtime failed to load")); };
      document.head.appendChild(s);
    });
  }
  function withTimeout(p, msTimeout, label) {
    return new Promise(function (res, rej) {
      var t = setTimeout(function () { rej(new Error(label + " timed out")); }, msTimeout);
      p.then(function (v) { clearTimeout(t); res(v); }, function (e) { clearTimeout(t); rej(e); });
    });
  }
  function load() {
    if (custom) { state = "ready"; return Promise.resolve(true); }
    if (model) return Promise.resolve(true);
    if (loading) return loading;
    state = "loading";
    loading = withTimeout(loadScript(TF_URL).then(function () {
      return root.tf.ready();
    }).then(function () {
      return root.tf.loadLayersModel(MODEL_URL);
    }), 45000, "clothing-on model").then(function (m) {
      model = m;
      root.tf.tidy(function () { model.predict(root.tf.zeros([1, 224, 224, 3])); });   /* warm up */
      state = "ready"; return true;
    }, function (e) { state = "failed"; loading = null; throw e; });
    return loading;
  }
  function classify(canvas) {
    var tf = root.tf;
    var probs = tf.tidy(function () {
      var img = tf.browser.fromPixels(canvas).toFloat().div(tf.scalar(255));
      var resized = tf.image.resizeBilinear(img, [224, 224], true);
      return model.predict(resized.reshape([1, 224, 224, 3]));
    });
    return probs.data().then(function (d) {
      probs.dispose();
      var scores = {};
      CLASSES.forEach(function (c, i) { scores[c] = Math.round(d[i] * 1000) / 1000; });
      var explicit = scores.Porn + scores.Hentai;
      return { ok: explicit < thresholds.explicit && scores.Sexy < thresholds.sexy, scores: scores };
    });
  }
  function check(canvas) {
    /* Nothing about a blocked photo is stored — not the image, not the scores. */
    return load().then(function () {
      var run = custom ? custom(canvas) : classify(canvas);
      return withTimeout(Promise.resolve(run), 20000, "clothing-on check");
    }).then(function (r) {
      var ok = !!(r && r.ok === true);
      return { ok: ok, reason: ok ? "passed" : "blocked", checker: custom ? customName : "nsfwjs-mobilenet-v2", scores: r && r.scores };
    }, function (e) {
      return { ok: false, reason: state === "failed" ? "unavailable" : "error", checker: custom ? customName : "nsfwjs-mobilenet-v2", error: String(e && e.message || e) };
    });
  }
  function register(name, fn) { custom = fn; customName = String(name || "custom"); state = "ready"; }

  root.CAPClothingOn = {
    version: "1.8.0", check: check, load: load, register: register,
    status: function () { return state; }, thresholds: thresholds, MESSAGE: MESSAGE, CLASSES: CLASSES
  };
})(typeof self !== "undefined" ? self : this);

/* Kasa — speak Twi, get text. Messages + Notes. */
(() => {
  "use strict";

  const CFG = window.KASA_CONFIG || {};
  const API = String(CFG.API_URL || "").trim().replace(/\/+$/, "");
  const DEMO = !API;
  const DEMO_TEXT = "Maakye! Ɛte sɛn? Me ho yɛ, medaase.";
  const DEMO_ENGLISH = "Good morning! How are you? I'm fine, thank you.";
  const DEMO_TRANSLATIONS = {
    "tw-en": "Good morning! How are you? I am fine, thank you.",
    "en-tw": "Maakye! Wo ho te sɛn? Me ho yɛ, medaase.",
  };
  const MAX_SECONDS = 60;
  const RATE = 16000;

  const $ = (id) => document.getElementById(id);
  const el = {
    text: $("text"), mic: $("mic"), ring: $("ring"), status: $("status"), retry: $("btnRetry"),
    toast: $("toast"), banner: $("banner"), demoTag: $("demoTag"),
    copy: $("btnCopy"), share: $("btnShare"), wa: $("btnWhatsApp"), clear: $("btnClear"),
    list: $("btnHistory"), settings: $("btnSettings"),
    modeMsg: $("modeMessage"), modeNote: $("modeNote"), modeTr: $("modeTranslate"),
    dirBar: $("dirBar"), dirFrom: $("dirFrom"), dirTo: $("dirTo"), swap: $("btnSwap"), trPanel: $("trPanel"),
    paste: $("btnPaste"), listen: $("btnListen"), translate: $("btnTranslate"), out: $("out"), outLabel: $("outLabel"), histTitle: $("histTitle"), noteMeta: $("noteMeta"), allNotes: $("btnAllNotes"),
    dlgSettings: $("dlgSettings"), setCode: $("setCode"), setDialect: $("setDialect"), setTidy: $("setTidy"),
    test: $("btnTest"), testResult: $("testResult"), dictList: $("dictList"), dictClear: $("btnDictClear"),
    dlgHistory: $("dlgHistory"), histList: $("histList"), histEmpty: $("histEmpty"), histClear: $("btnHistClear"),
    dlgNotes: $("dlgNotes"), notesList: $("notesList"), notesEmpty: $("notesEmpty"), notesSearch: $("notesSearch"),
    notesNew: $("btnNotesNew"), notesExport: $("btnNotesExport"),
  };

  /* ---------------- storage ---------------- */
  const store = {
    get(k, d) {
      try {
        const v = localStorage.getItem("kasa." + k);
        return v == null ? d : JSON.parse(v);
      } catch {
        return d;
      }
    },
    set(k, v) {
      try {
        localStorage.setItem("kasa." + k, JSON.stringify(v));
      } catch {}
    },
  };

  let settings = Object.assign({ code: "", dialect: "atw", tidy: "cap" }, store.get("settings", {}));
  let history = store.get("history", []); // [{t, text}]
  let dict = store.get("dict", {}); // { wrong: {to, n} }
  let notes = store.get("notes", []); // [{id, text, created, updated}]
  let currentNoteId = store.get("currentNote", null);
  let mode = store.get("mode", "message"); // "message" | "note"
  let draft = store.get("draft", "");
  let tr = Object.assign({ dir: "tw-en", src: "", out: "" }, store.get("tr", {})); // translate screen
  let translations = store.get("translations", []); // [{t, dir, src, out}]
  const LANG_NAME = { tw: "Twi", en: "English" };
  const fromLang = () => tr.dir.split("-")[0];
  const toLang = () => tr.dir.split("-")[1];
  // which language the mic should listen for right now
  const asrLang = () => (mode === "translate" && fromLang() === "en" ? "eng" : settings.dialect);

  // Learning from your fixes (message mode): what the machine wrote vs what you sent.
  let autoText = store.get("autoText", "");
  let freshNext = store.get("fresh", false); // after you send, the next recording starts a new message
  const setFresh = (v) => {
    freshNext = v;
    store.set("fresh", v);
  };

  /* ---------------- small helpers ---------------- */
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

  function setStatus(msg, kind = "") {
    el.status.textContent = msg;
    el.status.className = "status" + (kind ? " " + kind : "");
  }

  let toastTimer = 0;
  function toast(msg, action) {
    el.toast.textContent = msg;
    if (action) {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = action.label;
      b.onclick = () => {
        el.toast.hidden = true;
        action.run();
      };
      el.toast.appendChild(b);
    }
    el.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (el.toast.hidden = true), action ? 4500 : 2200);
  }

  function when(t) {
    const d = new Date(t);
    const now = new Date();
    const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    if (d.toDateString() === now.toDateString()) return "Today " + time;
    const y = new Date(now);
    y.setDate(now.getDate() - 1);
    if (d.toDateString() === y.toDateString()) return "Yesterday " + time;
    return d.toLocaleDateString([], { day: "numeric", month: "short" }) + " " + time;
  }

  /* ---------------- state ---------------- */
  let state = "idle"; // idle | starting | recording | processing
  function setState(s) {
    state = s;
    document.body.dataset.state = s;
  }

  /* ---------------- recording ---------------- */
  let rec = null, stream = null, chunks = [], recStart = 0, tick = 0;
  let audioCtx = null, analyser = null, rafId = 0, lastWav = null;
  let holding = false;

  function ensureAudioCtx() {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    if (!audioCtx || audioCtx.state === "closed") audioCtx = new AC();
    if (audioCtx.state === "suspended") audioCtx.resume().catch(() => {});
    return audioCtx;
  }

  function pickMime() {
    if (!window.MediaRecorder || !MediaRecorder.isTypeSupported) return "";
    for (const m of ["audio/mp4", "audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus"]) {
      if (MediaRecorder.isTypeSupported(m)) return m;
    }
    return "";
  }

  function micErrorMessage(err) {
    const name = err && err.name;
    if (name === "NotAllowedError" || name === "SecurityError")
      return "Microphone is blocked. Allow the microphone for Kasa (Settings › Apps › Safari › Microphone), then try again.";
    if (name === "NotFoundError") return "No microphone found on this device.";
    if (!navigator.mediaDevices) return "This browser can't record. On iPhone, open Kasa in Safari.";
    return "Couldn't start the microphone. Please try again.";
  }

  async function startRecording() {
    if (state !== "idle") return;
    if (!window.MediaRecorder || !navigator.mediaDevices) {
      setStatus(micErrorMessage(null), "error");
      return;
    }
    setState("starting");
    el.retry.hidden = true;
    setStatus("Getting the microphone ready…");
    ensureAudioCtx(); // must happen inside the tap on iPhone
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
      });
    } catch (err) {
      stream = null;
      setState("idle");
      setStatus(micErrorMessage(err), "error");
      return;
    }
    const mime = pickMime();
    try {
      rec = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
    } catch {
      rec = new MediaRecorder(stream);
    }
    chunks = [];
    rec.ondataavailable = (e) => {
      if (e.data && e.data.size) chunks.push(e.data);
    };
    rec.onstop = onRecordingStopped;
    rec.start(250);
    recStart = performance.now();
    setState("recording");
    startMeter(stream);
    tick = setInterval(updateTimer, 200);
    updateTimer();
  }

  function updateTimer() {
    if (state !== "recording") return;
    const s = (performance.now() - recStart) / 1000;
    if (s >= MAX_SECONDS) {
      stopRecording();
      return;
    }
    const mm = Math.floor(s / 60), ss = String(Math.floor(s % 60)).padStart(2, "0");
    const left = MAX_SECONDS - s;
    const hint = holding ? "let go when you finish" : "tap to finish";
    setStatus(
      left <= 10 ? `Listening… ${Math.ceil(left)}s left · ${hint}` : `Listening… ${mm}:${ss} · ${hint}`,
      "live"
    );
  }

  function stopRecording() {
    if (state !== "recording") return;
    setState("processing");
    setStatus("Writing it in Twi…");
    clearInterval(tick);
    stopMeter();
    try {
      rec.requestData && rec.requestData();
    } catch {}
    try {
      rec.stop();
    } catch {
      onRecordingStopped();
    }
    if (stream) stream.getTracks().forEach((t) => t.stop());
    stream = null;
  }

  async function onRecordingStopped() {
    const seconds = (performance.now() - recStart) / 1000;
    const type = (rec && rec.mimeType) || (chunks[0] && chunks[0].type) || "audio/mp4";
    const blob = new Blob(chunks, { type });
    chunks = [];
    if (seconds < 0.5 || blob.size < 800) {
      setState("idle");
      setStatus("That was very short. Hold the mic a little longer.");
      return;
    }
    let wav;
    try {
      wav = await toWav16k(blob);
    } catch (err) {
      console.error(err);
      setState("idle");
      setStatus("Couldn't read that recording. Please try again.", "error");
      return;
    }
    if (!wav) {
      setState("idle");
      setStatus("I didn't hear anything. Try speaking a little louder.", "error");
      return;
    }
    lastWav = wav;
    await sendForText(wav);
  }

  /* ---- level meter (the ring that grows when you speak) ---- */
  function startMeter(s) {
    try {
      const ctx = ensureAudioCtx();
      if (!ctx) return;
      const src = ctx.createMediaStreamSource(s);
      analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      src.connect(analyser);
      const data = new Uint8Array(analyser.fftSize);
      const loop = () => {
        analyser.getByteTimeDomainData(data);
        let sum = 0;
        for (let i = 0; i < data.length; i++) {
          const v = (data[i] - 128) / 128;
          sum += v * v;
        }
        const lvl = Math.min(1, Math.sqrt(sum / data.length) * 4);
        el.ring.style.setProperty("--lvl", lvl.toFixed(3));
        rafId = requestAnimationFrame(loop);
      };
      loop();
    } catch {}
  }
  function stopMeter() {
    cancelAnimationFrame(rafId);
    el.ring.style.setProperty("--lvl", "0");
    analyser = null;
  }

  /* ---- audio → 16 kHz mono WAV (what the Twi speech service wants) ---- */
  function decode(ctx, buf) {
    return new Promise((resolve, reject) => {
      const p = ctx.decodeAudioData(buf, resolve, reject);
      if (p && typeof p.then === "function") p.then(resolve, reject);
    });
  }

  async function toWav16k(blob) {
    const ctx = ensureAudioCtx();
    if (!ctx) throw new Error("No audio support");
    const decoded = await decode(ctx, await blob.arrayBuffer());
    let pcm = resample(downmix(decoded), decoded.sampleRate, RATE);
    pcm = trimSilence(pcm, RATE);
    if (!pcm) return null;
    normalise(pcm);
    return encodeWav(pcm, RATE);
  }

  function downmix(buf) {
    const n = buf.length, ch = buf.numberOfChannels;
    if (ch === 1) return buf.getChannelData(0).slice();
    const out = new Float32Array(n);
    for (let c = 0; c < ch; c++) {
      const d = buf.getChannelData(c);
      for (let i = 0; i < n; i++) out[i] += d[i] / ch;
    }
    return out;
  }

  function resample(input, from, to) {
    if (from === to) return input;
    const ratio = from / to;
    const outLen = Math.max(1, Math.floor(input.length / ratio));
    const out = new Float32Array(outLen);
    if (ratio > 1) {
      // averaging each window doubles as a simple anti-alias filter
      for (let i = 0; i < outLen; i++) {
        const a = Math.floor(i * ratio), b = Math.min(input.length, Math.floor((i + 1) * ratio));
        let s = 0;
        for (let j = a; j < b; j++) s += input[j];
        out[i] = b > a ? s / (b - a) : input[a] || 0;
      }
    } else {
      for (let i = 0; i < outLen; i++) {
        const x = i * ratio, j = Math.floor(x), f = x - j;
        out[i] = (input[j] || 0) * (1 - f) + (input[j + 1] || 0) * f;
      }
    }
    return out;
  }

  function trimSilence(pcm, rate) {
    const frame = Math.round(rate * 0.02);
    const frames = Math.floor(pcm.length / frame);
    const thr = 0.008;
    let first = -1, last = -1;
    for (let f = 0; f < frames; f++) {
      let s = 0;
      for (let i = f * frame; i < (f + 1) * frame; i++) s += pcm[i] * pcm[i];
      if (Math.sqrt(s / frame) > thr) {
        if (first < 0) first = f;
        last = f;
      }
    }
    if (first < 0) return null;
    const pad = 12; // keep ~0.25 s either side so words aren't clipped
    const a = Math.max(0, (first - pad) * frame);
    const b = Math.min(pcm.length, (last + 1 + pad) * frame);
    return pcm.slice(a, b);
  }

  function normalise(pcm) {
    let peak = 0;
    for (let i = 0; i < pcm.length; i++) peak = Math.max(peak, Math.abs(pcm[i]));
    if (peak <= 0 || peak >= 0.7) return;
    const g = Math.min(0.9 / peak, 8);
    for (let i = 0; i < pcm.length; i++) pcm[i] *= g;
  }

  function encodeWav(pcm, rate) {
    const buf = new ArrayBuffer(44 + pcm.length * 2);
    const v = new DataView(buf);
    const w = (o, s) => {
      for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i));
    };
    w(0, "RIFF");
    v.setUint32(4, 36 + pcm.length * 2, true);
    w(8, "WAVE");
    w(12, "fmt ");
    v.setUint32(16, 16, true);
    v.setUint16(20, 1, true); // PCM
    v.setUint16(22, 1, true); // mono
    v.setUint32(24, rate, true);
    v.setUint32(28, rate * 2, true);
    v.setUint16(32, 2, true);
    v.setUint16(34, 16, true);
    w(36, "data");
    v.setUint32(40, pcm.length * 2, true);
    let o = 44;
    for (let i = 0; i < pcm.length; i++, o += 2) {
      const s = Math.max(-1, Math.min(1, pcm[i]));
      v.setInt16(o, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    }
    return new Blob([buf], { type: "audio/wav" });
  }

  /* ---------------- speech → text ---------------- */
  async function sendForText(wav) {
    setState("processing");
    el.retry.hidden = true;
    setStatus("Writing it in Twi…");
    try {
      let text;
      if (DEMO) {
        await sleep(900);
        text = asrLang() === "eng" ? DEMO_ENGLISH : DEMO_TEXT;
      } else {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 45000);
        let res;
        try {
          res = await fetch(`${API}/transcribe?language=${encodeURIComponent(asrLang())}`, {
            method: "POST",
            headers: { "Content-Type": "audio/wav", "X-Access-Code": settings.code || "" },
            body: wav,
            signal: ctrl.signal,
          });
        } finally {
          clearTimeout(timer);
        }
        let body = {};
        try {
          body = await res.json();
        } catch {}
        if (res.status === 401) {
          setState("idle");
          setStatus("Enter your access code in Settings, then tap Try again.", "error");
          el.retry.hidden = false;
          openSettings();
          return;
        }
        if (res.status === 429) {
          setState("idle");
          setStatus("Today's limit is used up. It resets tomorrow.", "error");
          return;
        }
        if (!res.ok) throw new Error(body.message || "Server error " + res.status);
        text = String(body.text || "");
      }
      text = text.normalize("NFC").trim();
      text = tidy(asrLang() === "eng" ? text : applyDict(text));
      if (!text) {
        setState("idle");
        setStatus("I couldn't make out the words. Try again a little closer to the phone.", "error");
        el.retry.hidden = false;
        return;
      }
      insertTranscript(text);
      lastWav = null;
      setState("idle");
      if (mode === "translate") {
        await doTranslate();
        return;
      }
      setStatus(mode === "note" ? "Added to your note ✓" : "Done ✓ Check it, then send.");
    } catch (err) {
      console.error(err);
      setState("idle");
      setStatus(
        navigator.onLine
          ? "Couldn't reach the server. Tap Try again."
          : "No internet. Your recording is kept. Tap Try again when you're back online.",
        "error"
      );
      el.retry.hidden = false;
    }
  }

  function tidy(text) {
    if (!text || settings.tidy === "off") return text;
    let t = text.charAt(0).toUpperCase() + text.slice(1);
    if (settings.tidy === "capdot" && !/[.!?…]$/.test(t)) t += ".";
    return t;
  }

  function insertTranscript(text) {
    const box = el.text;
    if (mode === "translate") {
      const cur = box.value.replace(/\s+$/, "");
      box.value = cur ? cur + " " + text : text;
      saveTr();
    } else if (mode === "note") {
      const cur = box.value.replace(/\s+$/, "");
      box.value = cur ? cur + "\n" + text : text;
      saveNote();
    } else {
      if (freshNext || !box.value.trim()) {
        if (box.value.trim()) addHistory(box.value.trim());
        box.value = text;
        autoText = text;
        setFresh(false);
      } else {
        box.value = box.value.replace(/\s+$/, "") + " " + text;
        autoText = (autoText ? autoText + " " : "") + text;
      }
      store.set("autoText", autoText);
      saveDraft();
    }
    box.scrollTop = box.scrollHeight;
    lastSel = [box.value.length, box.value.length];
  }

  /* ---------------- learning your corrections ---------------- */
  const WORD = /[\p{L}\p{M}'’]+/gu;
  const words = (s) => (s.match(WORD) || []).map((w) => w.toLowerCase());

  function lev(a, b) {
    const m = a.length, n = b.length;
    const d = Array.from({ length: m + 1 }, (_, i) => [i, ...Array(n).fill(0)]);
    for (let j = 1; j <= n; j++) d[0][j] = j;
    for (let i = 1; i <= m; i++)
      for (let j = 1; j <= n; j++)
        d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    return d[m][n];
  }

  // Find words the person swapped 1-for-1 (e.g. "ye" → "yɛ"), using a word-level diff.
  function substitutions(before, after) {
    const a = words(before), b = words(after);
    if (!a.length || !b.length || a.length > 400 || b.length > 400) return [];
    const L = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
    for (let i = a.length - 1; i >= 0; i--)
      for (let j = b.length - 1; j >= 0; j--)
        L[i][j] = a[i] === b[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
    const pairs = [];
    let i = 0, j = 0, delRun = [], insRun = [];
    const flush = () => {
      if (delRun.length && delRun.length === insRun.length && delRun.length <= 3) {
        for (let k = 0; k < delRun.length; k++) pairs.push([delRun[k], insRun[k]]);
      }
      delRun = [];
      insRun = [];
    };
    while (i < a.length && j < b.length) {
      if (a[i] === b[j]) {
        flush();
        i++;
        j++;
      } else if (L[i + 1][j] >= L[i][j + 1]) delRun.push(a[i++]);
      else insRun.push(b[j++]);
    }
    while (i < a.length) delRun.push(a[i++]);
    while (j < b.length) insRun.push(b[j++]);
    flush();
    return pairs.filter(([x, y]) => {
      if (x === y) return false;
      const dist = lev(x, y);
      return dist <= 3 && dist <= Math.ceil(Math.max(x.length, y.length) * 0.6);
    });
  }

  function learnFromEdit(before, after) {
    const pairs = substitutions(before, after);
    if (!pairs.length) return;
    for (const [wrong, right] of pairs) {
      const e = dict[wrong];
      dict[wrong] = e && e.to === right ? { to: right, n: e.n + 1 } : { to: right, n: 1 };
    }
    const keys = Object.keys(dict);
    if (keys.length > 500) keys.slice(0, keys.length - 500).forEach((k) => delete dict[k]);
    store.set("dict", dict);
  }

  function applyDict(text) {
    return text.replace(WORD, (w) => {
      const e = dict[w.toLowerCase()];
      if (!e || e.n < 2) return w;
      const first = w.charAt(0);
      return first !== first.toLowerCase() ? e.to.charAt(0).toUpperCase() + e.to.slice(1) : e.to;
    });
  }

  /* ---------------- messages: send / copy / share ---------------- */
  function addHistory(text) {
    if (!text) return;
    if (history[0] && history[0].text === text) return;
    history.unshift({ t: Date.now(), text });
    history = history.slice(0, 50);
    store.set("history", history);
  }

  function saveDraft() {
    if (mode !== "message") return;
    draft = el.text.value;
    store.set("draft", draft);
  }

  // Called when a message leaves the app: learn from fixes, keep a copy, start fresh next time.
  function commitMessage() {
    const text = el.text.value.trim();
    if (!text) return "";
    if (mode === "message") {
      if (autoText) learnFromEdit(autoText, text);
      autoText = "";
      store.set("autoText", "");
      addHistory(text);
      setFresh(true);
    }
    return text;
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      ta.setSelectionRange(0, text.length);
      let ok = false;
      try {
        ok = document.execCommand("copy");
      } catch {}
      ta.remove();
      return ok;
    }
  }

  function needText() {
    const t = (mode === "translate" ? el.out.value : el.text.value).trim();
    if (!t)
      toast(
        mode === "translate"
          ? "Nothing translated yet. Paste or speak, then tap Translate."
          : mode === "note"
          ? "This note is empty"
          : "Nothing to send yet. Hold the mic and speak."
      );
    return t;
  }

  el.copy.addEventListener("click", async () => {
    const t = needText();
    if (!t) return;
    const ok = await copyText(t);
    if (ok) commitMessage();
    toast(ok ? "Copied. Paste it in your chat." : "Couldn't copy. Press and hold the text to copy it.");
  });

  el.share.addEventListener("click", async () => {
    const t = needText();
    if (!t) return;
    if (navigator.share) {
      try {
        await navigator.share({ text: t });
        commitMessage();
      } catch (e) {
        if (e && e.name !== "AbortError") toast("Couldn't open sharing.");
      }
    } else {
      const ok = await copyText(t);
      if (ok) commitMessage();
      toast(ok ? "Copied. Paste it anywhere." : "Sharing isn't available here.");
    }
  });

  el.wa.addEventListener("click", () => {
    const t = needText();
    if (!t) return;
    commitMessage();
    const a = document.createElement("a");
    a.href = "https://wa.me/?text=" + encodeURIComponent(t);
    a.target = "_blank";
    a.rel = "noopener";
    document.body.appendChild(a);
    a.click();
    a.remove();
  });

  el.clear.addEventListener("click", () => {
    if (mode === "note") {
      newNote();
      return;
    }
    if (mode === "translate") {
      const was = { ...tr };
      if (!tr.src.trim() && !tr.out.trim()) return;
      el.text.value = "";
      el.out.value = "";
      saveTr();
      toast("Cleared", {
        label: "Undo",
        run: () => {
          el.text.value = was.src;
          el.out.value = was.out;
          saveTr();
        },
      });
      return;
    }
    const before = el.text.value;
    if (!before.trim()) return;
    el.text.value = "";
    autoText = "";
    store.set("autoText", "");
    saveDraft();
    toast("Cleared", {
      label: "Undo",
      run: () => {
        el.text.value = before;
        saveDraft();
      },
    });
  });

  /* ---------------- notes ---------------- */
  const currentNote = () => notes.find((n) => n.id === currentNoteId) || null;

  function persistNotes() {
    store.set("notes", notes);
    store.set("currentNote", currentNoteId);
    renderNoteMeta();
  }

  function saveNote() {
    const text = el.text.value;
    let n = currentNote();
    if (!n) {
      if (!text.trim()) return;
      n = { id: uid(), text, created: Date.now(), updated: Date.now() };
      notes.unshift(n);
      currentNoteId = n.id;
    } else {
      if (!text.trim()) {
        notes = notes.filter((x) => x !== n);
        currentNoteId = null;
        persistNotes();
        return;
      }
      if (n.text === text) return;
      n.text = text;
      n.updated = Date.now();
      notes = [n, ...notes.filter((x) => x !== n)];
    }
    persistNotes();
  }

  function newNote() {
    saveNote();
    currentNoteId = null;
    el.text.value = "";
    persistNotes();
    setStatus("New note. Hold the mic and speak.");
  }

  function openNote(id) {
    if (mode === "note") saveNote();
    setMode("note", { skipSave: true });
    currentNoteId = id;
    const n = currentNote();
    el.text.value = n ? n.text : "";
    persistNotes();
  }

  function deleteNote(id) {
    notes = notes.filter((n) => n.id !== id);
    if (currentNoteId === id) {
      currentNoteId = null;
      if (mode === "note") el.text.value = "";
    }
    persistNotes();
  }

  function noteTitle(n) {
    const first = n.text.trim().split("\n")[0];
    return first.length > 60 ? first.slice(0, 57) + "…" : first;
  }

  function renderNoteMeta() {
    if (mode !== "note") return;
    const n = currentNote();
    const count = notes.length;
    const saved = n ? "Saved " + when(n.updated).toLowerCase() : "New note";
    el.noteMeta.firstChild.textContent = `${saved} · ${count} note${count === 1 ? "" : "s"} · `;
  }

  function renderNotes() {
    const q = el.notesSearch.value.trim().toLowerCase();
    const list = q ? notes.filter((n) => n.text.toLowerCase().includes(q)) : notes;
    el.notesList.replaceChildren();
    el.notesEmpty.hidden = list.length > 0;
    el.notesEmpty.textContent = notes.length ? "No notes match that search." : "No notes yet. Switch to Note and speak.";
    for (const n of list) {
      const li = document.createElement("li");
      const body = document.createElement("div");
      body.className = "body";
      const w = document.createElement("span");
      w.className = "when";
      w.textContent = when(n.updated);
      const title = document.createElement("strong");
      title.textContent = noteTitle(n);
      const rest = n.text.trim().split("\n").slice(1).join(" ");
      const prev = document.createElement("span");
      prev.className = "preview";
      prev.textContent = rest.length > 90 ? rest.slice(0, 87) + "…" : rest;
      body.append(w, title, prev);
      const del = document.createElement("button");
      del.type = "button";
      del.className = "del";
      del.setAttribute("aria-label", "Delete note");
      del.textContent = "✕";
      del.onclick = (e) => {
        e.stopPropagation();
        if (confirm("Delete this note?")) {
          deleteNote(n.id);
          renderNotes();
        }
      };
      li.append(body, del);
      li.onclick = () => {
        openNote(n.id);
        el.dlgNotes.close();
      };
      el.notesList.appendChild(li);
    }
  }

  async function exportNotes() {
    if (!notes.length) {
      toast("No notes to export yet");
      return;
    }
    const text = notes
      .map((n) => `${new Date(n.updated).toLocaleString()}\n${n.text.trim()}`)
      .join("\n\n————————\n\n");
    const name = `Kasa notes ${new Date().toISOString().slice(0, 10)}.txt`;
    const file = new File([text], name, { type: "text/plain" });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try {
        await navigator.share({ files: [file], title: "Kasa notes" });
        return;
      } catch (e) {
        if (e && e.name === "AbortError") return;
      }
    }
    const a = document.createElement("a");
    a.href = URL.createObjectURL(file);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }

  el.notesSearch.addEventListener("input", renderNotes);
  el.notesNew.addEventListener("click", () => {
    if (mode !== "note") setMode("note");
    newNote();
    el.dlgNotes.close();
  });
  el.notesExport.addEventListener("click", exportNotes);
  el.allNotes.addEventListener("click", () => openList());

  /* ---------------- modes ---------------- */
  function saveCurrent() {
    if (mode === "note") saveNote();
    else if (mode === "translate") saveTr();
    else saveDraft();
  }

  function setMode(next, opts = {}) {
    if (!opts.skipSave) saveCurrent();
    mode = next;
    store.set("mode", mode);
    const isNote = mode === "note", isTr = mode === "translate";
    document.body.dataset.mode = mode;
    el.modeMsg.setAttribute("aria-pressed", String(mode === "message"));
    el.modeNote.setAttribute("aria-pressed", String(isNote));
    el.modeTr.setAttribute("aria-pressed", String(isTr));
    el.noteMeta.hidden = !isNote;
    el.dirBar.hidden = !isTr;
    el.trPanel.hidden = !isTr;
    el.clear.textContent = isNote ? "New note" : "Clear";
    el.list.setAttribute("aria-label", isNote ? "My notes" : isTr ? "Recent translations" : "Recent messages");
    if (!opts.skipLoad) {
      el.text.value = isNote ? (currentNote() ? currentNote().text : "") : isTr ? tr.src : draft;
      if (isTr) el.out.value = tr.out;
    }
    renderDirection();
    if (isNote) renderNoteMeta();
    if (state === "idle") setStatus(idleHint());
  }

  function renderDirection() {
    const from = LANG_NAME[fromLang()], to = LANG_NAME[toLang()];
    el.dirFrom.textContent = from;
    el.dirTo.textContent = to;
    el.outLabel.textContent = to;
    updateListen();
    el.out.lang = toLang() === "tw" ? "ak" : "en";
    if (mode === "translate") {
      el.text.lang = fromLang() === "tw" ? "ak" : "en";
      el.text.placeholder =
        fromLang() === "tw"
          ? "Type or paste a Twi message, or hold the mic and speak Twi."
          : "Type or paste English, or hold the mic and speak English.";
      el.text.enterKeyHint = "go";
    } else {
      el.text.enterKeyHint = "done";
      el.text.lang = "ak";
      el.text.placeholder =
        mode === "note"
          ? "Hold the mic and speak your note in Twi. It saves by itself."
          : "Hold the mic and speak Twi. Your words appear here. Fix anything, then send.";
    }
  }

  function idleHint() {
    if (mode === "translate")
      return `Type, paste, or hold the mic to speak ${LANG_NAME[fromLang()]}`;
    return "Hold to talk · or tap once to start, tap again to stop";
  }

  el.modeMsg.addEventListener("click", () => mode !== "message" && setMode("message"));
  el.modeNote.addEventListener("click", () => mode !== "note" && setMode("note"));
  el.modeTr.addEventListener("click", () => mode !== "translate" && setMode("translate"));

  let saveTimer = 0;
  el.text.addEventListener("input", (e) => {
    if (mode === "message" && e.isTrusted && freshNext) setFresh(false); // you're editing it again
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveCurrent, 350);
  });
  el.text.addEventListener("keydown", (e) => {
    if (mode === "translate" && e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      el.text.blur();
      doTranslate();
    }
  });
  el.out.addEventListener("input", () => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveTr, 350);
  });

  /* ---------------- translate ---------------- */
  function saveTr() {
    if (mode !== "translate") return;
    tr.src = el.text.value;
    tr.out = el.out.value;
    store.set("tr", tr);
  }

  function addTranslation(entry) {
    if (translations[0] && translations[0].src === entry.src && translations[0].dir === entry.dir) translations.shift();
    translations.unshift(entry);
    translations = translations.slice(0, 50);
    store.set("translations", translations);
  }

  async function doTranslate() {
    const text = el.text.value.trim();
    if (!text) {
      toast(fromLang() === "tw" ? "Paste or speak a Twi message first." : "Type or speak some English first.");
      return;
    }
    if (state !== "idle") return;
    if (text.length > 2000) {
      setStatus("That's very long. Translate up to 2,000 characters at a time.", "error");
      return;
    }
    setState("processing");
    el.translate.disabled = true;
    setStatus(`Translating to ${LANG_NAME[toLang()]}…`);
    const dir = tr.dir;
    try {
      let out;
      if (DEMO) {
        await sleep(700);
        out = DEMO_TRANSLATIONS[dir];
      } else {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 30000);
        let res;
        try {
          res = await fetch(`${API}/translate`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Access-Code": settings.code || "" },
            body: JSON.stringify({ text, pair: dir }),
            signal: ctrl.signal,
          });
        } finally {
          clearTimeout(timer);
        }
        let body = {};
        try {
          body = await res.json();
        } catch {}
        if (res.status === 401) {
          setStatus("Enter your access code in Settings, then tap Translate.", "error");
          openSettings();
          return;
        }
        if (res.status === 429) {
          setStatus("Today's limit is used up. It resets tomorrow.", "error");
          return;
        }
        if (!res.ok) throw new Error(body.message || "Server error " + res.status);
        out = String(body.text || "");
      }
      out = out.normalize("NFC").trim();
      if (!out) {
        setStatus("No translation came back. Try rewording it.", "error");
        return;
      }
      if (mode === "translate" && tr.dir === dir) {
        el.out.value = out;
        saveTr();
      }
      addTranslation({ t: Date.now(), dir, src: text, out });
      setStatus(toLang() === "tw" ? "Translated ✓ Check it, then send." : "Translated ✓");
    } catch (err) {
      console.error(err);
      setStatus(
        navigator.onLine ? "Couldn't reach the translator. Tap Translate to try again." : "No internet. Tap Translate when you're back online.",
        "error"
      );
    } finally {
      el.translate.disabled = false;
      setState("idle");
    }
  }

  function englishVoice() {
    const voices = (window.speechSynthesis && speechSynthesis.getVoices()) || [];
    return (
      voices.find((v) => v.lang === "en-GB" && /premium|enhanced|natural/i.test(v.name)) ||
      voices.find((v) => v.lang === "en-GB") ||
      voices.find((v) => /^en/i.test(v.lang)) ||
      null
    );
  }
  function updateListen() {
    el.listen.hidden = !(mode === "translate" && toLang() === "en" && "speechSynthesis" in window);
  }
  el.listen.addEventListener("click", () => {
    const t = el.out.value.trim();
    if (!t) {
      toast("Nothing to read yet.");
      return;
    }
    if (speechSynthesis.speaking) {
      speechSynthesis.cancel();
      return;
    }
    const u = new SpeechSynthesisUtterance(t);
    const v = englishVoice();
    if (v) u.voice = v;
    u.lang = v ? v.lang : "en-GB";
    u.rate = 0.95;
    speechSynthesis.speak(u);
  });

  el.translate.addEventListener("click", () => {
    el.text.blur();
    doTranslate();
  });

  el.swap.addEventListener("click", () => {
    if (state !== "idle") return;
    saveTr();
    tr.dir = tr.dir === "tw-en" ? "en-tw" : "tw-en";
    // like other translators: the result becomes the new thing to translate
    if (tr.out.trim()) {
      const s0 = tr.src;
      tr.src = tr.out;
      tr.out = s0;
    }
    store.set("tr", tr);
    el.text.value = tr.src;
    el.out.value = tr.out;
    renderDirection();
    setStatus(idleHint());
  });

  el.paste.addEventListener("click", async () => {
    let clip = "";
    try {
      clip = (await navigator.clipboard.readText()) || "";
    } catch {}
    clip = clip.trim();
    if (!clip) {
      el.text.focus();
      toast("Press and hold in the box, then tap Paste.");
      return;
    }
    el.text.value = clip;
    el.out.value = "";
    saveTr();
    doTranslate();
  });

  /* ---------------- Twi letter keys ---------------- */
  let lastSel = [el.text.value.length, el.text.value.length];
  let keyBox = el.text; // the box the ɛ/ɔ keys type into
  [el.text, el.out].forEach((box) => {
    const remember = () => {
      keyBox = box;
      lastSel = [box.selectionStart, box.selectionEnd];
    };
    ["focus", "select", "keyup", "click", "input", "blur"].forEach((ev) => box.addEventListener(ev, remember));
  });

  document.querySelectorAll(".key").forEach((k) => {
    k.addEventListener("pointerdown", (e) => e.preventDefault()); // keep the keyboard open
    k.addEventListener("click", () => {
      const ch = k.dataset.ch;
      const box = mode === "translate" ? keyBox : el.text;
      const [s, e] =
        document.activeElement === box ? [box.selectionStart, box.selectionEnd] : box === keyBox ? lastSel : [box.value.length, box.value.length];
      box.setRangeText(ch, s, e, "end");
      box.focus({ preventScroll: true });
      keyBox = box;
      lastSel = [box.selectionStart, box.selectionEnd];
      box.dispatchEvent(new Event("input"));
    });
  });

  /* ---------------- mic button: hold-to-talk OR tap-tap ---------------- */
  let pressAt = 0, pressStartedIt = false;
  el.mic.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    if (state === "recording") {
      stopRecording();
      return;
    }
    if (state !== "idle") return;
    pressAt = performance.now();
    pressStartedIt = true;
    holding = true;
    try {
      el.mic.setPointerCapture(e.pointerId);
    } catch {}
    startRecording();
  });
  const release = () => {
    if (!pressStartedIt) return;
    pressStartedIt = false;
    const held = performance.now() - pressAt;
    if (state === "recording" && held > 500) stopRecording(); // it was a hold
    else holding = false; // it was a tap: keep listening until the next tap
    updateTimer();
  };
  el.mic.addEventListener("pointerup", release);
  el.mic.addEventListener("pointercancel", release);
  el.mic.addEventListener("contextmenu", (e) => e.preventDefault());
  el.mic.addEventListener("keydown", (e) => {
    if (e.key !== " " && e.key !== "Enter") return;
    e.preventDefault();
    holding = false;
    if (state === "recording") stopRecording();
    else if (state === "idle") startRecording();
  });

  el.retry.addEventListener("click", () => {
    if (lastWav && state === "idle") sendForText(lastWav);
  });

  document.addEventListener("visibilitychange", () => {
    if (document.hidden && state === "recording") stopRecording();
    if (document.hidden) saveCurrent();
  });

  /* ---------------- history (messages) ---------------- */
  function renderTranslations() {
    el.histList.replaceChildren();
    el.histEmpty.hidden = translations.length > 0;
    el.histEmpty.textContent = "Nothing yet. Your translations will appear here.";
    translations.forEach((h, idx) => {
      const li = document.createElement("li");
      const body = document.createElement("div");
      body.className = "body";
      const w = document.createElement("span");
      w.className = "when";
      w.textContent = when(h.t);
      const d = document.createElement("span");
      d.className = "tr-dir";
      d.textContent = h.dir === "tw-en" ? "Twi → English" : "English → Twi";
      w.appendChild(d);
      const src = document.createElement("span");
      src.className = "tr-src";
      src.textContent = h.src.length > 120 ? h.src.slice(0, 117) + "…" : h.src;
      body.append(w, src, document.createTextNode(h.out));
      const del = document.createElement("button");
      del.type = "button";
      del.className = "del";
      del.setAttribute("aria-label", "Delete");
      del.textContent = "✕";
      del.onclick = (e) => {
        e.stopPropagation();
        translations.splice(idx, 1);
        store.set("translations", translations);
        renderTranslations();
      };
      li.append(body, del);
      li.onclick = () => {
        tr = { dir: h.dir, src: h.src, out: h.out };
        store.set("tr", tr);
        setMode("translate", { skipSave: true });
        el.dlgHistory.close();
      };
      el.histList.appendChild(li);
    });
  }

  function renderHistory() {
    el.histList.replaceChildren();
    el.histEmpty.hidden = history.length > 0;
    el.histEmpty.textContent = "Nothing yet. Messages you copy or send will appear here.";
    history.forEach((h, idx) => {
      const li = document.createElement("li");
      const body = document.createElement("div");
      body.className = "body";
      const w = document.createElement("span");
      w.className = "when";
      w.textContent = when(h.t);
      body.append(w, document.createTextNode(h.text));
      const del = document.createElement("button");
      del.type = "button";
      del.className = "del";
      del.setAttribute("aria-label", "Delete");
      del.textContent = "✕";
      del.onclick = (e) => {
        e.stopPropagation();
        history.splice(idx, 1);
        store.set("history", history);
        renderHistory();
      };
      li.append(body, del);
      li.onclick = () => {
        if (mode !== "message") setMode("message");
        el.text.value = h.text;
        autoText = "";
        setFresh(false);
        saveDraft();
        el.dlgHistory.close();
      };
      el.histList.appendChild(li);
    });
  }
  el.histClear.addEventListener("click", () => {
    if (mode === "translate") {
      if (!translations.length || !confirm("Clear all recent translations?")) return;
      translations = [];
      store.set("translations", translations);
      renderTranslations();
      return;
    }
    if (!history.length || !confirm("Clear all recent messages?")) return;
    history = [];
    store.set("history", history);
    renderHistory();
  });

  function openList() {
    if (mode === "note") {
      saveNote();
      el.notesSearch.value = "";
      renderNotes();
      el.dlgNotes.showModal();
    } else if (mode === "translate") {
      saveTr();
      el.histTitle.textContent = "Recent translations";
      renderTranslations();
      el.dlgHistory.showModal();
    } else {
      el.histTitle.textContent = "Recent messages";
      renderHistory();
      el.dlgHistory.showModal();
    }
  }
  el.list.addEventListener("click", openList);

  /* ---------------- settings ---------------- */
  function renderDict() {
    el.dictList.replaceChildren();
    const entries = Object.entries(dict).sort((a, b) => b[1].n - a[1].n);
    if (!entries.length) {
      const li = document.createElement("li");
      li.className = "empty";
      li.textContent = "Nothing learned yet.";
      el.dictList.appendChild(li);
      return;
    }
    for (const [wrong, e] of entries) {
      const li = document.createElement("li");
      const left = document.createElement("span");
      const a = document.createElement("span");
      a.textContent = wrong;
      const arrow = document.createElement("span");
      arrow.className = "arrow";
      arrow.textContent = "→";
      const b = document.createElement("strong");
      b.textContent = e.to;
      left.append(a, arrow, b);
      if (e.n < 2) {
        const p = document.createElement("span");
        p.className = "pending";
        p.textContent = "  (seen once)";
        left.appendChild(p);
      }
      const del = document.createElement("button");
      del.type = "button";
      del.setAttribute("aria-label", "Forget this correction");
      del.textContent = "✕";
      del.onclick = () => {
        delete dict[wrong];
        store.set("dict", dict);
        renderDict();
      };
      li.append(left, del);
      el.dictList.appendChild(li);
    }
  }

  function openSettings() {
    el.setCode.value = settings.code;
    el.setDialect.value = settings.dialect;
    el.setTidy.value = settings.tidy;
    el.testResult.textContent = "";
    el.testResult.className = "hint";
    renderDict();
    if (!el.dlgSettings.open) el.dlgSettings.showModal();
  }

  function saveSettings() {
    settings = {
      code: el.setCode.value.trim(),
      dialect: el.setDialect.value,
      tidy: el.setTidy.value,
    };
    store.set("settings", settings);
  }
  [el.setCode, el.setDialect, el.setTidy].forEach((x) => x.addEventListener("change", saveSettings));
  el.setCode.addEventListener("input", saveSettings);
  el.dlgSettings.addEventListener("close", saveSettings);
  el.settings.addEventListener("click", openSettings);

  el.dictClear.addEventListener("click", () => {
    if (!Object.keys(dict).length || !confirm("Forget all learned corrections?")) return;
    dict = {};
    store.set("dict", dict);
    renderDict();
  });

  el.test.addEventListener("click", async () => {
    saveSettings();
    const show = (msg, ok) => {
      el.testResult.textContent = msg;
      el.testResult.className = "hint " + (ok ? "ok" : "bad");
    };
    if (DEMO) return show("Demo mode: no server address in config.js yet.", false);
    show("Checking…", true);
    try {
      const res = await fetch(`${API}/health`, { headers: { "X-Access-Code": settings.code || "" } });
      const j = await res.json();
      if (!j.ok) return show("The server answered, but something is wrong.", false);
      if (!j.codeValid) return show("Server reached ✓ but the access code isn't right.", false);
      const usage = j.limit ? ` (${j.used}/${j.limit} used today)` : "";
      show(`Connected ✓ Hello, ${j.name}${usage}`, true);
    } catch {
      show("Couldn't reach the server. Check the internet or the address in config.js.", false);
    }
  });

  // close sheets by tapping the dark area behind them
  [el.dlgSettings, el.dlgHistory, el.dlgNotes].forEach((d) =>
    d.addEventListener("click", (e) => {
      if (e.target === d) d.close();
    })
  );

  /* ---------------- start-up ---------------- */
  function init() {
    const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
    const standalone = window.navigator.standalone === true || matchMedia("(display-mode: standalone)").matches;
    if (isIOS && !standalone && !store.get("bannerDone", false)) el.banner.hidden = false;
    $("bannerClose").addEventListener("click", () => {
      el.banner.hidden = true;
      store.set("bannerDone", true);
    });
    el.demoTag.hidden = !DEMO;

    setState("idle");
    setMode(["note", "translate"].includes(mode) ? mode : "message", { skipSave: true });
    lastSel = [el.text.value.length, el.text.value.length];

    if (!DEMO && !settings.code) {
      setStatus("First time? Enter your access code in Settings.");
      setTimeout(openSettings, 400);
    }

    if ("serviceWorker" in navigator) {
      window.addEventListener("load", () => navigator.serviceWorker.register("sw.js").catch(() => {}));
    }
  }

  // exposed only for automated tests
  window.__kasa = { substitutions, applyDict: (t) => applyDict(t), learnFromEdit, encodeWav, resample, trimSilence };

  init();
})();

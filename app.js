/* ============================================================
   Spotify iPad Display — Pure ES5 for iOS 12.5.8 Safari
   Supports BOTH Local Mac Server AND GitHub Pages + ntfy.sh Relay
   ============================================================ */
(function () {
  "use strict";

  // DOM refs
  var bgLayerA = document.getElementById("bg-layer-a");
  var bgLayerB = document.getElementById("bg-layer-b");
  var artworkGlow = document.getElementById("artwork-glow");
  var connDot = document.getElementById("conn-dot");
  var toolbar = document.getElementById("toolbar");
  var btnOffsetMinus = document.getElementById("btn-offset-minus");
  var btnOffsetPlus = document.getElementById("btn-offset-plus");
  var offsetLabel = document.getElementById("offset-label");
  var btnToggleLyrics = document.getElementById("btn-toggle-lyrics");
  var btnAnim = document.getElementById("btn-anim");
  var btnTheme = document.getElementById("btn-theme");

  var setupView = document.getElementById("setup-view");
  var setupForm = document.getElementById("setup-form");
  var setupInput = document.getElementById("setup-input");

  var idleView = document.getElementById("idle-view");
  var idleClock = document.getElementById("idle-clock");
  var idleDate = document.getElementById("idle-date");
  var idleStatus = document.getElementById("idle-status");

  var playerView = document.getElementById("player-view");
  var artworkWrap = document.getElementById("artwork-wrap");
  var artworkImg = document.getElementById("artwork-img");
  var trackTitle = document.getElementById("track-title");
  var trackArtist = document.getElementById("track-artist");
  var trackAlbum = document.getElementById("track-album");
  var progressBar = document.getElementById("progress-bar");
  var progressFill = document.getElementById("progress-fill");
  var timeCurrent = document.getElementById("time-current");
  var timeRemaining = document.getElementById("time-remaining");
  var btnPrev = document.getElementById("btn-prev");
  var btnPlayPause = document.getElementById("btn-playpause");
  var btnNext = document.getElementById("btn-next");
  var iconPlay = document.getElementById("icon-play");
  var iconPause = document.getElementById("icon-pause");

  var lyricsScroll = document.getElementById("lyrics-scroll");
  var lyricsContent = document.getElementById("lyrics-content");

  // Detect local vs cloud relay mode
  function isLocalHost() {
    var h = window.location.hostname || "";
    if (!h || h === "localhost" || h === "127.0.0.1") return true;
    if (h.indexOf(".local") === h.length - 6) return true;
    if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h)) return true;
    return false;
  }

  function getSavedChannel() {
    var hash = (window.location.hash || "").replace(/^#/, "").trim();
    if (hash && /^[a-zA-Z0-9_-]{4,64}$/.test(hash)) {
      try { localStorage.setItem("sp_relay_channel", hash); } catch (e) {}
      return hash;
    }
    try {
      var saved = localStorage.getItem("sp_relay_channel");
      if (saved) return saved;
    } catch (e) {}
    return "";
  }

  var relayChannel = getSavedChannel();
  var useRelay = !isLocalHost() || (window.location.hash && window.location.hash.length > 4);

  var savedNoAnim = false;
  try { savedNoAnim = localStorage.getItem("sp_no_anim") === "1"; } catch (e) {}

  // State
  var state = {
    status: "not_running",
    track: null,
    lyrics: { type: "none", lines: [], plain: "" },
    lyricsTrackId: null,
    lyricsCache: {},
    syncedPosition: 0,
    syncedAtMs: Date.now(),
    currentTrackId: null,
    currentTitle: "",
    currentArtist: "",
    currentArtworkUrl: null,
    activeBgLayer: "a",
    activeLineIndex: -1,
    lyricNodes: [],
    showLyrics: true,
    oledMode: false,
    noAnim: savedNoAnim,
    lyricsOffset: 0.0,
    userScrollingUntil: 0,
    scrollAnimId: null,
    toolbarTimer: null,
    lastSecRendered: -1,
    lastPctRendered: ""
  };

  // ---- Utilities ----
  function formatTime(sec) {
    if (!sec || sec < 0 || isNaN(sec)) return "0:00";
    var total = Math.floor(sec);
    var m = Math.floor(total / 60);
    var s = total % 60;
    return m + ":" + (s < 10 ? "0" + s : s);
  }

  function pad2(n) {
    return n < 10 ? "0" + n : "" + n;
  }

  function updateClock() {
    var d = new Date();
    idleClock.textContent = pad2(d.getHours()) + ":" + pad2(d.getMinutes());
    var days = ["dimanche", "lundi", "mardi", "mercredi", "jeudi", "vendredi", "samedi"];
    var months = [
      "janvier", "février", "mars", "avril", "mai", "juin",
      "juillet", "août", "septembre", "octobre", "novembre", "décembre"
    ];
    idleDate.textContent = days[d.getDay()] + " " + d.getDate() + " " + months[d.getMonth()];
  }

  function getEstimatedPosition() {
    if (!state.track) return 0;
    var pos = state.syncedPosition;
    if (state.status === "playing") {
      pos += (Date.now() - state.syncedAtMs) / 1000.0;
    }
    if (pos < 0) pos = 0;
    if (state.track.duration && pos > state.track.duration) {
      pos = state.track.duration;
    }
    return pos;
  }

  function wakeToolbar() {
    toolbar.className = "toolbar awake";
    if (state.toolbarTimer) clearTimeout(state.toolbarTimer);
    state.toolbarTimer = setTimeout(function () {
      toolbar.className = "toolbar";
    }, 3500);
  }

  // ---- Smooth Scroll (instant in noAnim mode for max fluidity) ----
  function smoothScrollTo(el, targetTop, durationMs) {
    if (state.scrollAnimId) {
      cancelAnimationFrame(state.scrollAnimId);
      state.scrollAnimId = null;
    }
    if (state.noAnim) {
      el.scrollTop = targetTop;
      return;
    }
    var startTop = el.scrollTop;
    var diff = targetTop - startTop;
    if (Math.abs(diff) < 2) return;
    var startTime = Date.now();
    function step() {
      var elapsed = Date.now() - startTime;
      var t = Math.min(1, elapsed / durationMs);
      var eased = 1 - Math.pow(1 - t, 3);
      el.scrollTop = startTop + diff * eased;
      if (t < 1) {
        state.scrollAnimId = requestAnimationFrame(step);
      } else {
        state.scrollAnimId = null;
      }
    }
    state.scrollAnimId = requestAnimationFrame(step);
  }

  function setMarqueeText(el, baseClass, text) {
    el.className = baseClass;
    el.innerHTML = "";
    el.textContent = text || "—";

    // Measure overflow after layout
    var containerW = el.clientWidth;
    var contentW = el.scrollWidth;
    if (containerW > 0 && contentW > containerW + 4) {
      el.className = baseClass + " is-marquee";
      el.innerHTML = "";
      var track = document.createElement("span");
      track.className = "marquee-track";

      var item1 = document.createElement("span");
      item1.className = "marquee-item";
      item1.textContent = text;

      var item2 = document.createElement("span");
      item2.className = "marquee-item marquee-dup";
      item2.textContent = text;

      track.appendChild(item1);
      track.appendChild(item2);

      // Constant comfortable reading speed (~36px/sec)
      var durSec = Math.max(8, Math.round((contentW + 48) / 36));
      track.style.webkitAnimationDuration = durSec + "s";
      track.style.animationDuration = durSec + "s";

      el.appendChild(track);
    }
  }

  function refreshMarquees() {
    if (state.currentTitle) setMarqueeText(trackTitle, "track-title", state.currentTitle);
    if (state.currentArtist) setMarqueeText(trackArtist, "track-artist", state.currentArtist);
  }

  function updateBodyClasses() {
    var cls = state.oledMode ? "theme-oled" : "theme-ambient";
    cls += state.status === "playing" ? " is-playing" : " is-paused";
    if (state.noAnim) cls += " no-anim";
    document.body.className = cls;
    btnAnim.className = state.noAnim ? "tool-btn" : "tool-btn active";
  }

  // ---- Artwork Crossfade (lightweight single layer for iPad mini) ----
  function setArtwork(rawUrl) {
    if (!rawUrl || rawUrl === state.currentArtworkUrl) return;
    state.currentArtworkUrl = rawUrl;
    var imgUrl = useRelay ? rawUrl : ("/api/artwork?url=" + encodeURIComponent(rawUrl));
    artworkImg.src = imgUrl;
    if (!state.noAnim) {
      artworkGlow.style.backgroundImage = 'url("' + imgUrl + '")';
    }

    var nextLayer = state.activeBgLayer === "a" ? bgLayerB : bgLayerA;
    var prevLayer = state.activeBgLayer === "a" ? bgLayerA : bgLayerB;

    var preloader = new Image();
    preloader.onload = function () {
      nextLayer.style.backgroundImage = 'url("' + imgUrl + '")';
      nextLayer.className = "bg-layer visible";
      prevLayer.className = "bg-layer";
      state.activeBgLayer = state.activeBgLayer === "a" ? "b" : "a";
    };
    preloader.src = imgUrl;
  }

  // ---- Client-side LRC parser + LRCLIB fetcher (used in Cloud Relay mode) ----
  function parseLrc(lrcText) {
    var lines = [];
    if (!lrcText) return lines;
    var rawLines = lrcText.split(/\r?\n/);
    var tagRe = /\[(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?\]/g;
    for (var i = 0; i < rawLines.length; i++) {
      var raw = rawLines[i];
      var matches = [];
      var m;
      tagRe.lastIndex = 0;
      while ((m = tagRe.exec(raw)) !== null) {
        matches.push(m);
      }
      if (matches.length === 0) continue;
      var text = raw.replace(tagRe, "").replace(/^\s+|\s+$/g, "");
      for (var k = 0; k < matches.length; k++) {
        var mm = matches[k];
        var mins = parseInt(mm[1], 10);
        var secs = parseInt(mm[2], 10);
        var fracStr = mm[3] || "0";
        var frac = 0;
        if (fracStr.length === 1) frac = parseInt(fracStr, 10) / 10.0;
        else if (fracStr.length === 2) frac = parseInt(fracStr, 10) / 100.0;
        else frac = parseInt(fracStr.slice(0, 3), 10) / 1000.0;
        lines.push({ time: Math.round((mins * 60 + secs + frac) * 1000) / 1000, text: text });
      }
    }
    lines.sort(function (a, b) { return a.time - b.time; });
    return lines;
  }

  function cleanTrackTitle(title) {
    var cleaned = (title || "").replace(/\s*[\(\[].*?[\)\]]/g, "");
    cleaned = cleaned.replace(/\s+-\s+(remaster|radio edit|single|album|live|mono|stereo|deluxe|bonus|version|edit|acoustic|feat\.?).*$/i, "");
    cleaned = cleaned.replace(/^\s+|\s+$/g, "");
    return cleaned || title;
  }

  function xhrGetJson(url, cb) {
    var xhr = new XMLHttpRequest();
    xhr.open("GET", url, true);
    xhr.onreadystatechange = function () {
      if (xhr.readyState === 4) {
        if (xhr.status >= 200 && xhr.status < 300) {
          try {
            cb(null, JSON.parse(xhr.responseText));
          } catch (e) {
            cb(e, null);
          }
        } else {
          cb(new Error("HTTP " + xhr.status), null);
        }
      }
    };
    xhr.send();
  }

  function fetchLyricsClientSide(track) {
    var trackId = track.id;
    if (state.lyricsCache[trackId]) {
      state.lyricsTrackId = trackId;
      renderLyrics(state.lyricsCache[trackId]);
      return;
    }

    state.lyricsTrackId = trackId;
    renderLyrics({ type: "loading", lines: [], plain: "" });

    var primaryArtist = (track.artist || "").split(",")[0].replace(/^\s+|\s+$/g, "");
    var dur = Math.round(track.duration || 0);

    function finish(result) {
      state.lyricsCache[trackId] = result;
      if (state.currentTrackId === trackId) {
        state.lyricsTrackId = trackId;
        renderLyrics(result);
      }
    }

    function trySearch(qParams, onMiss) {
      var parts = [];
      for (var k in qParams) {
        if (qParams.hasOwnProperty(k)) {
          parts.push(encodeURIComponent(k) + "=" + encodeURIComponent(qParams[k]));
        }
      }
      xhrGetJson("https://lrclib.net/api/search?" + parts.join("&"), function (err, results) {
        if (!err && results && results.length > 0) {
          var synced = [];
          var plain = null;
          for (var i = 0; i < results.length; i++) {
            var r = results[i];
            if (r.syncedLyrics) synced.push(r);
            if (!plain && r.plainLyrics) plain = r.plainLyrics;
          }
          if (synced.length > 0) {
            synced.sort(function (a, b) {
              return Math.abs((a.duration || dur) - dur) - Math.abs((b.duration || dur) - dur);
            });
            if (Math.abs((synced[0].duration || dur) - dur) <= 18) {
              finish({ type: "synced", lines: parseLrc(synced[0].syncedLyrics), plain: "" });
              return;
            }
          }
          if (plain) {
            finish({ type: "plain", lines: [], plain: plain });
            return;
          }
        }
        onMiss();
      });
    }

    // 1. Exact /api/get
    var getUrl = "https://lrclib.net/api/get?track_name=" + encodeURIComponent(track.name || "") +
      "&artist_name=" + encodeURIComponent(primaryArtist) +
      "&album_name=" + encodeURIComponent(track.album || "") +
      "&duration=" + encodeURIComponent(dur);

    xhrGetJson(getUrl, function (err, data) {
      if (!err && data) {
        if (data.instrumental) {
          finish({ type: "instrumental", lines: [], plain: "" });
          return;
        }
        if (data.syncedLyrics) {
          finish({ type: "synced", lines: parseLrc(data.syncedLyrics), plain: "" });
          return;
        }
        if (data.plainLyrics) {
          finish({ type: "plain", lines: [], plain: data.plainLyrics });
          return;
        }
      }
      // 2. Search exact title + artist
      trySearch({ track_name: track.name || "", artist_name: primaryArtist }, function () {
        // 3. Search cleaned title + artist
        var cleaned = cleanTrackTitle(track.name || "");
        trySearch({ q: cleaned + " " + primaryArtist }, function () {
          finish({ type: "none", lines: [], plain: "" });
        });
      });
    });
  }

  // ---- Lyrics Rendering ----
  function updateLayoutLyricsClass() {
    var hasLyricsContent =
      state.showLyrics &&
      state.lyrics &&
      (state.lyrics.type === "synced" ||
        state.lyrics.type === "plain" ||
        state.lyrics.type === "loading");

    playerView.className = hasLyricsContent ? "player-view" : "player-view no-lyrics";
  }

  function renderLyrics(lyricsObj) {
    state.lyrics = lyricsObj || { type: "none", lines: [], plain: "" };
    state.activeLineIndex = -1;
    state.lyricNodes = [];
    lyricsContent.innerHTML = "";

    updateLayoutLyricsClass();

    if (state.lyrics.type === "loading") {
      var loadingEl = document.createElement("div");
      loadingEl.className = "lyric-placeholder";
      loadingEl.textContent = "Recherche des paroles…";
      lyricsContent.appendChild(loadingEl);
      return;
    }

    if (state.lyrics.type === "synced" && state.lyrics.lines && state.lyrics.lines.length > 0) {
      var frag = document.createDocumentFragment();
      for (var i = 0; i < state.lyrics.lines.length; i++) {
        (function (item) {
          var div = document.createElement("div");
          var isEmpty = !item.text || item.text.replace(/\s+/g, "") === "";
          div.className = isEmpty ? "lyric-line empty-beat" : "lyric-line";
          div.textContent = isEmpty ? "• • •" : item.text;
          div.onclick = function () {
            sendControl("seek", item.time);
          };
          frag.appendChild(div);
          state.lyricNodes.push(div);
        })(state.lyrics.lines[i]);
      }
      lyricsContent.appendChild(frag);
      lyricsScroll.scrollTop = 0;
      return;
    }

    if (state.lyrics.type === "plain" && state.lyrics.plain) {
      var plainEl = document.createElement("div");
      plainEl.className = "lyric-plain";
      plainEl.textContent = state.lyrics.plain;
      lyricsContent.appendChild(plainEl);
      lyricsScroll.scrollTop = 0;
      return;
    }
  }

  function syncActiveLyric(posSec) {
    if (state.lyrics.type !== "synced" || !state.lyrics.lines || state.lyrics.lines.length === 0) {
      return;
    }
    var adjusted = posSec + state.lyricsOffset;
    var lines = state.lyrics.lines;
    var idx = -1;
    for (var i = 0; i < lines.length; i++) {
      if (lines[i].time <= adjusted + 0.15) {
        idx = i;
      } else {
        break;
      }
    }

    if (idx === state.activeLineIndex) return;
    state.activeLineIndex = idx;

    for (var j = 0; j < state.lyricNodes.length; j++) {
      var node = state.lyricNodes[j];
      var isEmpty = !lines[j].text || lines[j].text.replace(/\s+/g, "") === "";
      var base = isEmpty ? "lyric-line empty-beat" : "lyric-line";
      var dist = Math.abs(j - idx);
      if (j === idx) {
        node.className = base + " active";
      } else if (j < idx) {
        node.className = dist === 1 ? (base + " past near") : (base + " past");
      } else {
        node.className = dist === 1 ? (base + " near") : base;
      }
    }

    if (idx >= 0 && state.lyricNodes[idx] && Date.now() > state.userScrollingUntil) {
      var activeEl = state.lyricNodes[idx];
      var containerH = lyricsScroll.clientHeight;
      var targetTop = activeEl.offsetTop - containerH * 0.36 + activeEl.offsetHeight * 0.5;
      if (targetTop < 0) targetTop = 0;
      smoothScrollTo(lyricsScroll, targetTop, 420);
    }
  }

  // ---- Apply Server Snapshot ----
  function applySnapshot(data, msgSentUnixSec) {
    if (!data) return;

    connDot.className = "conn-dot online";
    setupView.className = "setup-view hidden";
    state.status = data.status || "not_running";

    if (!data.track || (state.status !== "playing" && state.status !== "paused")) {
      playerView.className = "player-view hidden";
      idleView.className = "idle-view";
      bgLayerA.className = "bg-layer";
      bgLayerB.className = "bg-layer";
      state.track = null;
      state.currentTrackId = null;
      updateBodyClasses();

      if (data.error) {
        idleStatus.textContent = data.error;
      } else if (state.status === "stopped") {
        idleStatus.textContent = "Spotify est en pause / arrêté sur ton Mac.";
      } else {
        idleStatus.textContent = "Lance Spotify sur ton Mac pour afficher la musique ici.";
      }
      return;
    }

    idleView.className = "idle-view hidden";
    state.track = data.track;

    // Compensate latency (works both for local and for retained MQTT messages)
    var lagSec = 0;
    if (useRelay && data.serverTime) {
      var nowSec = Date.now() / 1000.0;
      lagSec = Math.max(0, Math.min(300, nowSec - data.serverTime));
    } else if (data.now && data.serverTime) {
      lagSec = Math.max(0, data.now - data.serverTime);
    }
    state.syncedPosition = data.track.position + (state.status === "playing" ? lagSec : 0);
    state.syncedAtMs = Date.now();

    // Play/Pause visual state (use style.display on <svg> for Safari strict mode)
    updateBodyClasses();
    if (state.status === "playing") {
      artworkWrap.className = "artwork-wrap";
      iconPlay.style.display = "none";
      iconPause.style.display = "block";
    } else {
      artworkWrap.className = "artwork-wrap paused";
      iconPlay.style.display = "block";
      iconPause.style.display = "none";
    }

    var trackChanged = data.track.id !== state.currentTrackId;
    var newTitle = data.track.name || "—";
    var newArtist = data.track.artist || "—";

    if (trackChanged) {
      state.currentTrackId = data.track.id;
      state.currentTitle = newTitle;
      state.currentArtist = newArtist;
      setMarqueeText(trackTitle, "track-title", newTitle);
      setMarqueeText(trackArtist, "track-artist", newArtist);
      trackAlbum.textContent = data.track.album || "";
      setArtwork(data.track.artworkUrl);
    } else {
      if (newTitle !== state.currentTitle) {
        state.currentTitle = newTitle;
        setMarqueeText(trackTitle, "track-title", newTitle);
      }
      if (newArtist !== state.currentArtist) {
        state.currentArtist = newArtist;
        setMarqueeText(trackArtist, "track-artist", newArtist);
      }
    }

    // Lyrics
    if (useRelay) {
      if (trackChanged || state.lyricsTrackId !== data.track.id) {
        fetchLyricsClientSide(data.track);
      } else {
        updateLayoutLyricsClass();
      }
    } else if (data.lyrics) {
      var lyricsChanged =
        data.lyricsTrackId !== state.lyricsTrackId ||
        data.lyrics.type !== state.lyrics.type ||
        (data.lyrics.lines && state.lyrics.lines && data.lyrics.lines.length !== state.lyrics.lines.length);

      if (lyricsChanged) {
        state.lyricsTrackId = data.lyricsTrackId;
        renderLyrics(data.lyrics);
      } else {
        updateLayoutLyricsClass();
      }
    } else {
      updateLayoutLyricsClass();
    }
  }

  // ---- Lightweight 5Hz UI Ticker (90% less CPU on iPad mini vs 60fps loop) ----
  function tick() {
    if (!state.track) return;
    var pos = getEstimatedPosition();
    var dur = state.track.duration || 1;
    var pct = Math.min(100, Math.max(0, (pos / dur) * 100)).toFixed(1) + "%";
    if (pct !== state.lastPctRendered) {
      state.lastPctRendered = pct;
      progressFill.style.width = pct;
    }
    var secFloor = Math.floor(pos);
    if (secFloor !== state.lastSecRendered) {
      state.lastSecRendered = secFloor;
      timeCurrent.textContent = formatTime(pos);
      timeRemaining.textContent = "-" + formatTime(Math.max(0, dur - pos));
    }
    syncActiveLyric(pos);
  }

  // ---- Controls ----
  function sendControl(action, value) {
    var payload = JSON.stringify({ action: action, value: value });
    if (useRelay && relayChannel) {
      mqttPublish("spdisp/" + relayChannel + "/cmd", payload);
    } else {
      var xhr = new XMLHttpRequest();
      xhr.open("POST", "/api/control", true);
      xhr.setRequestHeader("Content-Type", "application/json");
      xhr.send(payload);
    }
  }

  btnPlayPause.onclick = function () { sendControl("playpause"); };
  btnPrev.onclick = function () { sendControl("previous"); };
  btnNext.onclick = function () { sendControl("next"); };

  progressBar.onclick = function (e) {
    if (!state.track || !state.track.duration) return;
    var rect = progressBar.getBoundingClientRect();
    var x = e.clientX - rect.left;
    var ratio = Math.max(0, Math.min(1, x / rect.width));
    var target = ratio * state.track.duration;
    state.syncedPosition = target;
    state.syncedAtMs = Date.now();
    sendControl("seek", target);
  };

  btnToggleLyrics.onclick = function () {
    state.showLyrics = !state.showLyrics;
    btnToggleLyrics.className = state.showLyrics ? "tool-btn active" : "tool-btn";
    updateLayoutLyricsClass();
    wakeToolbar();
  };

  btnAnim.onclick = function () {
    state.noAnim = !state.noAnim;
    try { localStorage.setItem("sp_no_anim", state.noAnim ? "1" : "0"); } catch (e) {}
    if (!state.noAnim && state.currentArtworkUrl) {
      var imgUrl = useRelay ? state.currentArtworkUrl : ("/api/artwork?url=" + encodeURIComponent(state.currentArtworkUrl));
      artworkGlow.style.backgroundImage = 'url("' + imgUrl + '")';
    }
    updateBodyClasses();
    wakeToolbar();
  };

  btnTheme.onclick = function () {
    state.oledMode = !state.oledMode;
    updateBodyClasses();
    btnTheme.className = state.oledMode ? "tool-btn active" : "tool-btn";
    wakeToolbar();
  };

  function updateOffsetUI() {
    var sign = state.lyricsOffset > 0 ? "+" : "";
    offsetLabel.textContent = sign + state.lyricsOffset.toFixed(1) + "s";
  }

  btnOffsetMinus.onclick = function () {
    state.lyricsOffset = Math.round((state.lyricsOffset - 0.5) * 10) / 10;
    updateOffsetUI();
    wakeToolbar();
  };

  btnOffsetPlus.onclick = function () {
    state.lyricsOffset = Math.round((state.lyricsOffset + 0.5) * 10) / 10;
    updateOffsetUI();
    wakeToolbar();
  };

  lyricsScroll.addEventListener("touchstart", function () {
    state.userScrollingUntil = Date.now() + 4500;
  }, false);

  lyricsScroll.addEventListener("wheel", function () {
    state.userScrollingUntil = Date.now() + 4500;
  }, false);

  document.addEventListener("touchstart", wakeToolbar, false);
  document.addEventListener("mousemove", wakeToolbar, false);

  // ---- Connections ----
  var sse = null;
  var pollTimer = null;

  // Mode 1: Local Mac Server
  function fetchLocalStateOnce() {
    var xhr = new XMLHttpRequest();
    var q = state.lyricsTrackId ? "?lyricsTrackId=" + encodeURIComponent(state.lyricsTrackId) : "";
    xhr.open("GET", "/api/state" + q, true);
    xhr.onreadystatechange = function () {
      if (xhr.readyState === 4) {
        if (xhr.status === 200) {
          try { applySnapshot(JSON.parse(xhr.responseText)); } catch (e) {}
        } else {
          connDot.className = "conn-dot";
        }
      }
    };
    xhr.send();
  }

  function connectLocal() {
    fetchLocalStateOnce();
    if (typeof EventSource === "undefined") {
      if (!pollTimer) pollTimer = setInterval(fetchLocalStateOnce, 1200);
      return;
    }
    try {
      if (sse) sse.close();
      sse = new EventSource("/api/events");
      sse.onopen = function () {
        connDot.className = "conn-dot online";
        if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
      };
      sse.onmessage = function (ev) {
        try { applySnapshot(JSON.parse(ev.data)); } catch (e) {}
      };
      sse.onerror = function () {
        connDot.className = "conn-dot";
        if (!pollTimer) pollTimer = setInterval(fetchLocalStateOnce, 1200);
      };
    } catch (e) {
      if (!pollTimer) pollTimer = setInterval(fetchLocalStateOnce, 1200);
    }
  }

  // Mode 2: Cloud Relay (MQTT 3.1.1 over WebSocket on broker.emqx.io:8084)
  // Pure ES5, zero TextEncoder dependency -> 100% iOS 12.5.8 Safari compatible
  var mqttWs = null;
  var mqttPingTimer = null;
  var mqttReconnectTimer = null;
  var relayHeartbeatTimer = null;

  function utf8Encode(str) {
    var bin = unescape(encodeURIComponent(str));
    var arr = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return arr;
  }

  function utf8Decode(bytes) {
    var bin = "";
    for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    try {
      return decodeURIComponent(escape(bin));
    } catch (e) {
      return bin;
    }
  }

  function mqttEncodeLen(n) {
    var out = [];
    do {
      var b = n % 128;
      n = Math.floor(n / 128);
      if (n > 0) b |= 0x80;
      out.push(b);
    } while (n > 0);
    return out;
  }

  function mqttConcat(parts) {
    var total = 0;
    for (var i = 0; i < parts.length; i++) total += parts[i].length;
    var out = new Uint8Array(total);
    var offset = 0;
    for (var j = 0; j < parts.length; j++) {
      out.set(parts[j], offset);
      offset += parts[j].length;
    }
    return out;
  }

  function mqttStr(s) {
    var b = utf8Encode(s);
    var hdr = new Uint8Array([(b.length >> 8) & 0xff, b.length & 0xff]);
    return mqttConcat([hdr, b]);
  }

  function mqttBuildPacket(firstByte, body) {
    var lenBytes = new Uint8Array(mqttEncodeLen(body.length));
    return mqttConcat([new Uint8Array([firstByte]), lenBytes, body]);
  }

  function mqttPublish(topic, textPayload) {
    if (!mqttWs || mqttWs.readyState !== 1) return;
    var body = mqttConcat([mqttStr(topic), utf8Encode(textPayload)]);
    mqttWs.send(mqttBuildPacket(0x30, body));
  }

  function parseMqttIncoming(u8) {
    var idx = 0;
    while (idx < u8.length) {
      var first = u8[idx++];
      var pktType = first >> 4;
      var mult = 1;
      var remLen = 0;
      var b;
      do {
        if (idx >= u8.length) return;
        b = u8[idx++];
        remLen += (b & 0x7f) * mult;
        mult *= 128;
      } while ((b & 0x80) !== 0);

      var pktEnd = idx + remLen;
      if (pktEnd > u8.length) return;

      if (pktType === 2) {
        // CONNACK -> subscribe to state topic and ask Mac for fresh ping
        var subTopic = "spdisp/" + relayChannel + "/state";
        var subBody = mqttConcat([new Uint8Array([0, 1]), mqttStr(subTopic), new Uint8Array([0])]);
        mqttWs.send(mqttBuildPacket(0x82, subBody));
        connDot.className = "conn-dot online";
        mqttPublish("spdisp/" + relayChannel + "/cmd", JSON.stringify({ action: "ping" }));
      } else if (pktType === 3) {
        // PUBLISH
        var tLen = (u8[idx] << 8) | u8[idx + 1];
        var pStart = idx + 2 + tLen;
        var qos = (first >> 1) & 0x03;
        if (qos > 0) pStart += 2;
        var msgStr = utf8Decode(u8.subarray(pStart, pktEnd));
        try {
          applySnapshot(JSON.parse(msgStr));
        } catch (e) {}
      }
      idx = pktEnd;
    }
  }

  function connectRelay() {
    if (!relayChannel) {
      setupView.className = "setup-view";
      idleView.className = "idle-view hidden";
      playerView.className = "player-view hidden";
      return;
    }
    setupView.className = "setup-view hidden";

    if (mqttReconnectTimer) {
      clearTimeout(mqttReconnectTimer);
      mqttReconnectTimer = null;
    }
    if (mqttPingTimer) {
      clearInterval(mqttPingTimer);
      mqttPingTimer = null;
    }
    try {
      if (mqttWs) {
        mqttWs.onclose = null;
        mqttWs.onerror = null;
        mqttWs.close();
      }
    } catch (e) {}

    try {
      mqttWs = new WebSocket("wss://broker.emqx.io:8084/mqtt", ["mqtt"]);
      mqttWs.binaryType = "arraybuffer";

      mqttWs.onopen = function () {
        var cid = "spdisp-ipad-" + Math.floor(Math.random() * 1000000);
        var varHdr = new Uint8Array([0, 4, 77, 81, 84, 84, 4, 2, 0, 45]);
        var body = mqttConcat([varHdr, mqttStr(cid)]);
        mqttWs.send(mqttBuildPacket(0x10, body));

        mqttPingTimer = setInterval(function () {
          if (mqttWs && mqttWs.readyState === 1) {
            mqttWs.send(new Uint8Array([0xc0, 0x00]));
          }
        }, 25000);

        if (relayHeartbeatTimer) clearInterval(relayHeartbeatTimer);
        relayHeartbeatTimer = setInterval(function () {
          if (!document.hidden && mqttWs && mqttWs.readyState === 1) {
            mqttPublish("spdisp/" + relayChannel + "/cmd", JSON.stringify({ action: "heartbeat" }));
          }
        }, 25000);
      };

      mqttWs.onmessage = function (ev) {
        if (ev.data instanceof ArrayBuffer) {
          parseMqttIncoming(new Uint8Array(ev.data));
        }
      };

      mqttWs.onerror = function () {
        connDot.className = "conn-dot";
      };

      mqttWs.onclose = function () {
        connDot.className = "conn-dot";
        if (mqttPingTimer) {
          clearInterval(mqttPingTimer);
          mqttPingTimer = null;
        }
        if (relayHeartbeatTimer) {
          clearInterval(relayHeartbeatTimer);
          relayHeartbeatTimer = null;
        }
        mqttReconnectTimer = setTimeout(connectRelay, 3000);
      };
    } catch (e) {
      connDot.className = "conn-dot";
      mqttReconnectTimer = setTimeout(connectRelay, 4000);
    }
  }

  // Setup form submit
  setupForm.onsubmit = function (e) {
    e.preventDefault();
    var val = (setupInput.value || "").replace(/^\s+|\s+$/g, "");
    if (!val) return;
    relayChannel = val;
    try { localStorage.setItem("sp_relay_channel", val); } catch (err) {}
    window.location.hash = "#" + val;
    idleView.className = "idle-view";
    connectRelay();
  };

  window.addEventListener("resize", function () {
    setTimeout(refreshMarquees, 120);
  }, false);

  // Reconnect cleanly when iPad wakes from sleep
  document.addEventListener("visibilitychange", function () {
    if (!document.hidden) {
      if (useRelay) connectRelay();
      else connectLocal();
    }
  }, false);

  // Init
  updateBodyClasses();
  updateClock();
  setInterval(updateClock, 10000);
  if (useRelay) connectRelay();
  else connectLocal();
  setInterval(tick, 200);
})();

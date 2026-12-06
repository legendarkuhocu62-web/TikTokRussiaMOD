// ===== Публикация видео: у главного настоящий плеер, зрители получают его картинку и звук по WebRTC =====
(function () {
  if (window.__coYt) return;
  try { if (location.hostname === 'cobrowser.app') return; } catch (e) {}
  if (window.__coPubInstalled) return;
  window.__coPubInstalled = true;

  var ICE = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'turn:openrelay.metered.ca:80', username: 'openrelayproject', credential: 'openrelayproject' },
    { urls: 'turn:openrelay.metered.ca:443', username: 'openrelayproject', credential: 'openrelayproject' },
    { urls: 'turns:openrelay.metered.ca:443?transport=tcp', username: 'openrelayproject', credential: 'openrelayproject' }
  ];
  var peers = {};          // id зрителя -> { pc, senders, pending }
  var QUAL = {
    high:   { w: 1280, h: 720, br: 2500000, fps: 30 },
    medium: { w: 854,  h: 480, br: 1200000, fps: 24 },
    low:    { w: 640,  h: 360, br: 700000,  fps: 20 }
  };
  var curQ = 'high';
  var joins = {};          // id зрителя -> { n, t }: сколько раз просил подключиться
  var capVideo = null, capStream = null;

  function post(o) {
    try {
      var s = JSON.stringify(o);
      if (window.CoBridge && window.CoBridge.postMessage) window.CoBridge.postMessage(s);
      else if (window.CoNative && window.CoNative.postEvent) window.CoNative.postEvent(s);
    } catch (e) {}
  }
  function area(v) { try { var r = v.getBoundingClientRect(); return r.width * r.height; } catch (e) { return 0; } }
  function allVideos() {
    var out = Array.prototype.slice.call(document.getElementsByTagName('video'));
    if (out.length === 0) {
      // плеер может быть спрятан в shadow DOM
      try {
        var all = document.getElementsByTagName('*');
        for (var i = 0; i < all.length && i < 5000; i++) {
          var sr = all[i].shadowRoot;
          if (sr) { var vs = sr.querySelectorAll('video'); for (var j = 0; j < vs.length; j++) out.push(vs[j]); }
        }
      } catch (e) {}
    }
    return out;
  }
  // На страницах вроде VK лежит несколько одинаковых видео (подгруженные соседние ролики):
  // выбираем играющее, а если ничего не играет — то, где уже есть воспроизведение.
  function mainVideo() {
    var vs = allVideos(), best = null, bs = 0;
    for (var i = 0; i < vs.length; i++) {
      var v = vs[i], a = area(v);
      if (a < 6000) continue;
      var sc = a;
      if (!v.paused && !v.ended && v.readyState >= 2) sc += 1e9;
      else if (v.currentTime > 0) sc += 1e6;
      else if (v.readyState >= 2 || v.videoWidth > 0) sc += 1e4;
      if (sc > bs) { bs = sc; best = v; }
    }
    return best;
  }
  function relay(msg) {
    var fr = document.getElementsByTagName('iframe');
    for (var i = 0; i < fr.length; i++) { try { fr[i].contentWindow.postMessage(msg, '*'); } catch (e) {} }
  }

  // Один захват на видео: его же использует и проверка «можно ли снять картинку» (дорожки не останавливаем).
  function captureOf(v) {
    if (v === capVideo && capStream) return capStream;
    var st = v.captureStream(); // может бросить SecurityError для видео с чужого сервера
    capVideo = v;
    capStream = st;
    return st;
  }
  window.__coCapture = captureOf;
  function getCapture() {
    var v = mainVideo();
    if (!v || !v.captureStream) return null;
    try { return captureOf(v); } catch (e) { capVideo = null; capStream = null; return null; }
  }

  function attach(entry) {
    var s = getCapture();
    if (!s) return false;
    var tracks = s.getTracks();
    tracks.forEach(function (t) {
      var sender = entry.senders[t.kind];
      if (sender) { try { sender.replaceTrack(t); } catch (e) {} }
      else { try { entry.senders[t.kind] = entry.pc.addTrack(t, s); } catch (e) {} }
    });
    return tracks.length > 0;
  }

  function tune(entry) {
    var q = QUAL[curQ] || QUAL.high;
    try {
      entry.pc.getSenders().forEach(function (sd) {
        if (!sd.track || sd.track.kind !== 'video') return;
        var p = sd.getParameters();
        if (!p.encodings || !p.encodings.length) p.encodings = [{}];
        p.encodings[0].maxBitrate = q.br;
        p.encodings[0].maxFramerate = q.fps;
        var vw = (capVideo && capVideo.videoWidth) || q.w, vh = (capVideo && capVideo.videoHeight) || q.h;
        var scale = Math.max(1, vw / q.w, vh / q.h);
        p.encodings[0].scaleResolutionDownBy = scale;
        sd.setParameters(p).catch(function () {});
      });
    } catch (e) {}
  }

  // Аппаратный H.264 сильно легче для телефона главного, чем программный VP8.
  function preferH264(pc) {
    try {
      var caps = RTCRtpSender.getCapabilities('video');
      if (!caps || !caps.codecs) return;
      var h264 = caps.codecs.filter(function (c) { return /h264/i.test(c.mimeType); });
      if (!h264.length) return;
      var rest = caps.codecs.filter(function (c) { return !/h264/i.test(c.mimeType); });
      pc.getTransceivers().forEach(function (tr) {
        if (tr.sender && tr.sender.track && tr.sender.track.kind === 'video' && tr.setCodecPreferences) {
          tr.setCodecPreferences(h264.concat(rest));
        }
      });
    } catch (e) {}
  }

  function stop(id) {
    var e = peers[id];
    if (!e) return;
    delete peers[id];
    try { e.pc.close(); } catch (x) {}
  }

  function flushPending(entry) {
    var list = entry.pending.splice(0);
    list.forEach(function (c) { entry.pc.addIceCandidate(c).catch(function () {}); });
  }

  async function startFor(id, useH264) {
    stop(id);
    var pc = new RTCPeerConnection({ iceServers: ICE });
    var entry = { pc: pc, senders: {}, pending: [], remote: false };
    peers[id] = entry;
    pc.onicecandidate = function (e) { if (e.candidate) post({ k: 'rtc', to: id, type: 'ice', data: e.candidate.toJSON ? e.candidate.toJSON() : e.candidate }); };
    pc.onconnectionstatechange = function () {
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') { if (peers[id] === entry) stop(id); }
    };
    if (!attach(entry)) {
      stop(id);
      post({ k: 'rtc', to: id, type: 'nostream' });
      return;
    }
    if (useH264) preferH264(pc);
    var offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    tune(entry);
    post({ k: 'rtc', to: id, type: 'offer', data: { type: offer.type, sdp: offer.sdp } });
  }

  function handleRtc(m) {
    if (!m) return;
    if (m.type === 'join') {
      if (m.q && QUAL[m.q]) curQ = m.q;
      // если зритель просит снова в течение 25 секунд, значит прошлая попытка не удалась: пробуем без H.264
      var j = joins[m.from] || { n: 0, t: 0 };
      if (Date.now() - j.t > 25000) j.n = 0;
      j.n++; j.t = Date.now(); joins[m.from] = j;
      if (mainVideo()) startFor(m.from, j.n < 2).catch(function () {});
      else post({ k: 'rtc', to: m.from, type: 'nostream' });
    } else if (m.type === 'quality') {
      if (m.q && QUAL[m.q]) { curQ = m.q; Object.keys(peers).forEach(function (id) { tune(peers[id]); }); }
    } else if (m.type === 'answer') {
      var e = peers[m.from];
      if (e) {
        e.pc.setRemoteDescription(m.data).then(function () { e.remote = true; flushPending(e); }).catch(function () {});
      }
    } else if (m.type === 'ice') {
      var e2 = peers[m.from];
      if (e2) {
        if (e2.remote) e2.pc.addIceCandidate(m.data).catch(function () {});
        else e2.pending.push(m.data);
      }
    } else if (m.type === 'leave') {
      stop(m.from);
    }
  }

  window.__coRtcIn = function (m) { handleRtc(m); relay({ __co: 3, m: m }); };
  window.addEventListener('message', function (e) {
    var d = e.data;
    if (d && typeof d === 'object' && d.__co === 3 && d.m) { handleRtc(d.m); relay(d); }
  }, false);

  // Видео сменилось (новая серия, реклама): подставляем новые дорожки уже подключённым зрителям.
  function onVideoChange(e) {
    var v = e.target;
    if (!v || v.tagName !== 'VIDEO' || v !== mainVideo()) return;
    if (Object.keys(peers).length === 0) return;
    if (v !== capVideo) { capVideo = null; capStream = null; }
    Object.keys(peers).forEach(function (id) { attach(peers[id]); });
  }
  ['loadedmetadata', 'playing'].forEach(function (n) { document.addEventListener(n, onVideoChange, true); });
})();

(function () {
  // Внутри официального плеера YouTube синхронизацией занимается его собственный API (yt.html).
  if (window.__coYt) return;
  try { if (location.hostname === 'cobrowser.app') return; } catch (e) {}
  try {
    if (/(^|\.)youtube(-nocookie)?\.com$/.test(location.hostname) && /^\/embed\//.test(location.pathname)) return;
  } catch (e) {}
  if (window.__coInstalled) return;
  window.__coInstalled = true;

  var suppressUntil = 0;
  var lastCmd = null, lastCmdAt = 0, lastApplied = true, pollT = null;
  var MIN_AREA = 6000; // игнорируем маленькие превью-ролики

  function post(o) {
    try {
      var s = JSON.stringify(o);
      if (window.CoBridge && window.CoBridge.postMessage) window.CoBridge.postMessage(s);
      else if (window.CoNative && window.CoNative.postEvent) window.CoNative.postEvent(s);
    } catch (e) {}
  }

  function area(v) {
    try { var r = v.getBoundingClientRect(); return r.width * r.height; } catch (e) { return 0; }
  }

  function allVideos() {
    var out = Array.prototype.slice.call(document.getElementsByTagName('video'));
    if (out.length === 0) {
      // плеер может быть спрятан в shadow DOM
      try {
        var all = document.getElementsByTagName('*');
        for (var i = 0; i < all.length && i < 5000; i++) {
          var sr = all[i].shadowRoot;
          if (sr) { var vs = sr.querySelectorAll('video'); for (var j = 0; j < vs.length; j++) out.push(vs[j]); }
        }
      } catch (e) {}
    }
    return out;
  }
  function mainVideo() {
    var vs = allVideos(), best = null, bs = 0;
    for (var i = 0; i < vs.length; i++) {
      var v = vs[i], a = area(v);
      if (a < MIN_AREA) continue;
      var sc = a;
      if (!v.paused && !v.ended && v.readyState >= 2) sc += 1e9;
      else if (v.currentTime > 0) sc += 1e6;
      else if (v.readyState >= 2 || v.videoWidth > 0) sc += 1e4;
      if (sc > bs) { bs = sc; best = v; }
    }
    return best;
  }

  function relay(msg) {
    var fr = document.getElementsByTagName('iframe');
    for (var i = 0; i < fr.length; i++) {
      try { fr[i].contentWindow.postMessage(msg, '*'); } catch (e) {}
    }
  }

  function safePlay(v) {
    try {
      var p = v.play();
      if (p && p.catch) p.catch(function () { post({ k: 'blocked' }); });
    } catch (e) {}
  }

  function tryApply() {
    if (!lastCmd || lastApplied) return;
    var age = (Date.now() - lastCmdAt) / 1000;
    if (age > 60) { lastCmd = null; lastApplied = true; return; }
    var v = mainVideo();
    if (!v) { schedulePoll(); return; }
    var c = lastCmd;
    var t = (c.time || 0) + ((c.a === 'play' || c.a === 'tick') ? age : 0);
    suppressUntil = Date.now() + 1500;
    if (c.a === 'pause') {
      v.pause();
      if (Math.abs(v.currentTime - t) > 0.5) v.currentTime = t;
    } else if (c.a === 'play') {
      if (Math.abs(v.currentTime - t) > 0.7) v.currentTime = t;
      safePlay(v);
    } else if (c.a === 'seek') {
      v.currentTime = t;
    } else if (c.a === 'tick') {
      if (Math.abs(v.currentTime - t) > 2) v.currentTime = t;
      if (v.paused) safePlay(v);
    }
    lastApplied = true;
  }

  function schedulePoll() {
    if (pollT) return;
    pollT = setInterval(function () {
      if (!lastCmd || lastApplied) { clearInterval(pollT); pollT = null; return; }
      tryApply();
    }, 700);
  }

  function handle(c) {
    lastCmd = c; lastCmdAt = Date.now(); lastApplied = false;
    relay({ __co: 1, cmd: c });
    tryApply();
  }

  window.__coCmd = handle;

  window.addEventListener('message', function (e) {
    var d = e.data;
    if (!d || typeof d !== 'object') return;
    if (d.__co === 1 && d.cmd) {
      handle(d.cmd);
    } else if (d.__co === 2 && lastCmd && e.source) {
      var age = (Date.now() - lastCmdAt) / 1000;
      var c = { a: lastCmd.a, time: (lastCmd.time || 0) + ((lastCmd.a === 'play' || lastCmd.a === 'tick') ? age : 0) };
      try { e.source.postMessage({ __co: 1, cmd: c }, '*'); } catch (x) {}
    }
  }, false);

  // Поздно созданный iframe спрашивает у родителя последнюю команду.
  if (window !== window.top) {
    try { window.parent.postMessage({ __co: 2 }, '*'); } catch (e) {}
  }

  function onMedia(e) {
    var v = e.target;
    if (!v || v.tagName !== 'VIDEO') return;
    if (Date.now() < suppressUntil) return;
    if (area(v) < MIN_AREA) return;
    if (e.type === 'pause' && (v.ended || v.seeking)) return;
    var a = e.type === 'play' ? 'play' : (e.type === 'pause' ? 'pause' : 'seek');
    post({ k: 'media', a: a, time: v.currentTime });
  }
  ['play', 'pause', 'seeked'].forEach(function (n) { document.addEventListener(n, onMedia, true); });

  // Появился новый плеер (или его запустили): просим приложение подтянуть его к состоянию комнаты.
  var seen = typeof WeakSet === 'function' ? new WeakSet() : null;
  function onReadyEv(e) {
    var v = e.target;
    if (!v || v.tagName !== 'VIDEO') return;
    if (area(v) < MIN_AREA) return;
    if (seen) { if (seen.has(v)) return; seen.add(v); }
    post({ k: 'ready' });
  }
  ['loadedmetadata', 'playing', 'play'].forEach(function (n) { document.addEventListener(n, onReadyEv, true); });

  // ===== Зеркалирование интерфейса во всех документах, включая iframe =====
  (function installUiMirror() {
    var uiSuppress = 0, scrollT = null;
    function postUp(d) {
      if (window !== window.top) {
        try { window.parent.postMessage({ __co: 'ui-up', data: d }, '*'); } catch (e) {}
      } else {
        post({ k: 'ui', e: d.e, sel: d.sel || '', nx: d.nx, ny: d.ny, y: d.y, val: d.val, tag: d.tag, nested: !!d.nested });
      }
    }
    function cssPath(el) {
      var parts = [];
      while (el && el.nodeType === 1 && el !== document.documentElement) {
        var part = el.nodeName.toLowerCase();
        if (el.id && /^[A-Za-z][\\w-]*$/.test(el.id) && document.querySelectorAll('#' + el.id).length === 1) {
          parts.unshift('#' + el.id); break;
        }
        var idx = 1, sib = el;
        while ((sib = sib.previousElementSibling)) if (sib.nodeName === el.nodeName) idx++;
        parts.unshift(part + ':nth-of-type(' + idx + ')');
        el = el.parentElement;
      }
      return parts.join(' > ');
    }
    function scrollInfo(target) {
      var root = target === document || target === document.documentElement || target === document.body;
      var el = root ? document.documentElement : target;
      var max = Math.max(1, (el.scrollHeight || 0) - (root ? window.innerHeight : el.clientHeight));
      var pos = root ? (window.pageYOffset || el.scrollTop || 0) : el.scrollTop;
      return { e: 'scroll', sel: root ? '' : cssPath(el), nested: !root, y: Math.max(0, Math.min(1, pos / max)) };
    }
    function ripple(x, y) {
      try {
        var d = document.createElement('div');
        d.style.cssText = 'position:fixed;z-index:2147483647;pointer-events:none;width:46px;height:46px;margin:-23px 0 0 -23px;border-radius:50%;border:3px solid #a78bfa;background:rgba(124,58,237,.35);left:' + x + 'px;top:' + y + 'px;transition:transform .55s ease-out,opacity .55s ease-out;transform:scale(.4);opacity:1';
        (document.body || document.documentElement).appendChild(d);
        requestAnimationFrame(function(){ requestAnimationFrame(function(){ d.style.transform='scale(1.7)'; d.style.opacity='0'; }); });
        setTimeout(function(){ if(d.parentNode)d.parentNode.removeChild(d); },800);
      } catch(e) {}
    }
    function apply(d) {
      if (!d) return;
      try {
        if (d.e === 'scroll') {
          var el = null;
          if (d.nested && d.sel) { try { el = document.querySelector(d.sel); } catch(e) {} }
          var root = !el;
          if (root) el = document.scrollingElement || document.documentElement;
          var max = Math.max(0, el.scrollHeight - (root ? window.innerHeight : el.clientHeight));
          uiSuppress = Date.now() + 600;
          if (root) window.scrollTo(0, Math.round((d.y || 0) * max));
          else el.scrollTop = Math.round((d.y || 0) * max);
        } else if (d.e === 'click') {
          var x = (d.nx || 0.5) * window.innerWidth, y = (d.ny || 0.5) * window.innerHeight;
          ripple(x,y);
          var el = null;
          try { el = d.sel ? document.querySelector(d.sel) : null; } catch(e) {}
          if (!el) el = document.elementFromPoint(x,y);
          if (!el) return;
          var a = el.closest ? el.closest('a[href]') : null;
          if (!d.frame && a && /^https?:/i.test(a.href)) return;
          el.click();
        } else if (d.e === 'input') {
          var f = null; try { f = d.sel ? document.querySelector(d.sel) : null; } catch(e) {}
          if (f && 'value' in f && !/password|file/i.test(f.type || '')) {
            var proto = f.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype :
              (f.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype);
            var desc = Object.getOwnPropertyDescriptor(proto, 'value');
            if (desc && desc.set) desc.set.call(f, d.val); else f.value = d.val;
            f.dispatchEvent(new Event('input',{bubbles:true}));
            f.dispatchEvent(new Event('change',{bubbles:true}));
          }
        }
      } catch(e) {}
    }
    window.addEventListener('scroll', function(e) {
      if (!window.__coCtl || Date.now() < uiSuppress || scrollT) return;
      var target = e.target || document;
      scrollT = setTimeout(function(){ scrollT=null; postUp(scrollInfo(target)); }, 140);
    }, true);
    document.addEventListener('click', function(e) {
      if (!window.__coCtl || !e.isTrusted) return;
      var t = e.target;
      var ac = t && t.closest ? t.closest('a[href]') : null;
      postUp({e:'click',sel:cssPath(t),nx:e.clientX/window.innerWidth,ny:e.clientY/window.innerHeight,frame:window!==window.top});
    }, true);
    function onValue(e) {
      if (!window.__coCtl || !e.isTrusted) return;
      var t=e.target;
      if (!t || !/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)) return;
      var ty=(t.type||'').toLowerCase(), ac=(t.getAttribute('autocomplete')||'').toLowerCase();
      if (ty==='password'||ty==='file'||ac.indexOf('cc-')===0||ac.indexOf('password')>=0) return;
      postUp({e:'input',sel:cssPath(t),val:String(t.value).slice(0,500)});
    }
    document.addEventListener('input',onValue,true);
    document.addEventListener('change',onValue,true);
    window.__coUi = function(d) {
      apply(d);
      if (window === window.top) {
        var fr=document.getElementsByTagName('iframe');
        for(var i=0;i<fr.length;i++) try { fr[i].contentWindow.postMessage({__co:'ui-down',data:d},'*'); } catch(e) {}
      }
    };
    window.addEventListener('message',function(e) {
      var m=e.data;
      if (!m || typeof m!=='object') return;
      if (m.__co==='ui-up' && m.data) {
        if (window!==window.top) { try { window.parent.postMessage(m,'*'); } catch(x) {} }
        else { var d=m.data;
        post({k:'ui',e:d.e,sel:d.sel||'',nx:d.nx,ny:d.ny,y:d.y,val:d.val,nested:!!d.nested,frame:!!d.frame}); }
      } else if (m.__co==='ui-down' && window!==window.top && m.data) {
        apply(m.data);
        var fr=document.getElementsByTagName('iframe');
        for(var j=0;j<fr.length;j++) try { fr[j].contentWindow.postMessage(m,'*'); } catch(x) {}
      }
    },false);
  })();

  // Сообщаем приложению, что на странице играет видео, и как его передавать зрителям:
  // 'capture' — снять картинку и звук прямо с плеера (WebRTC); 'direct' — снять нельзя (видео с чужого сервера
  // без разрешения), тогда зрителю отдаётся прямой адрес файла; 'none' — передать нечем.
  function canCapture(v) {
    try {
      if (!v.captureStream) return false;
      var st = window.__coCapture ? window.__coCapture(v) : v.captureStream();
      return st.getTracks().length > 0;
    } catch (e) { return false; }
  }
  function reportSrc(v) {
    if (mainVideo() !== v) return;          // подгруженные «соседние» ролики не считаем
    if (v.readyState < 2) return;           // данных ещё нет — проверять рано
    var d = v.duration;
    var src = v.currentSrc || v.src || '';
    var isHttp = /^https?:/i.test(src);
    var mode = canCapture(v) ? 'capture' : (isHttp ? 'direct' : 'none');
    post({ k: 'src', url: src, mode: mode, dur: isFinite(d) ? d : 0, page: location.href });
  }
  ['loadedmetadata', 'durationchange', 'playing'].forEach(function (n) {
    document.addEventListener(n, function (e) {
      var v = e.target;
      if (!v || v.tagName !== 'VIDEO' || area(v) < MIN_AREA) return;
      reportSrc(v);
    }, true);
  });

  // Страховка: раз в 1,5 секунды ищем играющее видео сами (если события до нас не дошли).
  var hookedVideos = typeof WeakSet === 'function' ? new WeakSet() : null;
  var lastReported = null;
  function hookShadowVideo(v) {
    if (!hookedVideos || hookedVideos.has(v)) return;
    hookedVideos.add(v);
    var root = v.getRootNode ? v.getRootNode() : null;
    if (!root || !root.host) return; // обычные видео уже ловятся на уровне документа
    ['play', 'pause', 'seeked'].forEach(function (n) { v.addEventListener(n, onMedia, true); });
    ['loadedmetadata', 'playing', 'play'].forEach(function (n) { v.addEventListener(n, onReadyEv, true); });
    ['loadedmetadata', 'durationchange', 'playing'].forEach(function (n) {
      v.addEventListener(n, function () { if (area(v) >= MIN_AREA) reportSrc(v); }, true);
    });
  }
  setInterval(function () {
    var v = mainVideo();
    if (!v) return;
    hookShadowVideo(v);
    if (!v.paused && !v.ended && v.readyState >= 2 && v !== lastReported) {
      lastReported = v;
      reportSrc(v);
    }
  }, 1500);

  // Раз в 5 секунд сообщаем позицию — приложение решает, рассылать ли её.
  setInterval(function () {
    var v = mainVideo();
    if (v && !v.paused && Date.now() > suppressUntil) post({ k: 'pos', time: v.currentTime, dur: isFinite(v.duration) ? v.duration : 0 });
  }, 5000);
})();

// ===== Диагностика: что видит скрипт в каждом кадре страницы =====
(function () {
  try { if (location.hostname === 'cobrowser.app') return; } catch (e) {}
  if (window.__coDiagInstalled) return;
  window.__coDiagInstalled = true;
  function info() {
    var vs = document.getElementsByTagName('video'), arr = [];
    for (var i = 0; i < vs.length && i < 5; i++) {
      var v = vs[i], r = v.getBoundingClientRect();
      arr.push({ w: Math.round(r.width), h: Math.round(r.height), paused: v.paused, rs: v.readyState, ct: Math.round(v.currentTime), tr: (v.srcObject ? 1 : 0),
        src: (v.currentSrc || '').slice(0, 50), cors: !!v.crossOrigin });
    }
    var loc = '';
    try { loc = location.hostname + location.pathname.slice(0, 30); } catch (e) {}
    return { k: 'diag', loc: loc, top: window === window.top, iframes: document.getElementsByTagName('iframe').length,
      bridge: !!(window.CoBridge || window.CoNative), videos: arr };
  }
  function send() {
    try {
      var s = JSON.stringify(info());
      if (window.CoBridge && window.CoBridge.postMessage) window.CoBridge.postMessage(s);
      else if (window.CoNative && window.CoNative.postEvent) window.CoNative.postEvent(s);
    } catch (e) {}
  }
  function relay(msg) {
    var fr = document.getElementsByTagName('iframe');
    for (var i = 0; i < fr.length; i++) { try { fr[i].contentWindow.postMessage(msg, '*'); } catch (e) {} }
  }
  window.__coDiag = function () { send(); relay({ __co: 4 }); };
  window.addEventListener('message', function (e) {
    var d = e.data;
    if (d && typeof d === 'object' && d.__co === 4) { send(); relay(d); }
  }, false);
})();

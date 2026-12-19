/* WebTV Window: дополнения для веб-плееров с функциями hlsPlayStream / showChannelInfoAndEpg.
 *
 * Включаются автоматически, только если эти функции найдены на странице (иначе скрипт ничего не делает).
 *  1. Запоминает последнюю запущенную передачу (канал, группа, день/время/название) в localStorage
 *     профиля и при следующем запуске открывает её; не нашлась - онлайн последнего канала.
 *  2. Шкала прогресса под видео показывает всю передачу целиком (по программе передач),
 *     а не окно загруженного куска; клик по шкале перематывает в пределах доступного.
 * Параметры приходят из window.__WTW_OPTS: {resume, programBar, debug}.
 */
(function () {
  'use strict';
  if (window.__wtwExtras) return;
  window.__wtwExtras = true;

  var OPTS = Object.assign({ resume: true, programBar: true, debug: false }, window.__WTW_OPTS || {});
  var LS_KEY = 'wtw_last';
  var LS_BAR = 'wtw_bar_off';

  function log() {
    if (OPTS.debug) console.log.apply(console, ['WTW'].concat([].slice.call(arguments)));
  }
  function waitFor(cond, timeoutMs, cb) {
    var t0 = Date.now();
    (function tick() {
      var ok = false;
      try { ok = !!cond(); } catch (e) { ok = false; }
      if (ok) return cb(true);
      if (Date.now() - t0 > timeoutMs) return cb(false);
      setTimeout(tick, 300);
    })();
  }
  function adapterReady() {
    return typeof window.hlsPlayStream === 'function' &&
           typeof window.showChannelInfoAndEpg === 'function' &&
           typeof window.showGroupChannels === 'function' &&
           typeof window.copyTelecastInfoUnderVideo === 'function' && window.jQuery;
  }

  /* ------------------------------------------------------------ состояние */
  var restoring = false, abortRestore = false;
  var lastMode = null, lastModeAt = 0;
  var cur = { mode: null, rowId: null };     // что играет сейчас

  function getSaved() {
    try { return JSON.parse(localStorage.getItem(LS_KEY) || 'null'); } catch (e) { return null; }
  }
  function putSaved(o) {
    try { localStorage.setItem(LS_KEY, JSON.stringify(o)); } catch (e) {}
  }
  function chanData() {
    try { return lastLoadedChannelsList['id.' + curChannelsGroupId]['id.' + curOpenedChannelId] || {}; }
    catch (e) { return {}; }
  }
  function saveLive() {
    var d = chanData();
    cur = { mode: 'live', rowId: null };
    if (!OPTS.resume || restoring) return;
    putSaved({ v: 1, mode: 'live', channelId: curOpenedChannelId, groupId: curChannelsGroupId,
               channelName: d.channelName || '', savedAt: Date.now() });
    log('saved live', curOpenedChannelId);
  }
  function rowInfo(id) {
    var row = document.getElementById('epg-row-' + id);
    if (!row) return null;
    var tab = row.closest('.epgDayTabs'), dm = tab && /epgDayTab-(\d\d-\d\d)/.exec(tab.className);
    var tm = /(\d{1,2}:\d{2})\s*[-\u2013]\s*(\d{1,2}:\d{2})/.exec((document.getElementById('epg-time-' + id) || {}).textContent || '');
    var tt = document.getElementById('epg-prTitle-' + id);
    return { row: row, dayKey: dm ? dm[1] : '', prStart: tm ? tm[1] : '', prStop: tm ? tm[2] : '',
             title: tt ? tt.textContent.trim() : '', isNow: !!row.querySelector('.efirLabel') };
  }
  function saveArchive(id) {
    var ri = rowInfo(id), d = chanData();
    cur = { mode: 'archive', rowId: id };
    if (!OPTS.resume || restoring || !ri) return;
    putSaved({ v: 1, mode: 'archive', channelId: curOpenedChannelId, groupId: curChannelsGroupId,
               channelName: d.channelName || '', rowId: id, dayKey: ri.dayKey, prStart: ri.prStart,
               prStop: ri.prStop, title: ri.title, isNow: ri.isNow, savedAt: Date.now() });
    log('saved archive', id, ri.prStart, ri.title);
  }

  function maskUrl(u) {
    try {
      var x = new URL(u, location.href);
      var names = []; x.searchParams.forEach(function (v, k) { names.push(k); });
      return x.protocol + '//' + x.host + x.pathname.replace(/[0-9a-f]{16,}/gi, '<hex>').replace(/\d{6,}/g, '<n>') +
             (names.length ? ' ?' + names.join('&') : '');
    } catch (e) { return 'bad-url'; }
  }

  function hookPlayer() {
    var _hps = window.hlsPlayStream;
    window.hlsPlayStream = function (url, poster) {
      lastMode = poster ? 'live' : 'archive';
      lastModeAt = Date.now();
      if (OPTS.debug) log('hlsPlayStream', lastMode, maskUrl(url));
      var r = _hps.apply(this, arguments);
      if (lastMode === 'live') saveLive();
      return r;
    };
    var _cp = window.copyTelecastInfoUnderVideo;
    window.copyTelecastInfoUnderVideo = function (id) {
      var r = _cp.apply(this, arguments);
      if (lastMode === 'archive' && Date.now() - lastModeAt < 1500) saveArchive(id);
      return r;
    };
    document.addEventListener('click', function (e) {
      if (restoring && e.isTrusted) abortRestore = true;     // человек вмешался - не мешаем
    }, true);
  }

  /* ------------------------------------------------------------ восстановление */
  function findRow(st) {
    var ri = st.rowId && rowInfo(st.rowId);
    if (ri && ri.row.getAttribute('onclick')) return st.rowId;
    // запасной вариант: то же время начала и название в тот же день
    var rows = document.querySelectorAll('#epg-days-data-tabs .epgRows');
    for (var i = 0; i < rows.length; i++) {
      var id = rows[i].id.replace('epg-row-', ''), r = rowInfo(id);
      if (r && r.dayKey === st.dayKey && r.prStart === st.prStart && r.title === st.title &&
          rows[i].getAttribute('onclick')) return id;
    }
    return null;
  }
  function restore() {
    var st = getSaved();
    if (!st || !st.channelId) return;
    restoring = true; abortRestore = false;
    var finish = function (why) { restoring = false; log('restore:', why); };
    var $ = window.jQuery;

    waitFor(function () {
      return window.apiToken && $('#wpWorkLayer').is(':visible') &&
             $('#channels-groups-list button').length > 0 && !$('#channels-groups-list .skeleton').length;
    }, 60000, function (ok) {
      if (!ok || abortRestore) return finish(ok ? 'aborted' : 'not-ready');
      if (String(window.curChannelsGroupId) !== String(st.groupId)) {
        try { window.showGroupChannels(st.groupId); } catch (e) {}
      }
      var sel = '#channels-list button[onclick*="showChannelInfoAndEpg(' + st.channelId + ');"]';
      waitFor(function () { return String(window.curChannelsGroupId) === String(st.groupId) && document.querySelector(sel); },
        30000, function (ok2) {
          if (!ok2 || abortRestore) return finish(ok2 ? 'aborted' : 'channel-not-found');
          document.querySelector(sel).click();                 // онлайн канала (и загрузка программы передач)
          if (st.mode !== 'archive') return finish('live');
          waitFor(function () { return document.querySelector('#epg-days-data-tabs .epgRows'); }, 20000, function (ok3) {
            if (!ok3 || abortRestore) return finish(ok3 ? 'aborted' : 'epg-not-loaded');
            var id = findRow(st);
            if (!id) { restoring = false; saveLive(); return finish('program-not-found, live'); }
            var ri = rowInfo(id);
            if (st.isNow && ri.isNow) return finish('program still on air, live');
            if (ri.dayKey && typeof window.showEpgDayTab === 'function') window.showEpgDayTab(ri.dayKey);
            ri.row.click();
            finish('archive ' + id);
          });
        });
    });
  }

  /* ------------------------------------------------------------ шкала передачи */
  function tzHours() { var t = parseFloat(window.timeZone); return isNaN(t) ? 3 : t; }
  var rowsCache = null, rowsDirty = true;
  function parseRows() {
    if (!rowsDirty && rowsCache) return rowsCache;
    var tz = tzHours(), shiftedNow = Date.now() + tz * 3600e3, out = [];
    var nodes = document.querySelectorAll('#epg-days-data-tabs .epgRows');
    for (var i = 0; i < nodes.length; i++) {
      var id = nodes[i].id.replace('epg-row-', ''), ri = rowInfo(id);
      if (!ri || !ri.dayKey || !ri.prStart || !ri.prStop) continue;
      var dd = +ri.dayKey.slice(0, 2), mm = +ri.dayKey.slice(3, 5);
      var a = ri.prStart.split(':'), b = ri.prStop.split(':'), y0 = new Date(shiftedNow).getUTCFullYear(), best = null;
      [y0 - 1, y0, y0 + 1].forEach(function (y) {
        var d = Date.UTC(y, mm - 1, dd, 12, 0);
        if (best === null || Math.abs(d - shiftedNow) < Math.abs(best.d - shiftedNow)) best = { y: y, d: d };
      });
      var start = Date.UTC(best.y, mm - 1, dd, +a[0], +a[1]) - tz * 3600e3;
      var stop = Date.UTC(best.y, mm - 1, dd, +b[0], +b[1]) - tz * 3600e3;
      if (stop <= start) stop += 864e5;
      out.push({ id: id, start: start, stop: stop, title: ri.title });
    }
    rowsCache = out; rowsDirty = false;
    return out;
  }

  function videoEl() { return document.getElementById('video'); }
  function hlsObj() { try { return (typeof hls !== 'undefined') ? hls : null; } catch (e) { return null; } }

  /* время на часах (мс, epoch), соответствующее текущей позиции воспроизведения */
  function playbackWall(v) {
    var h = hlsObj();
    if (h) {
      try {
        var pd = h.playingDate;
        if (pd instanceof Date && !isNaN(pd.getTime())) return { W: pd.getTime(), src: 'pdt' };
      } catch (e) {}
      try {
        var lv = h.levels && h.levels[h.currentLevel >= 0 ? h.currentLevel : 0];
        var det = (lv && lv.details) || h.latestLevelDetails, fr = det && det.fragments, t = v.currentTime;
        if (fr && fr.length) {
          for (var i = 0; i < fr.length; i++) {
            var f = fr[i];
            if (f.programDateTime != null && t >= f.start - 0.05 && t < f.start + f.duration + 0.05)
              return { W: f.programDateTime + (t - f.start) * 1000, src: 'pdt' };
          }
        }
      } catch (e) {}
    }
    if (cur.mode === 'archive' && cur.rowId) {
      var rows = parseRows();
      for (var j = 0; j < rows.length; j++)
        if (rows[j].id === cur.rowId) return { W: rows[j].start + v.currentTime * 1000, src: 'row' };
    }
    if (cur.mode === 'live' && v.seekable && v.seekable.length) {
      var end = v.seekable.end(v.seekable.length - 1);
      return { W: Date.now() - Math.max(0, end - v.currentTime) * 1000, src: 'live' };
    }
    return null;
  }

  function two(n) { return (n < 10 ? '0' : '') + n; }
  function clock(ms) { var d = new Date(ms + tzHours() * 3600e3); return two(d.getUTCHours()) + ':' + two(d.getUTCMinutes()); }
  function dur(ms) {
    var s = Math.max(0, Math.round(ms / 1000)), h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60);
    return (h ? h + ':' + two(m) : m) + ':' + two(s % 60);
  }

  var barState = null, infoEl = null, lastDbg = 0;
  function ensureUi() {
    if (document.getElementById('wtwProg')) return;
    var bar = document.getElementById('progressBar');
    if (!bar) return;
    var st = document.createElement('style');
    st.textContent =
      '#progressBar.wtw-on #progressBarGreen{width:var(--wtw-pct,0%)!important;transition:width .4s linear}' +
      '#progressBar.wtw-on{cursor:pointer;height:1.1vmax;align-items:center}' +
      '#wtwProg{display:none;gap:.8em;font-size:.75vmax;line-height:1.1;color:#52525b;margin:0 0 .3vmax 0}' +
      '#wtwProg.wtw-on{display:flex}#wtwProg .t{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-align:center}';
    document.head.appendChild(st);
    infoEl = document.createElement('div');
    infoEl.id = 'wtwProg';
    infoEl.innerHTML = '<span class="a"></span><span class="t"></span><span class="b"></span>';
    bar.parentNode.insertBefore(infoEl, bar.nextSibling);
    bar.addEventListener('click', onBarClick);
    new MutationObserver(function () { rowsDirty = true; })
      .observe(document.getElementById('epg-days-data-tabs') || document.body, { childList: true, subtree: false });
  }
  function barOff() {
    var bar = document.getElementById('progressBar');
    if (bar) bar.classList.remove('wtw-on');
    if (infoEl) infoEl.classList.remove('wtw-on');
    barState = null;
  }

  function updateBar() {
    if (!OPTS.programBar || localStorage.getItem(LS_BAR) === '1') return barOff();
    var v = videoEl(), bar = document.getElementById('progressBar');
    if (!v || !bar || !hlsObj() || !(v.readyState > 0)) return barOff();
    ensureUi();
    var pw = playbackWall(v);
    if (!pw) return barOff();
    var rows = parseRows(), prog = null;
    for (var i = 0; i < rows.length; i++)
      if (rows[i].start <= pw.W && pw.W < rows[i].stop && (!prog || rows[i].start > prog.start)) prog = rows[i];
    if (!prog) return barOff();
    var pct = Math.max(0, Math.min(100, (pw.W - prog.start) / (prog.stop - prog.start) * 100));
    bar.classList.add('wtw-on');
    bar.style.setProperty('--wtw-pct', pct.toFixed(2) + '%');
    infoEl.classList.add('wtw-on');
    infoEl.querySelector('.a').textContent = clock(prog.start) + '  ' + dur(pw.W - prog.start);
    infoEl.querySelector('.t').textContent = prog.title;
    infoEl.querySelector('.b').textContent = dur(prog.stop - prog.start) + '  ' + clock(prog.stop);
    barState = { prog: prog, W: pw.W, src: pw.src };
    if (OPTS.debug && Date.now() - lastDbg > 10000) {
      lastDbg = Date.now();
      var sk = v.seekable && v.seekable.length ? v.seekable.start(0).toFixed(0) + '..' + v.seekable.end(v.seekable.length - 1).toFixed(0) : 'none';
      log('PROG', 'src=' + pw.src, 'mode=' + cur.mode, 'pct=' + pct.toFixed(1), 'cur=' + v.currentTime.toFixed(0),
          'dur=' + (isFinite(v.duration) ? v.duration.toFixed(0) : 'inf'), 'seekable=' + sk,
          'progLen=' + Math.round((prog.stop - prog.start) / 1000));
    }
  }

  function onBarClick(e) {
    var v = videoEl(), bar = document.getElementById('progressBar');
    if (!barState || !v || !bar.classList.contains('wtw-on')) return;
    var r = bar.getBoundingClientRect(), x = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
    var p = barState.prog, targetW = p.start + x * (p.stop - p.start);
    var m = v.currentTime + (targetW - barState.W) / 1000, s = v.seekable, ok = false;
    if (s && s.length) {
      for (var i = 0; i < s.length; i++) if (m >= s.start(i) && m <= s.end(i)) ok = true;
      if (!ok) m = Math.max(s.start(0), Math.min(m, s.end(s.length - 1) - 1));
    }
    if (OPTS.debug) log('seek click', 'x=' + x.toFixed(3), 'to=' + m.toFixed(1), ok ? 'inside' : 'clamped');
    v.currentTime = m;
    if (!ok && infoEl) {
      var t = infoEl.querySelector('.t'), old = t.textContent;
      t.textContent = 'дальше нет в доступном окне потока';
      setTimeout(function () { t.textContent = old; }, 2500);
    }
  }

  window.__wtwToggleBar = function () {
    var off = localStorage.getItem(LS_BAR) === '1';
    localStorage.setItem(LS_BAR, off ? '0' : '1');
    updateBar();
    return off ? 'on' : 'off';
  };

  /* ------------------------------------------------------------ запуск */
  waitFor(adapterReady, 60000, function (ok) {
    if (!ok) { log('player API not found, extras inactive'); return; }
    hookPlayer();
    if (OPTS.resume) restore();
    setInterval(updateBar, 500);
    log('extras active', JSON.stringify(OPTS));
  });
})();

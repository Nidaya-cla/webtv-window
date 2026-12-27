/* WebTV Window: дополнения для веб-плееров с функциями hlsPlayStream / showChannelInfoAndEpg.
 *
 * Включаются автоматически, только если эти функции найдены на странице (иначе скрипт ничего не делает).
 *  1. Запоминает последнюю запущенную передачу (канал, группа, день/время/название) в localStorage
 *     профиля и при следующем запуске открывает её; не нашлась - онлайн последнего канала.
 *  2. Шкала прогресса под видео показывает всю передачу целиком (по программе передач),
 *     а не окно загруженного куска; клик по шкале перематывает в пределах доступного.
 *  3. Управление: стрелки (±10 с, громкость), Ctrl+стрелки (передачи, каналы), колесо над видео (громкость),
 *     двойной клик по видео (полный экран), подсветка текущей категории, текущая передача по центру списка,
 *     кнопка справки, название передачи для заголовка окна.
 * Параметры приходят из window.__WTW_OPTS: {resume, programBar, hotkeys, updown, debug}.
 */
(function () {
  'use strict';
  if (window.__wtwExtras) return;
  window.__wtwExtras = true;

  var OPTS = Object.assign({ resume: true, programBar: true, hotkeys: true, updown: 'programs', debug: false }, window.__WTW_OPTS || {});
  var MARK = '\u0001WTW\u0001';
  function emit(kind, payload) { console.log(MARK + kind + '\u0001' + (payload || '')); }
  var LS_KEY = 'wtw_last';
  var LS_BAR = 'wtw_bar_off';
  var LS_VOL = 'wtw_volume';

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
  var preferRowId = null;                      // строка передачи, которую держим по центру списка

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
      if (poster) preferRowId = null;
      lastModeAt = Date.now();
      if (OPTS.debug) log('hlsPlayStream', lastMode, maskUrl(url));
      var r = _hps.apply(this, arguments);
      if (lastMode === 'live') { saveLive(); histStart(); }
      return r;
    };
    var _cp = window.copyTelecastInfoUnderVideo;
    window.copyTelecastInfoUnderVideo = function (id) {
      var r = _cp.apply(this, arguments);
      if (lastMode === 'archive' && Date.now() - lastModeAt < 1500) { saveArchive(id); histStart(); }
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
  /* строки программы именно этого канала (после смены канала в DOM могут быть старые) */
  function rowsOfChannel(channelId) {
    var rows = document.querySelectorAll('#epg-days-data-tabs .epgRows'), n = String(channelId).length + 2 + 8, out = [];
    for (var i = 0; i < rows.length; i++) {
      var id = rows[i].id.replace('epg-row-', '');
      if (id.indexOf('id' + channelId) === 0 && id.length === n) out.push(rows[i]);
    }
    return out;
  }
  /* открыть (группа -> канал -> строка архива) теми же кликами, что делает человек */
  function navigate(st, ctl, done) {
    var stopped = function () { return ctl && ctl.aborted && ctl.aborted(); };
    if (String(window.curChannelsGroupId) !== String(st.groupId)) {
      try { window.showGroupChannels(st.groupId); } catch (e) {}
    }
    var sel = '#channels-list button[onclick*="showChannelInfoAndEpg(' + st.channelId + ');"]';
    waitFor(function () { return String(window.curChannelsGroupId) === String(st.groupId) && document.querySelector(sel); },
      30000, function (ok2) {
        if (!ok2 || stopped()) return done(ok2 ? 'aborted' : 'channel-not-found');
        document.querySelector(sel).click();                 // онлайн канала (и загрузка программы передач)
        if (st.mode !== 'archive') return done('live');
        waitFor(function () { return rowsOfChannel(st.channelId).length; }, 20000, function (ok3) {
          if (!ok3 || stopped()) return done(ok3 ? 'aborted' : 'epg-not-loaded');
          var id = findRow(st);
          if (!id) return done('program-not-found');
          var ri = rowInfo(id);
          if (st.isNow && ri.isNow) return done('on-air');
          if (ri.dayKey && typeof window.showEpgDayTab === 'function') window.showEpgDayTab(ri.dayKey);
          preferRowId = id;
          ri.row.click();
          setTimeout(function () { centerRow(ri.row); }, 100);
          done('archive ' + id);
        });
      });
  }
  function restore() {
    var st = getSaved();
    if (!st || !st.channelId) return;
    restoring = true; abortRestore = false;
    var finish = function (why) {
      if (why === 'program-not-found') { restoring = false; saveLive(); why += ', live'; }
      restoring = false; log('restore:', why);
    };
    var $ = window.jQuery;
    waitFor(function () {
      return window.apiToken && $('#wpWorkLayer').is(':visible') &&
             $('#channels-groups-list button').length > 0 && !$('#channels-groups-list .skeleton').length;
    }, 60000, function (ok) {
      if (!ok || abortRestore) return finish(ok ? 'aborted' : 'not-ready');
      navigate(st, { aborted: function () { return abortRestore; } }, finish);
    });
  }

  /* ------------------------------------------------------------ шкала передачи */
  function tzHours() { var t = parseFloat(window.timeZone); return isNaN(t) ? 3 : t; }
  var rowsCache = null, rowsDirty = true;
  /* день 'dd-mm' и время 'HH:MM' (в часовом поясе плеера) -> epoch, мс */
  function epochOf(dayKey, a, b) {
    var tz = tzHours(), shiftedNow = Date.now() + tz * 3600e3;
    var dd = +dayKey.slice(0, 2), mm = +dayKey.slice(3, 5);
    var as = a.split(':'), bs = b.split(':'), y0 = new Date(shiftedNow).getUTCFullYear(), best = null;
    [y0 - 1, y0, y0 + 1].forEach(function (y) {
      var d = Date.UTC(y, mm - 1, dd, 12, 0);
      if (best === null || Math.abs(d - shiftedNow) < Math.abs(best.d - shiftedNow)) best = { y: y, d: d };
    });
    var start = Date.UTC(best.y, mm - 1, dd, +as[0], +as[1]) - tz * 3600e3;
    var stop = Date.UTC(best.y, mm - 1, dd, +bs[0], +bs[1]) - tz * 3600e3;
    if (stop <= start) stop += 864e5;
    return { start: start, stop: stop };
  }
  function parseRows() {
    if (!rowsDirty && rowsCache) return rowsCache;
    var out = [], nodes = document.querySelectorAll('#epg-days-data-tabs .epgRows');
    for (var i = 0; i < nodes.length; i++) {
      var id = nodes[i].id.replace('epg-row-', ''), ri = rowInfo(id);
      if (!ri || !ri.dayKey || !ri.prStart || !ri.prStop) continue;
      var e = epochOf(ri.dayKey, ri.prStart, ri.prStop);
      out.push({ id: id, start: e.start, stop: e.stop, title: ri.title });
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
      try {
        var pd = h.playingDate;
        if (pd instanceof Date && !isNaN(pd.getTime())) return { W: pd.getTime(), src: 'pdt' };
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
  }
  function barOff() {
    var bar = document.getElementById('progressBar');
    if (bar) bar.classList.remove('wtw-on');
    if (infoEl) infoEl.classList.remove('wtw-on');
    barState = null;
  }

  function computeProgram() {
    var v = videoEl();
    if (!v || !hlsObj() || !(v.readyState > 0)) return null;
    var pw = playbackWall(v);
    if (!pw) return null;
    var rows = parseRows(), prog = null;
    for (var i = 0; i < rows.length; i++)
      if (rows[i].start <= pw.W && pw.W < rows[i].stop && (!prog || rows[i].start > prog.start)) prog = rows[i];
    return prog ? { prog: prog, W: pw.W, src: pw.src } : null;
  }

  var lastTitle = null;
  function updateTitle(p) {
    var t = '';
    if (p) t = p.prog.title;
    else if (hlsObj()) {
      if (cur.mode === 'archive' && cur.rowId) { var ri = rowInfo(cur.rowId); t = ri ? ri.title : ''; }
      else if (cur.mode === 'live') { var d = chanData(); t = (d.telecast && d.telecast.title) || ''; }
    }
    if (t !== lastTitle) { lastTitle = t; emit('title', t); }
  }

  function updateBar() {
    var p = computeProgram();
    updateTitle(p);
    if (!OPTS.programBar || localStorage.getItem(LS_BAR) === '1') return barOff();
    var bar = document.getElementById('progressBar');
    if (!bar || !p) return barOff();
    ensureUi();
    var prog = p.prog, pct = Math.max(0, Math.min(100, (p.W - prog.start) / (prog.stop - prog.start) * 100));
    bar.classList.add('wtw-on');
    bar.style.setProperty('--wtw-pct', pct.toFixed(2) + '%');
    infoEl.classList.add('wtw-on');
    infoEl.querySelector('.a').textContent = clock(prog.start) + '  ' + dur(p.W - prog.start);
    infoEl.querySelector('.t').textContent = prog.title;
    infoEl.querySelector('.b').textContent = dur(prog.stop - prog.start) + '  ' + clock(prog.stop);
    barState = p;
    var v = videoEl();
    if (OPTS.debug && Date.now() - lastDbg > 10000) {
      lastDbg = Date.now();
      var sk = v.seekable && v.seekable.length ? v.seekable.start(0).toFixed(0) + '..' + v.seekable.end(v.seekable.length - 1).toFixed(0) : 'none';
      log('PROG', 'src=' + p.src, 'mode=' + cur.mode, 'pct=' + pct.toFixed(1), 'cur=' + v.currentTime.toFixed(0),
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

  window.__wtwOsd = function (t) { osd(t); };
  window.__wtwBack = function () { onBack({ preventDefault: function () {}, stopPropagation: function () {} }); };
  window.__wtwToggleBar = function () {
    var off = localStorage.getItem(LS_BAR) === '1';
    localStorage.setItem(LS_BAR, off ? '0' : '1');
    updateBar();
    return off ? 'on' : 'off';
  };

  /* ------------------------------------------------------------ OSD, громкость, перемотка */
  var osdEl = null, osdTimer = null;
  function osd(text, volumePct) {
    if (!osdEl) {
      osdEl = document.createElement('div');
      osdEl.id = 'wtwOsd';
      osdEl.style.cssText = 'position:fixed;z-index:2147483000;display:none;pointer-events:none;background:rgba(0,0,0,.72);' +
        'color:#fff;padding:.5vmax .9vmax;border-radius:.5vmax;font:600 1.3vmax/1.25 sans-serif;max-width:60vw;';
      document.body.appendChild(osdEl);
    }
    var v = videoEl(), r = v ? v.getBoundingClientRect() : null;
    osdEl.style.left = (r && r.width ? r.left + r.width * 0.03 : 20) + 'px';
    osdEl.style.top = (r && r.height ? r.top + r.height * 0.05 : 20) + 'px';
    var html = String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/\n/g, '<br>');
    if (volumePct != null)
      html += '<div style="margin-top:.4vmax;height:.4vmax;background:#555;border-radius:.2vmax"><div style="height:100%;border-radius:.2vmax;background:#4ade80;width:' +
              Math.round(volumePct * 100) + '%"></div></div>';
    osdEl.innerHTML = html;
    osdEl.style.display = 'block';
    clearTimeout(osdTimer);
    osdTimer = setTimeout(function () { osdEl.style.display = 'none'; }, 1500);
  }

  var lastVolAt = 0;
  function setVolume(delta) {
    var v = videoEl();
    if (!v) return;
    var nv = Math.max(0, Math.min(1, Math.round((v.volume + delta) * 100) / 100));
    if (delta > 0 && v.muted) v.muted = false;
    v.volume = nv;
    osd('Громкость ' + Math.round(nv * 100) + '%', nv);
  }
  function restoreVolume() {
    var v = videoEl();
    if (!v) return;
    var saved = parseFloat(localStorage.getItem(LS_VOL));
    if (isFinite(saved) && saved >= 0 && saved <= 1) v.volume = saved;
    v.addEventListener('volumechange', function () { try { localStorage.setItem(LS_VOL, String(v.volume)); } catch (e) {} });
  }

  function seekBy(sec) {
    var v = videoEl();
    if (!v || !hlsObj()) return;
    var m = v.currentTime + sec, s = v.seekable, edge = '';
    if (s && s.length) {
      var lo = s.start(0), hi = s.end(s.length - 1) - 0.5;
      if (m < lo) { m = lo; edge = '\nначало доступного потока'; }
      if (m > hi) { m = hi; edge = '\nпрямой эфир / конец потока'; }
    } else if (isFinite(v.duration)) m = Math.max(0, Math.min(m, v.duration));
    v.currentTime = m;
    updateBar();
    var pos = barState ? dur(barState.W - barState.prog.start) + ' / ' + dur(barState.prog.stop - barState.prog.start) : dur(m * 1000);
    osd((sec < 0 ? '\u25C0\u25C0 \u2212' : '\u25B6\u25B6 +') + Math.abs(sec) + ' с   ' + pos + edge);
  }
  function togglePause() {
    var v = videoEl();
    if (!v) return;
    if (v.paused) { var pr = v.play(); if (pr && pr.catch) pr.catch(function () {}); osd('\u25B6 Воспроизведение'); }
    else { v.pause(); osd('\u23F8 Пауза'); }
  }
  var held = { t0: 0, last: 0 };
  function holdSeek(e, dir) {
    var now = Date.now();
    if (!e.repeat) { held.t0 = now; held.last = now; seekBy(dir * 10); return; }
    if (now - held.last < 200) return;
    held.last = now;
    seekBy(dir * (now - held.t0 > 1500 ? 30 : 10));
  }

  /* ------------------------------------------------------------ передачи и каналы */
  function programList() { return parseRows().slice().sort(function (a, b) { return a.start - b.start; }); }
  function rowEl(id) { return document.getElementById('epg-row-' + id); }
  function clickable(id) { var el = rowEl(id); return el && el.getAttribute('onclick') ? el : null; }
  function currentProgramIndex(list) {
    var i = -1, k;
    if (barState && barState.prog) for (k = 0; k < list.length; k++) if (list[k].id === barState.prog.id) i = k;
    if (i < 0 && cur.rowId) for (k = 0; k < list.length; k++) if (list[k].id === cur.rowId) i = k;
    if (i < 0 && cur.mode === 'live') {
      var now = Date.now();
      for (k = 0; k < list.length; k++) if (list[k].start <= now && now < list[k].stop) i = k;
    }
    return i;
  }
  function channelButtons() {
    return [].filter.call(document.querySelectorAll('#channels-list button[onclick*="showChannelInfoAndEpg("]'),
      function (b) { return b.offsetParent !== null; });
  }
  function chanIdOf(b) { var m = /showChannelInfoAndEpg\((\d+)\)/.exec(b.getAttribute('onclick') || ''); return m ? m[1] : null; }
  function playLive() {
    var list = channelButtons(), id = String(window.curOpenedChannelId);
    for (var i = 0; i < list.length; i++) if (chanIdOf(list[i]) === id) { list[i].click(); return true; }
    return false;
  }
  function switchProgram(dir) {
    var list = programList(), i = currentProgramIndex(list);
    if (i < 0) return osd('Передача не определена');
    if (cur.mode === 'live' && dir > 0) return osd('Идёт прямой эфир: вперёд нельзя');
    var t = list[i + dir];
    if (!t) return osd(dir < 0 ? 'Раньше передач нет' : 'Дальше передач нет');
    var el = clickable(t.id);
    if (!el) return osd(dir < 0 ? 'Эта передача уже не в архиве' : 'Передача ещё не началась');
    if (dir > 0 && el.querySelector('.efirLabel')) { if (playLive()) osd('Прямой эфир'); return; }
    var ri = rowInfo(t.id);
    if (ri && ri.dayKey && typeof window.showEpgDayTab === 'function') window.showEpgDayTab(ri.dayKey);
    preferRowId = t.id;
    el.click();
    centerRow(el);
    osd((dir < 0 ? '\u23EE ' : '\u23ED ') + t.title + '\n' + clock(t.start) + ' - ' + clock(t.stop));
  }
  function switchChannel(dir) {
    var list = channelButtons();
    if (!list.length) return osd('Список каналов пуст');
    var id = String(window.curOpenedChannelId), i = -1;
    for (var k = 0; k < list.length; k++) if (chanIdOf(list[k]) === id) i = k;
    var j = i < 0 ? (dir > 0 ? 0 : list.length - 1) : i + dir;
    if (j < 0 || j >= list.length) return osd(dir < 0 ? 'Это первый канал в списке' : 'Это последний канал в списке');
    list[j].click();
    try { list[j].scrollIntoView({ block: 'nearest' }); } catch (e) {}
    osd((list[j].innerText || '').trim().split('\n')[0] || 'Канал');
  }

  /* ------------------------------------------------------------ список передач по центру, категория, полный экран */
  function centerRow(row) {
    var box = document.getElementById('epg-days-data-tabs');
    if (!box || !row || row.offsetParent === null) return;
    var rb = row.getBoundingClientRect(), bb = box.getBoundingClientRect();
    box.scrollTop += (rb.top - bb.top) - (bb.height / 2 - rb.height / 2);
  }
  /* строка передачи, которую человек смотрит сейчас (архив) или идёт в эфире (онлайн) */
  function nowRowEl() { var lab = document.querySelector('#epg-days-data-tabs .efirLabel'); return lab && lab.closest('.epgRows'); }
  function watchedRowEl() {
    var id = (barState && barState.prog && barState.prog.id) || (cur.mode === 'archive' && cur.rowId) || preferRowId;
    var el = id && rowEl(id);
    if (el) return el;
    return cur.mode === 'live' || !cur.mode ? nowRowEl() : null;
  }
  function revealAndCenter(row) {
    if (!row) return false;
    if (row.offsetParent === null) {                       // строка в скрытой вкладке дня
      var ri = rowInfo(row.id.replace('epg-row-', ''));
      if (ri && ri.dayKey && typeof window.showEpgDayTab === 'function') window.showEpgDayTab(ri.dayKey);
    }
    centerRow(row);
    return true;
  }
  var centerTimer = null;
  function autoCenter() {
    clearTimeout(centerTimer);
    centerTimer = setTimeout(function () { revealAndCenter(watchedRowEl() || nowRowEl()); }, 250);
  }
  function observeEpg() {
    var box = document.getElementById('epg-days-data-tabs');
    if (!box) return;
    new MutationObserver(function () { rowsDirty = true; autoCenter(); }).observe(box, { childList: true });
  }

  var lastGroup = null;
  function updateGroupHl() {
    var box = document.getElementById('channels-groups-list');
    if (!box) return;
    var g = String(window.curChannelsGroupId);
    if (g === lastGroup && box.querySelector('.wtw-cur-group')) return;
    lastGroup = g;
    [].forEach.call(box.querySelectorAll('button'), function (b) {
      var m = /showGroupChannels\((\d+)\)/.exec(b.getAttribute('onclick') || '');
      b.classList.toggle('wtw-cur-group', !!m && m[1] === g);
    });
  }

  var theater = false;
  window.__wtwTheater = function (on) {
    theater = !!on;
    document.documentElement.classList.toggle('wtw-fs', theater);
    return theater;
  };

  function injectCss() {
    var st = document.createElement('style');
    st.textContent =
      '#channels-groups-list button.wtw-cur-group{background-color:#dc2626!important;color:#fff!important}' +
      '#channels-groups-list button.wtw-cur-group .subinfo{background-color:#f87171!important;color:#fff!important}' +
      '#epg-days-data-tabs .epgRows.wtw-watch{background-color:#fde4e4!important}' +
      '#epg-days-data-tabs .epgRows.wtw-live{background-color:#d9f4e0!important}' +
      '#epg-days-data-tabs .epgRows.wtw-live.wtw-watch{box-shadow:inset 0 0 0 2px #ef4444}' +
      '#epg-days-data-tabs .epgRows.wtw-cursor{outline:3px solid #2563eb!important;outline-offset:-3px}' +
      'html.wtw-fs,html.wtw-fs body{background:#000!important}' +
      'html.wtw-fs #wpWorkLayer>div:first-child{display:none!important}' +
      'html.wtw-fs .column-1,html.wtw-fs .column-2,html.wtw-fs .column-4{display:none!important}' +
      'html.wtw-fs .column-3{width:100%!important;max-width:none!important;flex:1 1 100%!important}' +
      'html.wtw-fs .column-3>div:first-child{padding:0!important}' +
      'html.wtw-fs #video{width:100%!important;height:calc(100dvh - 3.4vmax)!important;object-fit:contain;background:#000}' +
      'html.wtw-fs .playerInfoLayers,html.wtw-fs #fatalErroMessage{display:none!important}' +
      'html.wtw-fs #progressBar{margin:.5vmax .6vmax 0 .6vmax;width:auto}' +
      'html.wtw-fs #wtwProg{color:#bbb;margin:0 .6vmax}';
    document.head.appendChild(st);
  }

  function injectHelpButton() {
    var lo = document.getElementById('logOutButton');
    var holder = lo && lo.parentElement;
    if (!holder || document.getElementById('wtwHelpBtn')) return;
    function mk(id, title, text, cmdFn) {
      var d = document.createElement('div');
      d.style.cssText = 'display:flex;align-items:center;padding:0 .6vmax';
      d.innerHTML = '<div id="' + id + '" title="' + title + '" style="cursor:pointer;font:700 1.2vmax/1 sans-serif;border:2px solid #52525b;' +
        'border-radius:' + (id === 'wtwHelpBtn' ? '50%' : '.4vmax') + ';width:1.9vmax;height:1.9vmax;display:flex;align-items:center;justify-content:center;color:#52525b;margin-top:.3vmax">' + text + '</div>';
      holder.parentNode.insertBefore(d, holder);
      d.addEventListener('click', cmdFn);
    }
    mk('wtwHistBtn', 'История просмотра (Ctrl+H)', '\u27F2', function () { openHist(); });
    mk('wtwPickBtn', 'Каналы и передачи (Backspace)', '\u2630', function () { openPicker(); });
    mk('wtwNavCfgBtn', 'Настройки меню передач (F2)', '\u2699', function () { openSettings(); });
    mk('wtwHelpBtn', 'Справка (F1)', '?', function () { emit('cmd', 'help'); });
  }

  function esc(t) { return String(t == null ? '' : t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }

  /* ------------------------------------------------------------ подсветка строк, кнопка «к текущей» */
  var rsLast = '', rsFirst = null;
  function updateRowStates() {
    var w = watchedRowEl(), n = nowRowEl(), rows = document.querySelectorAll('#epg-days-data-tabs .epgRows');
    var key = (w ? w.id : '') + '|' + (n ? n.id : '') + '|' + rows.length;
    // список мог быть перерисован с теми же id: сравниваем и сами узлы
    if (key === rsLast && rows[0] === rsFirst && (!w || w.classList.contains('wtw-watch'))) return;
    rsLast = key; rsFirst = rows[0] || null;
    [].forEach.call(rows, function (r) { r.classList.toggle('wtw-live', r === n); r.classList.toggle('wtw-watch', r === w); });
  }
  function injectJump() {
    if (document.getElementById('wtwJump')) return;
    var list = document.getElementById('epg-days-list');
    if (!list || !list.parentNode) return;
    var b = document.createElement('button');
    b.id = 'wtwJump'; b.type = 'button'; b.title = 'Прыжок на то, что смотрим';
    b.textContent = '\u25CE К текущей передаче';
    b.style.cssText = 'font-size:.8vmax;border:1px solid #d4d4d8;border-radius:.3vmax;background:#fff;padding:.2vmax .6vmax;' +
      'margin:0 0 .3vmax 0;cursor:pointer;align-self:flex-start;color:#27272a';
    b.addEventListener('click', function () { if (!revealAndCenter(watchedRowEl() || nowRowEl())) osd('Передача не определена'); });
    list.parentNode.insertBefore(b, list);
  }

  /* ------------------------------------------------------------ окно подтверждения */
  var dlg = null;
  function closeDlg() { if (dlg) { dlg.el.remove(); dlg = null; } }
  function confirmBox(text, okText, onOk) {
    if (dlg) return;
    var el = document.createElement('div');
    el.style.cssText = 'position:fixed;inset:0;z-index:2147483200;background:rgba(0,0,0,.5);display:flex;align-items:center;justify-content:center';
    var bs = 'font:inherit;padding:.5vmax 1.4vmax;border-radius:.4vmax;border:2px solid #a1a1aa;background:#f4f4f5;cursor:pointer;color:#111';
    el.innerHTML = '<div style="background:#fff;color:#111;padding:1.6vmax 2vmax;border-radius:.8vmax;min-width:26vmax;font:1.2vmax/1.4 sans-serif;box-shadow:0 1vmax 3vmax rgba(0,0,0,.4)">' +
      '<div style="margin-bottom:1.2vmax">' + esc(text) + '</div><div style="display:flex;gap:1vmax;justify-content:flex-end">' +
      '<button data-r="0" style="' + bs + '">Отмена</button><button data-r="1" style="' + bs + '">' + esc(okText) + '</button></div></div>';
    document.body.appendChild(el);
    dlg = { el: el, idx: 0, btns: el.querySelectorAll('button'), ok: onOk };
    function mark() { [].forEach.call(dlg.btns, function (b, i) { b.style.borderColor = i === dlg.idx ? '#2563eb' : '#a1a1aa'; b.style.background = i === dlg.idx ? '#dbeafe' : '#f4f4f5'; }); }
    mark(); dlg.mark = mark;
    el.addEventListener('click', function (e) {
      var b = e.target.closest && e.target.closest('button');
      if (b) { var ok = b.getAttribute('data-r') === '1', f = dlg.ok; closeDlg(); if (ok) f(); }
      else if (e.target === el) closeDlg();
    });
  }
  function dlgKey(e) {
    var k = e.key;
    e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
    if (k === 'ArrowLeft' || k === 'ArrowRight' || k === 'Tab') { dlg.idx = dlg.idx ? 0 : 1; dlg.mark(); }
    else if (k === 'Enter') { var ok = dlg.idx === 1, f = dlg.ok; closeDlg(); if (ok) f(); }
    else if (k === 'Escape' || k === 'Backspace') closeDlg();
  }
  function wrapLogout() {
    if (window.__wtwLogoutWrapped || typeof window.logOut !== 'function') return;
    window.__wtwLogoutWrapped = true;
    var orig = window.logOut;
    window.logOut = function () {
      confirmBox('Выйти из учётной записи?', 'Выйти', function () {
        try { orig.apply(window, []); } catch (e) { log('logOut error', String(e)); }
        emit('cmd', 'logout');
      });
    };
  }

  /* ------------------------------------------------------------ окно «категории - каналы - передачи» */
  var picker = null, chCache = {}, epgCache = {}, pickTimer = null;
  function apiPost(data, cb) {
    try {
      window.jQuery.ajax({
        url: window.apiUrl, method: 'POST',
        data: Object.assign({ apiToken: window.apiToken, timeZone: window.timeZone }, data),
        success: function (r) { cb(r && r.status == 1 ? r : null); }, error: function () { cb(null); }
      });
    } catch (e) { cb(null); }
  }
  function groupsFromDom() {
    return [].map.call(document.querySelectorAll('#channels-groups-list button'), function (b) {
      var m = /showGroupChannels\((\d+)\)/.exec(b.getAttribute('onclick') || '');
      var name = (b.innerText || '').trim().split('\n')[0];
      return m ? { id: m[1], name: name || ('#' + m[1]) } : null;
    }).filter(Boolean);
  }
  function loadChannels(g, cb) {
    if (chCache[g]) return cb(chCache[g]);
    function conv(map) {
      return Object.keys(map || {}).map(function (k) {
        var c = map[k];
        return { id: String(c.channelId), name: c.channelName || '', title: (c.telecast && c.telecast.title) || '' };
      });
    }
    var cached = null;
    try { cached = lastLoadedChannelsList['id.' + g]; } catch (e) {}
    if (cached && Object.keys(cached).length) { chCache[g] = conv(cached); return cb(chCache[g]); }
    apiPost({ query: 'getUserChannels', groupId: g, telecast: 1 }, function (r) {
      var m = null;
      try { m = r.data.channelsList['id.' + g].channelsList; } catch (e) {}
      chCache[g] = conv(m); cb(chCache[g]);
    });
  }
  function loadPrograms(cid, cb) {
    if (epgCache[cid]) return cb(epgCache[cid]);
    apiPost({ query: 'getChannelEpg', channelId: cid, days: 3 }, function (r) {
      var out = [];
      try {
        Object.keys(r.data.epg).forEach(function (day) {
          var list = r.data.epg[day];
          Object.keys(list).forEach(function (k) {
            var p = list[k], dk = day.replace('.', '-'), e = epochOf(dk, p.prStart, p.prStop);
            out.push({ rowId: 'id' + cid + day.replace('.', '') + p.prStart.replace(':', ''), dayKey: dk, day: day,
                       prStart: p.prStart, prStop: p.prStop, title: p.prTitle, status: p.timeStatus,
                       link: !!(p.httpTelecastLink || p.httpsTelecastLink), start: e.start, stop: e.stop });
          });
        });
      } catch (e) {}
      epgCache[cid] = out; cb(out);
    });
  }
  function closePicker() {
    if (!picker) return;
    clearTimeout(pickTimer); picker.el.remove(); picker = null;
  }
  function pickerFlash(msg) {
    if (!picker) return;
    picker.msg = msg; renderPicker();
    setTimeout(function () { if (picker) { picker.msg = ''; renderPicker(); } }, 1800);
  }
  function pickerLoadChannels(cb) {
    var P = picker, g = P.groups[P.sel[0]], token = ++P.seqC;
    if (!g) { P.chans = []; P.progs = []; renderPicker(); return; }
    P.loadingC = true; renderPicker();
    loadChannels(g.id, function (list) {
      if (picker !== P || token !== P.seqC) return;
      P.loadingC = false; P.chans = list;
      if (g.id === String(window.curChannelsGroupId)) {
        P.sel[1] = 0;
        list.forEach(function (c, i) { if (c.id === String(window.curOpenedChannelId)) P.sel[1] = i; });
      } else P.sel[1] = Math.min(P.sel[1], Math.max(0, list.length - 1));
      renderPicker();
      pickerLoadPrograms(true);
      if (cb) cb();
    });
  }
  function pickerLoadPrograms(focusWatched) {
    var P = picker, c = P.chans[P.sel[1]], token = ++P.seqP;
    if (!c) { P.progs = []; renderPicker(); return; }
    P.loadingP = true; renderPicker();
    loadPrograms(c.id, function (list) {
      if (picker !== P || token !== P.seqP) return;
      P.loadingP = false; P.progs = list; P.sel[2] = 0;
      var wid = null, w = watchedRowEl();
      if (w && c.id === String(window.curOpenedChannelId)) wid = w.id.replace('epg-row-', '');
      var idx = -1;
      list.forEach(function (p, i) { if (wid && p.rowId === wid) idx = i; });
      if (idx < 0) list.forEach(function (p, i) { if (p.status === 'now') idx = i; });
      P.sel[2] = Math.max(0, idx);
      renderPicker();
    });
  }
  function renderPicker() {
    var P = picker;
    if (!P) return;
    var curG = String(window.curChannelsGroupId), curC = String(window.curOpenedChannelId);
    var wr = watchedRowEl(), wid = wr ? wr.id.replace('epg-row-', '') : null;
    var chan = P.chans[P.sel[1]];
    function column(ci, title, body) {
      return '<div style="flex:' + (ci === 1 ? '1.3' : ci === 2 ? '1.5' : '1') + ';min-width:0;display:flex;flex-direction:column;border-right:1px solid #3f3f46">' +
        '<div style="padding:.5vmax .8vmax;font-weight:700;color:' + (P.col === ci ? '#93c5fd' : '#a1a1aa') + ';border-bottom:1px solid #3f3f46">' + title + '</div>' +
        '<div class="wtwCol" data-col="' + ci + '" style="flex:1;overflow-y:auto;padding:.3vmax">' + body + '</div></div>';
    }
    function item(ci, i, html, extra) {
      var cur = P.sel[ci] === i, act = cur && P.col === ci;
      return '<div class="pi" data-c="' + ci + '" data-i="' + i + '"' + (cur ? ' data-cur="1"' : '') +
        ' style="padding:.35vmax .6vmax;border-radius:.3vmax;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;' +
        (act ? 'background:#2563eb;color:#fff;' : cur ? 'background:#3f3f46;color:#fff;' : 'color:#e4e4e7;') + (extra || '') + '">' + html + '</div>';
    }
    var b0 = P.groups.map(function (g, i) { return item(0, i, (g.id === curG ? '\u25B6 ' : '') + esc(g.name)); }).join('');
    var b1 = P.loadingC ? '<div style="padding:.6vmax;color:#a1a1aa">Загрузка\u2026</div>' :
      (P.chans.map(function (c, i) {
        return item(1, i, (c.id === curC && P.groups[P.sel[0]] && P.groups[P.sel[0]].id === curG ? '\u25B6 ' : '') + esc(c.name) +
          (c.title ? '<div style="font-size:.8em;opacity:.7;overflow:hidden;text-overflow:ellipsis">' + esc(c.title) + '</div>' : ''));
      }).join('') || '<div style="padding:.6vmax;color:#a1a1aa">Нет каналов</div>');
    var prevDay = null;
    var b2 = P.loadingP ? '<div style="padding:.6vmax;color:#a1a1aa">Загрузка\u2026</div>' :
      (P.progs.map(function (p, i) {
        var h = '';
        if (p.day !== prevDay) { prevDay = p.day; h = '<div style="padding:.4vmax .6vmax .1vmax;color:#a1a1aa;font-size:.85em">' + esc(p.day) + '</div>'; }
        var mark = p.status === 'now' ? '<span style="color:#4ade80">\u25CF</span> ' : (p.rowId === wid && chan && chan.id === curC ? '<span style="color:#f87171">\u25B6</span> ' : '');
        var dim = p.status === 'future' || (p.status === 'past' && !p.link) ? 'opacity:.45;' : '';
        return h + item(2, i, mark + esc(p.prStart) + '&nbsp; ' + esc(p.title), dim);
      }).join('') || '<div style="padding:.6vmax;color:#a1a1aa">Нет передач</div>');
    P.body.innerHTML =
      '<div style="display:flex;flex:1;min-height:0">' + column(0, 'Категории', b0) + column(1, 'Каналы', b1) + column(2, 'Передачи', b2) + '</div>' +
      '<div style="padding:.5vmax .8vmax;color:#a1a1aa;border-top:1px solid #3f3f46;display:flex;gap:1vmax">' +
      '<span style="flex:1">\u2190 \u2192 столбцы &middot; \u2191 \u2193 выбор &middot; Enter открыть &middot; Backspace / Esc / «Назад» закрыть</span>' +
      '<span style="color:#fbbf24">' + esc(P.msg || '') + '</span></div>';
    [].forEach.call(P.body.querySelectorAll('.wtwCol'), function (c) {
      var cur = c.querySelector('[data-cur]');
      if (cur) cur.scrollIntoView({ block: 'center' });
    });
  }
  function openPicker() {
    if (picker || dlg) return;
    cancelNav();
    chCache = {}; epgCache = {};
    var el = document.createElement('div');
    el.id = 'wtwPicker';
    el.style.cssText = 'position:fixed;inset:0;z-index:2147483100;background:rgba(0,0,0,.3);display:flex;align-items:center;justify-content:center';
    var body = document.createElement('div');
    body.style.cssText = 'width:86vw;height:76vh;background:' + hexRgba('#18181b', navCfg().opacity / 100) + ';color:#e4e4e7;border-radius:.8vmax;display:flex;flex-direction:column;' +
      'font:1.15vmax/1.3 sans-serif;box-shadow:0 1vmax 4vmax rgba(0,0,0,.6);overflow:hidden';
    el.appendChild(body);
    document.body.appendChild(el);
    picker = { el: el, body: body, col: 1, sel: [0, 0, 0], groups: groupsFromDom(), chans: [], progs: [], seqC: 0, seqP: 0, msg: '' };
    el.addEventListener('click', pickerClick);
    el.addEventListener('dblclick', pickerDbl);
    var g0 = String(window.curChannelsGroupId);
    picker.groups.forEach(function (g, i) { if (g.id === g0) picker.sel[0] = i; });
    renderPicker();
    pickerLoadChannels();
  }
  function pickerOpenSelected(forceLive) {
    var P = picker, g = P.groups[P.sel[0]], c = P.chans[P.sel[1]], p = P.progs[P.sel[2]];
    if (!g || !c) return;
    if (P.col === 2 && !forceLive && p) {
      if (p.status === 'future') return pickerFlash('Эта передача ещё не началась');
      if (p.status === 'past' && !p.link) return pickerFlash('Эта передача уже не в архиве');
      if (p.status === 'past') {
        closePicker();
        return navigate({ mode: 'archive', groupId: g.id, channelId: c.id, rowId: p.rowId, dayKey: p.dayKey,
                          prStart: p.prStart, title: p.title, isNow: false }, null, function (why) { log('picker:', why); });
      }
    }
    closePicker();
    navigate({ mode: 'live', groupId: g.id, channelId: c.id }, null, function (why) { log('picker:', why); });
  }
  function pickerEnter() {
    var P = picker;
    if (P.col === 0) { if (P.chans.length) { P.col = 1; renderPicker(); } return; }
    pickerOpenSelected(P.col === 1);
  }
  function pickerSchedule(fn) { clearTimeout(pickTimer); pickTimer = setTimeout(fn, 160); }
  function pickerKey(e) {
    var P = picker, k = e.key, col = P.col, len = [P.groups.length, P.chans.length, P.progs.length];
    if (k === 'Backspace' || k === 'Escape') { if (!e.repeat) closePicker(); return; }
    if (k === 'ArrowLeft') { if (col > 0) { P.col--; renderPicker(); } return; }
    if (k === 'ArrowRight') { if (col < 2 && len[col + 1] > 0) { P.col++; renderPicker(); } return; }
    if (k === 'ArrowUp' || k === 'ArrowDown' || k === 'PageUp' || k === 'PageDown' || k === 'Home' || k === 'End') {
      var d = k === 'ArrowUp' ? -1 : k === 'ArrowDown' ? 1 : k === 'PageUp' ? -8 : k === 'PageDown' ? 8 : 0;
      var i = k === 'Home' ? 0 : k === 'End' ? len[col] - 1 : P.sel[col] + d;
      i = Math.max(0, Math.min(len[col] - 1, i));
      if (i !== P.sel[col]) {
        P.sel[col] = i;
        if (col === 0) { P.sel[1] = 0; P.sel[2] = 0; P.chans = []; P.progs = []; pickerSchedule(pickerLoadChannels); }
        else if (col === 1) { P.sel[2] = 0; P.progs = []; pickerSchedule(function () { pickerLoadPrograms(false); }); }
        renderPicker();
      }
      return;
    }
    if (k === 'Enter') { if (!e.repeat) pickerEnter(); }
  }
  function pickerClick(e) {
    var P = picker;
    if (e.target === P.el) return closePicker();
    var it = e.target.closest && e.target.closest('.pi');
    if (!it) return;
    var c = +it.getAttribute('data-c'), i = +it.getAttribute('data-i');
    P.sel[c] = i;
    if (c === 0) { P.col = 1; P.sel[1] = 0; P.sel[2] = 0; P.chans = []; P.progs = []; renderPicker(); pickerLoadChannels(); }
    else if (c === 1) { P.col = 2; P.sel[2] = 0; P.progs = []; renderPicker(); pickerLoadPrograms(false); }
    else { P.col = 2; renderPicker(); pickerOpenSelected(false); }
  }
  function pickerDbl(e) {
    var it = e.target.closest && e.target.closest('.pi');
    if (it && it.getAttribute('data-c') === '1') pickerOpenSelected(true);
  }

  /* ------------------------------------------------------------ история просмотра */
  var LS_HIST = 'wtw_hist', HIST_MAX = 40, histCur = null, histLastWrite = 0, hist = null;
  function histGet() { try { return JSON.parse(localStorage.getItem(LS_HIST) || '[]'); } catch (e) { return []; } }
  function histPut(a) { try { localStorage.setItem(LS_HIST, JSON.stringify(a.slice(0, HIST_MAX))); } catch (e) {} }
  function histStart() {
    var d = chanData(), t = Date.now(), a = histGet();
    histCur = t;
    a.unshift({ t: t, channelId: String(window.curOpenedChannelId), groupId: String(window.curChannelsGroupId),
                channelName: d.channelName || '', archiveLen: d.archiveLen || 3, mode: cur.mode,
                rowId: null, title: '', start: null, stop: null, pos: null });
    histPut(a);
  }
  /* обновлять текущую запись: передача и позиция в ней (чтобы при возврате попасть в то же место) */
  function histTick() {
    if (!histCur) return;
    var a = histGet();
    if (!a.length || a[0].t !== histCur) return;
    var e = a[0], p = computeProgram(), changed = false;
    if (!e.channelName) { var d = chanData(); if (d.channelName) { e.channelName = d.channelName; changed = true; } }
    if (p) {
      var pos = Math.max(0, Math.round((p.W - p.prog.start) / 1000));
      if (e.rowId !== p.prog.id || e.pos == null || Math.abs(pos - e.pos) >= 2) {
        e.rowId = p.prog.id; e.title = p.prog.title; e.start = p.prog.start; e.stop = p.prog.stop; e.pos = pos; changed = true;
      }
    }
    if (changed && Date.now() - histLastWrite > 1500) {
      histLastWrite = Date.now();
      a = a.filter(function (x, i) { return i === 0 || !(x.channelId === e.channelId && x.rowId && x.rowId === e.rowId); });
      histPut(a);
    }
  }
  function dayKeyOfEpoch(ms) { var d = new Date(ms + tzHours() * 3600e3); return two(d.getUTCDate()) + '-' + two(d.getUTCMonth() + 1); }
  function histAvailable(e) {
    if (e.start == null) return true;                                   // известен только канал: эфир
    return e.start <= Date.now() && e.start > Date.now() - (e.archiveLen || 3) * 864e5;
  }
  function histWhen(e) {
    if (e.start == null) return '';
    var t = clock(e.start), today = dayKeyOfEpoch(Date.now()), dk = dayKeyOfEpoch(e.start);
    return dk === today ? t : t + ' ' + dk.replace('-', '.');
  }
  function closeHist() { if (hist) { hist.el.remove(); hist = null; } }
  function renderHist() {
    var H = hist, curT = histCur;
    var rows = H.items.map(function (e, i) {
      var ok = histAvailable(e), sel = i === H.sel;
      return '<div class="hi" data-i="' + i + '" style="display:flex;gap:1em;padding:.45em .7em;border-radius:.3em;cursor:pointer;white-space:nowrap;overflow:hidden;' +
        (sel ? 'background:#2563eb;color:#fff;' : '') + (ok ? '' : 'opacity:.4;') + '">' +
        '<span style="width:3.2em;flex:none;opacity:.8">' + (e.t === curT ? '<span style="color:#4ade80">\u25CF</span> ' : '') + esc(e.channelId) + '</span>' +
        '<span style="flex:1.2;min-width:0;overflow:hidden;text-overflow:ellipsis">' + esc(e.channelName || '\u2014') + '</span>' +
        '<span style="flex:2;min-width:0;overflow:hidden;text-overflow:ellipsis">' + esc(e.title || 'эфир') + '</span>' +
        '<span style="flex:none;width:8.5em;text-align:right;opacity:.85">' + esc(histWhen(e)) + '</span>' +
        '<span style="flex:none;width:5.5em;text-align:right;opacity:.85">' + (e.pos ? '\u25B6 ' + dur(e.pos * 1000) : '') + '</span></div>';
    }).join('') || '<div style="padding:1em;opacity:.7">История пока пуста: включите канал или передачу.</div>';
    H.body.innerHTML = '<div style="padding:.6em .9em;font-weight:700;border-bottom:1px solid #3f3f46">История просмотра' +
      '<span style="font-weight:400;opacity:.65"> &nbsp; № канала &middot; канал &middot; передача &middot; время &middot; где остановились</span></div>' +
      '<div class="hlist" style="flex:1;overflow-y:auto;padding:.3em">' + rows + '</div>' +
      '<div style="padding:.5em .9em;opacity:.65;border-top:1px solid #3f3f46;display:flex;gap:1em"><span style="flex:1">\u2191 \u2193 выбор &middot; Enter вернуться &middot; Esc / «Назад» закрыть</span><span style="color:#fbbf24">' + esc(H.msg || '') + '</span></div>';
    var cur_ = H.body.querySelector('.hi[style*="2563eb"]');
    if (cur_) cur_.scrollIntoView({ block: 'nearest' });
  }
  function openHist() {
    if (hist || picker || dlg || sp) return;
    cancelNav();
    var el = document.createElement('div');
    el.style.cssText = 'position:fixed;inset:0;z-index:2147483100;background:rgba(0,0,0,.3);display:flex;align-items:center;justify-content:center';
    var body = document.createElement('div');
    body.style.cssText = 'width:80vw;height:70vh;background:' + hexRgba('#18181b', navCfg().opacity / 100) + ';color:#e4e4e7;border-radius:.8vmax;display:flex;flex-direction:column;' +
      'font:1.15vmax/1.3 sans-serif;box-shadow:0 1vmax 4vmax rgba(0,0,0,.6);overflow:hidden';
    el.appendChild(body);
    document.body.appendChild(el);
    var items = histGet();
    var first = items.length > 1 ? 1 : 0;                              // 0 = то, что смотрим сейчас; курсор на предыдущем
    hist = { el: el, body: body, items: items, sel: first, msg: '' };
    el.addEventListener('click', function (e) {
      if (e.target === el) return closeHist();
      var it = e.target.closest && e.target.closest('.hi');
      if (it) { hist.sel = +it.getAttribute('data-i'); histOpenSelected(); }
    });
    renderHist();
  }
  function histFlash(m) { if (!hist) return; hist.msg = m; renderHist(); setTimeout(function () { if (hist) { hist.msg = ''; renderHist(); } }, 1800); }
  function histKey(e) {
    var H = hist, k = e.key, n = H.items.length;
    if (k === 'Escape' || k === 'Backspace') { if (!e.repeat) closeHist(); return; }
    if (k === 'ArrowUp' || k === 'ArrowDown' || k === 'PageUp' || k === 'PageDown' || k === 'Home' || k === 'End') {
      var d = k === 'ArrowUp' ? -1 : k === 'ArrowDown' ? 1 : k === 'PageUp' ? -6 : k === 'PageDown' ? 6 : 0;
      H.sel = Math.max(0, Math.min(n - 1, k === 'Home' ? 0 : k === 'End' ? n - 1 : H.sel + d));
      renderHist();
      return;
    }
    if (k === 'Enter' && !e.repeat) histOpenSelected();
  }
  /* вернуться на выбранный канал/передачу и в то же место передачи */
  function histOpenSelected() {
    var H = hist, e = H.items[H.sel];
    if (!e) return;
    if (!histAvailable(e)) return histFlash('Эта передача уже не в архиве');
    closeHist();
    var st = e.rowId && e.start != null
      ? { mode: 'archive', groupId: e.groupId, channelId: e.channelId, rowId: e.rowId, dayKey: dayKeyOfEpoch(e.start),
          prStart: clock(e.start), title: e.title, isNow: false }
      : { mode: 'live', groupId: e.groupId, channelId: e.channelId };
    navigate(st, null, function (why) {
      log('history:', why);
      if (why.indexOf('archive') === 0 && e.pos > 5) seekToPos(e);
      else if (why === 'program-not-found') osd('Передачи уже нет, включён эфир канала');
    });
  }
  function seekToPos(e) {
    waitFor(function () {
      var v = videoEl();
      return v && hlsObj() && v.readyState > 0 && cur.mode === 'archive' && cur.rowId === e.rowId && playbackWall(v);
    }, 25000, function (ok) {
      if (!ok) return;
      var v = videoEl(), pw = playbackWall(v), m = v.currentTime + (e.start + e.pos * 1000 - pw.W) / 1000, s = v.seekable;
      if (s && s.length) m = Math.max(s.start(0), Math.min(m, s.end(s.length - 1) - 1));
      v.currentTime = m;
      osd('Вернулись на ' + dur(e.pos * 1000) + ' от начала передачи\n' + (e.title || ''));
    });
  }

  /* ------------------------------------------------------------ настройки наэкранного меню */
  var sp = null;
  function closeSettings() { if (sp) { sp.remove(); sp = null; } }
  function openSettings() {
    if (sp || picker || dlg) return;
    cancelNav();
    var el = document.createElement('div');
    el.style.cssText = 'position:fixed;inset:0;z-index:2147483150;background:rgba(0,0,0,.5);display:flex;align-items:center;justify-content:center';
    var lab = 'display:flex;align-items:center;gap:1vmax;margin:.5vmax 0';
    var span = 'width:19vmax;flex:none';
    el.innerHTML =
      '<div style="background:#fff;color:#111;border-radius:.8vmax;padding:1.4vmax 1.8vmax;width:46vmax;max-width:92vw;font:1.1vmax/1.35 sans-serif;box-shadow:0 1vmax 3vmax rgba(0,0,0,.45)">' +
      '<div style="font-weight:700;margin-bottom:.6vmax">Настройки меню передач</div>' +
      '<label style="' + lab + '"><span style="' + span + '">Непрозрачность фона (меню передач и окно выбора)</span><input data-k="opacity" type="range" min="20" max="100" step="5" style="flex:1"><b data-v="opacity" style="width:4vmax"></b></label>' +
      '<label style="' + lab + '"><span style="' + span + '">Цвет фона</span><input data-k="bg" type="color"></label>' +
      '<label style="' + lab + '"><span style="' + span + '">Цвет шрифта</span><input data-k="fg" type="color"></label>' +
      '<label style="' + lab + '"><span style="' + span + '">Размер шрифта</span><input data-k="font" type="range" min="60" max="250" step="5" style="flex:1"><b data-v="font" style="width:4vmax"></b></label>' +
      '<label style="' + lab + '"><span style="' + span + '">Высота (строк)</span><input data-k="rows" type="range" min="3" max="21" step="1" style="flex:1"><b data-v="rows" style="width:4vmax"></b></label>' +
      '<div style="margin:.8vmax 0 .3vmax;color:#52525b">Предпросмотр</div>' +
      '<div data-prev style="position:relative;padding:.6em;border-radius:.6em;width:34vmax;max-width:100%;overflow:hidden;background-image:repeating-conic-gradient(#ccc 0 25%,#fff 0 50%);background-size:1.4vmax 1.4vmax"><div data-box style="padding:.6em;border-radius:.6em"></div></div>' +
      '<div style="display:flex;gap:1vmax;justify-content:flex-end;margin-top:1vmax">' +
      '<button data-act="reset" style="font:inherit;padding:.5vmax 1.2vmax;border-radius:.4vmax;border:2px solid #a1a1aa;background:#f4f4f5;cursor:pointer">Вернуть умолчания</button>' +
      '<button data-act="close" style="font:inherit;padding:.5vmax 1.2vmax;border-radius:.4vmax;border:2px solid #2563eb;background:#dbeafe;cursor:pointer">Закрыть</button></div></div>';
    document.body.appendChild(el);
    sp = el;
    function paint() {
      var c = navCfg();
      [].forEach.call(el.querySelectorAll('input[data-k]'), function (i) { if (i !== document.activeElement || i.type === 'color') i.value = c[i.getAttribute('data-k')]; });
      el.querySelector('[data-v="opacity"]').textContent = c.opacity + '%';
      el.querySelector('[data-v="font"]').textContent = c.font + '%';
      el.querySelector('[data-v="rows"]').textContent = c.rows;
      var box = el.querySelector('[data-box]'), sample = [
        { html: '<span style="color:#4ade80">\u25CF</span> 19:30&nbsp; Новости' }, { html: '19:55&nbsp; Погода' },
        { html: '20:00&nbsp; Фильм' }, { html: '21:45&nbsp; Концерт', dim: true }];
      box.style.cssText = 'padding:.6em;border-radius:.6em;' + navBoxCss(c);
      box.innerHTML = navRowsHtml(sample.slice(0, Math.min(c.rows, sample.length)), 1, c);
    }
    function save(k, v) { var c = navCfg(); c[k] = v; try { localStorage.setItem('wtw_navcfg', JSON.stringify(c)); } catch (e) {} paint(); }
    el.addEventListener('input', function (e) {
      var k = e.target.getAttribute && e.target.getAttribute('data-k');
      if (k) save(k, e.target.type === 'color' ? e.target.value : +e.target.value);
    });
    el.addEventListener('click', function (e) {
      var act = e.target.getAttribute && e.target.getAttribute('data-act');
      if (act === 'reset') { try { localStorage.removeItem('wtw_navcfg'); } catch (x) {} paint(); }
      else if (act === 'close' || e.target === el) closeSettings();
    });
    el.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' || e.key === 'F2') { e.preventDefault(); e.stopPropagation(); closeSettings(); }
    });
    paint();
    var first = el.querySelector('input'); if (first) first.focus();
  }

  /* ------------------------------------------------------------ перемещение по передачам канала (вверх/вниз + Enter) */
  var nav = null;
  function cancelNav(recenter) {
    if (!nav) return;
    clearTimeout(nav.timer);
    if (nav.el) nav.el.remove();
    [].forEach.call(document.querySelectorAll('.wtw-cursor'), function (r) { r.classList.remove('wtw-cursor'); });
    nav = null;
    if (recenter) revealAndCenter(watchedRowEl() || nowRowEl());
  }
  /* ---- вид наэкранного меню передач (настраивается, хранится в localStorage) */
  var NAV_DEF = { opacity: 90, bg: '#000000', fg: '#ffffff', font: 100, rows: 9 };
  function navCfg() {
    var c = null;
    try { c = JSON.parse(localStorage.getItem('wtw_navcfg') || 'null'); } catch (e) {}
    var o = Object.assign({}, NAV_DEF, c || {});
    o.opacity = Math.max(20, Math.min(100, +o.opacity || NAV_DEF.opacity));
    o.font = Math.max(60, Math.min(250, +o.font || NAV_DEF.font));
    o.rows = Math.max(3, Math.min(21, Math.round(+o.rows || NAV_DEF.rows)));
    return o;
  }
  function hexRgba(h, a) {
    var m = /^#?([0-9a-f]{6})$/i.exec(h || '') || [null, '000000'], n = parseInt(m[1], 16);
    return 'rgba(' + (n >> 16 & 255) + ',' + (n >> 8 & 255) + ',' + (n & 255) + ',' + a + ')';
  }
  function navBoxCss(c) {
    return 'background:' + hexRgba(c.bg, c.opacity / 100) + ';color:' + c.fg + ';font:' + (1.27 * c.font / 100).toFixed(3) + 'vmax/1.3 sans-serif;';
  }
  function navRowsHtml(items, cursor, c) {
    var html = '';
    items.forEach(function (it, k) {
      html += '<div style="padding:.3em .6em;border-radius:.3em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;' +
        (k === cursor ? 'background:#2563eb;color:#fff;' : '') + (it.dim ? 'opacity:.45;' : '') + '">' + it.html + '</div>';
    });
    return html + '<div style="padding:.4em .6em 0;opacity:.65;font-size:.8em">Enter \u2014 включить &middot; Esc \u2014 отмена &middot; F2 \u2014 настройки меню</div>';
  }
  function renderNav() {
    var N = nav, c = navCfg(), rows = Math.min(c.rows, N.list.length);
    var from = Math.max(0, Math.min(N.list.length - rows, N.i - Math.floor(rows / 2)));
    var wr = watchedRowEl(), wid = wr ? wr.id.replace('epg-row-', '') : null, nowEl = nowRowEl(), nid = nowEl ? nowEl.id.replace('epg-row-', '') : null;
    var items = [];
    for (var k = from; k < from + rows; k++) {
      var p = N.list[k], el = rowEl(p.id), ok = !!(el && el.getAttribute('onclick'));
      var mark = p.id === nid ? '<span style="color:#4ade80">\u25CF</span> ' : (p.id === wid ? '<span style="color:#f87171">\u25B6</span> ' : '');
      items.push({ html: mark + clock(p.start) + '&nbsp; ' + esc(p.title), dim: !ok });
    }
    N.el.style.cssText = 'position:fixed;z-index:2147483000;right:2vmax;top:12vh;width:36vmax;max-width:50vw;padding:.6em;' +
      'border-radius:.6em;pointer-events:none;' + navBoxCss(c);
    N.el.innerHTML = navRowsHtml(items, N.i - from, c);
    [].forEach.call(document.querySelectorAll('.wtw-cursor'), function (r) { r.classList.remove('wtw-cursor'); });
    var row = rowEl(N.list[N.i].id);
    if (row) { row.classList.add('wtw-cursor'); revealAndCenter(row); }
  }
  function navMove(dir) {
    if (!nav) {
      var list = programList();
      if (!list.length) return osd('Передачи не загружены');
      var i = currentProgramIndex(list);
      if (i < 0) i = list.length - 1;
      var el = document.createElement('div');
      el.id = 'wtwNav';
      document.body.appendChild(el);
      nav = { list: list, i: i, el: el, timer: null };
    }
    nav.i = Math.max(0, Math.min(nav.list.length - 1, nav.i + dir));
    clearTimeout(nav.timer);
    nav.timer = setTimeout(function () { cancelNav(true); }, 8000);
    renderNav();
  }
  function commitNav() {
    var N = nav, p = N.list[N.i], el = clickable(p.id);
    cancelNav(false);
    if (!el) return osd(p.start > Date.now() ? 'Передача ещё не началась' : 'Эта передача уже не в архиве');
    if (el.querySelector('.efirLabel')) { if (playLive()) osd('Прямой эфир'); return; }
    var ri = rowInfo(p.id);
    if (ri && ri.dayKey && typeof window.showEpgDayTab === 'function') window.showEpgDayTab(ri.dayKey);
    preferRowId = p.id;
    el.click();
    centerRow(el);
    osd(p.title + '\n' + clock(p.start) + ' - ' + clock(p.stop));
  }

  function isTyping(e) {
    var t = e.target;
    return !!t && (/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) || t.isContentEditable);
  }
  var BACK_KEYS = { BrowserBack: 1, GoBack: 1, XF86Back: 1, Back: 1, BrowserBackward: 1 };
  function onKey(e) {
    if (BACK_KEYS[e.key] && !isTyping(e)) { if (!e.repeat) onBack(e); return; }   // «Назад» на пульте
    if (dlg) return dlgKey(e);
    if (sp) return;
    if (isTyping(e) || e.altKey || e.metaKey) return;
    var k = e.key, c = e.ctrlKey, handled = true, mode = OPTS.updown;
    if (hist) {
      if (c) return;
      histKey(e);
      e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
      return;
    }
    if (picker) {
      if (c) return;
      pickerKey(e);
      e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
      return;
    }
    if (nav && k !== 'ArrowUp' && k !== 'ArrowDown' && k !== 'Enter' && k !== 'Escape' && !e.ctrlKey && !e.shiftKey) cancelNav(true);
    if (k === 'ArrowLeft' || k === 'ArrowRight') {
      var dir = k === 'ArrowLeft' ? -1 : 1;
      if (c) { if (!e.shiftKey && !e.repeat) switchProgram(dir); else if (e.shiftKey) handled = false; }
      else if (!e.shiftKey) holdSeek(e, dir);
      else handled = false;
    } else if (k === 'ArrowUp' || k === 'ArrowDown') {
      var up = k === 'ArrowUp';
      if (e.shiftKey) handled = false;
      else {
        var asVolume = (c && mode !== 'volume') || (!c && mode === 'volume');
        if (asVolume) {
          var now = Date.now();
          if (!e.repeat || now - lastVolAt > 90) { lastVolAt = now; setVolume(up ? 0.05 : -0.05); }
        } else if (mode === 'programs' && !c) { if (!e.repeat || nav) navMove(up ? -1 : 1); }
        else if (!e.repeat) switchChannel(up ? -1 : 1);
      }
    } else if (k === 'PageUp' || k === 'PageDown') {
      if (!e.repeat) switchChannel(k === 'PageUp' ? -1 : 1);
    } else if (k === 'Enter' && nav) {
      commitNav();
    } else if (k === 'Enter' && theater && !c) {
      if (!e.repeat) togglePause();                                  // OK на пульте в полноэкранном режиме
    } else if ((k === ' ' || k === 'Spacebar') && !c) {
      if (!e.repeat) togglePause();
    } else if ((k === 'Home' || k === 'BrowserHome' || k === 'GoHome') && !c) {
      if (!e.repeat) emit('cmd', 'fs');                              // «Домой» на пульте: полный экран / обычный
    } else if (k === 'F2') {
      openSettings();
    } else if ((k === 'h' || k === 'H') && c && !e.shiftKey) {
      openHist();
    } else if (k === 'Backspace') {
      if (!e.repeat) openPicker();
    } else if (k === 'Escape' && nav) {
      cancelNav(true);
    } else if (k === 'Escape' && theater) {
      emit('cmd', 'fs-off'); window.__wtwTheater(false);
    } else handled = false;
    if (handled) { e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation(); }
  }
  /* «Назад» на пульте работает как правая кнопка мыши: закрываем то, что открыто; в полном экране выходим из него */
  function onBack(e) {
    e.preventDefault(); e.stopPropagation();
    if (dlg) return closeDlg();
    if (sp) return closeSettings();
    if (hist) return closeHist();
    if (picker) return closePicker();
    if (nav) return cancelNav(true);
    if (theater) { emit('cmd', 'fs-off'); window.__wtwTheater(false); }
  }

  function overVideoArea(t) {
    var v = videoEl();
    return !!t && !!v && (t === v || v.contains(t) || (t.closest && t.closest('#progressBar,#wtwProg,#wtwOsd')));
  }
  function onWheel(e) {
    if (e.ctrlKey) { e.preventDefault(); e.stopPropagation(); emit('cmd', e.deltaY < 0 ? 'zoom+' : 'zoom-'); return; }
    if (picker || dlg || sp || hist) return;
    if (!overVideoArea(e.target)) return;      // над списками колесо прокручивает списки
    e.preventDefault(); e.stopPropagation();
    setVolume(e.deltaY < 0 ? 0.05 : -0.05);
  }
  function initControls() {
    injectCss();
    injectHelpButton();
    var v = videoEl();
    if (v) {
      v.setAttribute('controlslist', 'nofullscreen');          // свой полный экран (с шкалой и подсказками)
      v.addEventListener('dblclick', function (e) { e.preventDefault(); emit('cmd', 'fs'); });
      v.addEventListener('ended', function () {                       // конец архивной передачи -> следующая
        if (cur.mode !== 'archive') return;
        log('ended, next program');
        switchProgram(1);
      });
      restoreVolume();
    }
    if (OPTS.hotkeys) {
      window.addEventListener('keydown', onKey, true);
      document.addEventListener('contextmenu', onBack, true);
      window.addEventListener('wheel', onWheel, { capture: true, passive: false });
    }
  }

  /* ------------------------------------------------------------ фокус страницы */
  var focusState = true;
  function reportFocus() {
    var f = document.hasFocus();
    if (f !== focusState) { focusState = f; emit('focus', f ? '1' : '0'); }
  }
  /* приложение пересылает сюда клавиши, пока Chromium «оглох» (страница без фокуса) */
  window.__wtwKey = function (o) {
    onKey({ key: o.key, ctrlKey: !!o.ctrl, shiftKey: !!o.shift, altKey: false, metaKey: false, repeat: !!o.repeat,
            target: document.body, preventDefault: function () {}, stopPropagation: function () {}, stopImmediatePropagation: function () {} });
  };

  /* ------------------------------------------------------------ запуск */
  waitFor(adapterReady, 60000, function (ok) {
    if (!ok) { log('player API not found, extras inactive'); return; }
    hookPlayer();
    initControls();
    observeEpg();
    if (OPTS.resume) restore();
    setInterval(function () { updateBar(); updateGroupHl(); injectHelpButton(); injectJump(); wrapLogout(); updateRowStates(); histTick(); }, 500);
    window.addEventListener('focus', reportFocus);
    window.addEventListener('blur', reportFocus);
    setInterval(reportFocus, 300);
    log('extras active', JSON.stringify(OPTS));
  });
})();

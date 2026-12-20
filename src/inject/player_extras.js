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
 * Параметры приходят из window.__WTW_OPTS: {resume, programBar, hotkeys, debug}.
 */
(function () {
  'use strict';
  if (window.__wtwExtras) return;
  window.__wtwExtras = true;

  var OPTS = Object.assign({ resume: true, programBar: true, hotkeys: true, debug: false }, window.__WTW_OPTS || {});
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
            preferRowId = id;
            ri.row.click();
            setTimeout(function () { centerRow(ri.row); }, 100);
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
  var centerTimer = null;
  function autoCenter() {
    clearTimeout(centerTimer);
    centerTimer = setTimeout(function () {
      var row = preferRowId && rowEl(preferRowId);
      if (!row) { var lab = document.querySelector('#epg-days-data-tabs .efirLabel'); row = lab && lab.closest('.epgRows'); }
      if (row) centerRow(row);
    }, 250);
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
    var d = document.createElement('div');
    d.className = 'flex w-fit px-[1vmax] justify-center items-center';
    d.style.cssText = 'display:flex;align-items:center;padding:0 1vmax';
    d.innerHTML = '<div id="wtwHelpBtn" title="Справка (F1)" style="cursor:pointer;font:700 1.2vmax/1 sans-serif;border:2px solid #52525b;' +
      'border-radius:50%;width:1.9vmax;height:1.9vmax;display:flex;align-items:center;justify-content:center;color:#52525b;margin-top:.3vmax">?</div>';
    holder.parentNode.insertBefore(d, holder);
    d.addEventListener('click', function () { emit('cmd', 'help'); });
  }

  function isTyping(e) {
    var t = e.target;
    return !!t && (/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) || t.isContentEditable);
  }
  function onKey(e) {
    if (isTyping(e) || e.altKey || e.metaKey) return;
    var k = e.key, c = e.ctrlKey, handled = true;
    if (k === 'ArrowLeft' || k === 'ArrowRight') {
      var dir = k === 'ArrowLeft' ? -1 : 1;
      if (c) { if (!e.shiftKey && !e.repeat) switchProgram(dir); else if (e.shiftKey) handled = false; }
      else if (!e.shiftKey) holdSeek(e, dir);
      else handled = false;
    } else if (k === 'ArrowUp' || k === 'ArrowDown') {
      var up = k === 'ArrowUp';
      if (c) { if (!e.shiftKey && !e.repeat) switchChannel(up ? -1 : 1); else if (e.shiftKey) handled = false; }
      else if (!e.shiftKey) {
        var now = Date.now();
        if (!e.repeat || now - lastVolAt > 90) { lastVolAt = now; setVolume(up ? 0.05 : -0.05); }
      } else handled = false;
    } else if (k === 'Escape' && theater) {
      emit('cmd', 'fs-off'); window.__wtwTheater(false);
    } else handled = false;
    if (handled) { e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation(); }
  }
  function overVideoArea(t) {
    var v = videoEl();
    return !!t && !!v && (t === v || v.contains(t) || (t.closest && t.closest('#progressBar,#wtwProg,#wtwOsd')));
  }
  function onWheel(e) {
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
      restoreVolume();
    }
    if (OPTS.hotkeys) {
      window.addEventListener('keydown', onKey, true);
      window.addEventListener('wheel', onWheel, { capture: true, passive: false });
    }
  }

  /* ------------------------------------------------------------ запуск */
  waitFor(adapterReady, 60000, function (ok) {
    if (!ok) { log('player API not found, extras inactive'); return; }
    hookPlayer();
    initControls();
    observeEpg();
    if (OPTS.resume) restore();
    setInterval(function () { updateBar(); updateGroupHl(); injectHelpButton(); }, 500);
    log('extras active', JSON.stringify(OPTS));
  });
})();

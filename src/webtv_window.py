#!/usr/bin/env python3
"""WebTV Window: лёгкое отдельное окно для веб-плеера IPTV (Qt WebEngine).

- интерфейс сайта остаётся родным (внутри Chromium из Qt WebEngine);
- cookies принудительно сохраняются на диск, у каждой учётной записи свой профиль;
- автологин: подставляет логин/пароль, ставит «Запомнить меня», жмёт «Войти»;
- капчу программа не обходит: ждёт, пока человек её пройдёт;
- несколько учётных записей и переключение между ними (Ctrl+Shift+A);
- --diag: диагностика (кодеки, форма входа, адреса запросов без query) с маскировкой секретов.
"""
import argparse
import hashlib
import json
import os
import re
import shutil
import sys
import time
from pathlib import Path
from urllib.parse import urlsplit

__version__ = "0.9.0"
GITHUB_URL = "https://github.com/Nidaya-cla/webtv-window"
APP_TITLE = "Alla ya v bar"
APP_NAME = "webtv-window"

CONFIG_DIR = Path(os.environ.get("XDG_CONFIG_HOME", Path.home() / ".config")) / APP_NAME
DATA_DIR = Path(os.environ.get("XDG_DATA_HOME", Path.home() / ".local/share")) / APP_NAME
CONFIG_FILE = CONFIG_DIR / "config.json"
DIAG_LOG = DATA_DIR / "diag.log"
PROFILES_DIR = DATA_DIR / "profiles"

# Флаги Chromium нужно задать до создания QApplication
_flags = os.environ.get("QTWEBENGINE_CHROMIUM_FLAGS", "")
_flags += " --autoplay-policy=no-user-gesture-required"
if hasattr(os, "geteuid") and os.geteuid() == 0:
    _flags += " --no-sandbox"  # запуск под root (старый Kali), иначе Chromium не стартует
os.environ["QTWEBENGINE_CHROMIUM_FLAGS"] = _flags.strip()

from PyQt6.QtCore import QEvent, QObject, QTimer, QUrl, Qt, pyqtSignal
from PyQt6.QtGui import QDesktopServices, QIcon, QKeySequence, QShortcut
from PyQt6.QtWebEngineCore import (
    QWebEnginePage,
    QWebEngineProfile,
    QWebEngineScript,
    QWebEngineSettings,
    QWebEngineUrlRequestInterceptor,
)
from PyQt6.QtWebEngineWidgets import QWebEngineView
from PyQt6.QtWidgets import (
    QApplication,
    QDialog,
    QDialogButtonBox,
    QFormLayout,
    QHBoxLayout,
    QInputDialog,
    QLabel,
    QLineEdit,
    QListWidget,
    QMainWindow,
    QMessageBox,
    QPlainTextEdit,
    QPushButton,
    QTextBrowser,
    QVBoxLayout,
)


# ---------------------------------------------------------------- конфиг
def normalize_url(url):
    url = (url or "").strip()
    if url and "://" not in url:
        url = "https://" + url
    return url


def site_domain(url):
    host = urlsplit(url).hostname or ""
    return ".".join(host.split(".")[-2:])


def profile_key(login):
    """Безопасное имя каталога профиля для логина."""
    safe = re.sub(r"[^A-Za-z0-9_.-]+", "_", login)[:40]
    if safe != login or not safe:
        safe = (safe or "acc") + "-" + hashlib.sha1(login.encode("utf-8")).hexdigest()[:8]
    return safe


def load_config():
    try:
        cfg = json.loads(CONFIG_FILE.read_text(encoding="utf-8"))
    except Exception:
        cfg = {}
    if "accounts" not in cfg:  # миграция со старого формата {login, password}
        accounts = []
        if cfg.get("login") and cfg.get("password"):
            accounts.append({"login": cfg["login"], "password": cfg["password"]})
        cfg = {"url": cfg.get("url", ""), "accounts": accounts, "active": 0}
    cfg.setdefault("url", "")
    cfg.setdefault("active", 0)
    if not (0 <= cfg["active"] < len(cfg["accounts"])):
        cfg["active"] = 0
    return cfg


def save_config(cfg):
    CONFIG_DIR.mkdir(parents=True, exist_ok=True)
    fd = os.open(CONFIG_FILE, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(cfg, f, ensure_ascii=False, indent=1)
    os.chmod(CONFIG_FILE, 0o600)


# ---------------------------------------------------------------- размер окна и масштаб по мониторам
def screen_signature():
    """Подпись набора мониторов: при смене монитора сохранённый размер и масштаб не применяются."""
    parts = []
    for sc in QApplication.screens():
        g = sc.geometry()
        parts.append(f"{sc.name()}:{g.width()}x{g.height()}@{sc.devicePixelRatio():.2f}")
    return "|".join(sorted(parts))


# ---------------------------------------------------------------- диагностика
_REDACT = [
    (re.compile(r"(?i)((?:pass(?:word|wd)?|pwd|secret|token|api_?key|login|user)[A-Za-z_]*\s*[:=]\s*)[^\s;,&\"']+"), r"\1***"),
    (re.compile(r"\b[0-9a-fA-F]{32,64}\b"), "<hash>"),
]


def redact(text):
    for rx, rep in _REDACT:
        text = rx.sub(rep, text)
    return text


def diag(msg):
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    with open(DIAG_LOG, "a", encoding="utf-8") as f:
        f.write(time.strftime("%H:%M:%S ") + redact(msg) + "\n")


class Interceptor(QWebEngineUrlRequestInterceptor):
    """Пишет адреса запросов БЕЗ query-части (там могут быть токены)."""

    def __init__(self):
        super().__init__()
        self.seen = set()

    def interceptRequest(self, info):
        u = info.requestUrl()
        if u.scheme() in ("data", "blob", "qrc"):
            return
        key = (u.host(), u.path())
        if key in self.seen:
            return
        self.seen.add(key)
        diag(f"REQ {info.requestMethod().data().decode()} {u.scheme()}://{u.host()}{u.path()}")


WTW_MARK = "\u0001WTW\u0001"


class Page(QWebEnginePage):
    programTitle = pyqtSignal(str)   # название текущей передачи (из вставки в страницу)
    command = pyqtSignal(str)        # fs, fs-off, help, zoom+, zoom-, logout
    focusState = pyqtSignal(bool)    # есть ли у страницы фокус ввода (по document.hasFocus())

    def __init__(self, profile, parent, diag_mode, domain):
        super().__init__(profile, parent)
        self.diag_mode = diag_mode
        self.domain = domain

    def acceptNavigationRequest(self, url, nav_type, is_main_frame):
        # внешние ссылки открываем в обычном браузере
        host = url.host()
        if (
            is_main_frame
            and nav_type == QWebEnginePage.NavigationType.NavigationTypeLinkClicked
            and host
            and self.domain
            and not host.endswith(self.domain)
        ):
            QDesktopServices.openUrl(url)
            return False
        return super().acceptNavigationRequest(url, nav_type, is_main_frame)

    def javaScriptConsoleMessage(self, level, message, line, source):
        if message.startswith(WTW_MARK):
            kind, _, payload = message[len(WTW_MARK):].partition("\u0001")
            if kind == "title":
                self.programTitle.emit(payload)
            elif kind == "cmd":
                self.command.emit(payload)
            elif kind == "focus":
                self.focusState.emit(payload == "1")
            return
        if self.diag_mode:
            diag(f"JS-CONSOLE {message[:300]}")


# ---------------------------------------------------------------- дополнения для плеера
def build_extras_script(cfg, diag_mode):
    """Скрипт inject/player_extras.js: память последней передачи и шкала передачи.
    Сам включается только на страницах с нужным API плеера."""
    here = Path(__file__).resolve().parent
    for path in (here / "inject" / "player_extras.js",
                 Path("/usr/lib/webtv-window/inject/player_extras.js")):
        if path.exists():
            break
    else:
        return None
    opts = {"resume": bool(cfg.get("resume", True)),
            "programBar": bool(cfg.get("program_bar", True)),
            "hotkeys": bool(cfg.get("hotkeys", True)),
            "updown": cfg.get("updown", "programs") if cfg.get("updown", "programs") in ("programs", "channels", "volume") else "programs",
            "debug": bool(diag_mode)}
    script = QWebEngineScript()
    script.setName("wtw-extras")
    script.setSourceCode("window.__WTW_OPTS = " + json.dumps(opts) + ";\n" + path.read_text(encoding="utf-8"))
    script.setInjectionPoint(QWebEngineScript.InjectionPoint.DocumentReady)
    script.setWorldId(QWebEngineScript.ScriptWorldId.MainWorld)
    script.setRunsOnSubFrames(False)
    return script


# ---------------------------------------------------------------- JS
JS_AUTOLOGIN = r"""
(function(login, pass){
  function vis(el){
    if(!el) return false;
    var r = el.getBoundingClientRect(), cs = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none';
  }
  function all(sel, root){ return Array.prototype.slice.call((root || document).querySelectorAll(sel)); }
  var BTN = 'button, input[type=submit], input[type=button], [role=button]';
  var LOGIN_RX = /^\s*(вход|войти|login|log in|sign in|enter)\s*$/i;
  var pw = all('input[type=password]').filter(vis)[0];
  if(!pw) return 'no-form';
  // контейнер формы: <form> или ближайший предок, где есть видимая кнопка
  var scope = pw.closest('form');
  if(!scope){
    scope = pw.parentElement;
    for(var n = 0; n < 8 && scope && !all(BTN, scope).some(vis); n++) scope = scope.parentElement;
  }
  scope = scope || document.body;
  var user = all('input', scope).filter(function(i){
    var t = (i.type || 'text').toLowerCase();
    return vis(i) && (t === 'text' || t === 'email' || t === 'tel');
  })[0];
  if(!user) return 'no-user-field';
  function setv(el, v){
    if(el.value === v) return;
    var d = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
    d.set.call(el, v);
    el.dispatchEvent(new Event('input', {bubbles: true}));
    el.dispatchEvent(new Event('change', {bubbles: true}));
  }
  setv(user, login);
  setv(pw, pass);
  // "Запомнить меня" - чтобы сайт выдал долгоживущую cookie
  var rm = all('input[type=checkbox]', scope).filter(function(c){
    var lab = (c.id + ' ' + c.name + ' ' + (c.labels && c.labels[0] ? c.labels[0].textContent : ''));
    return vis(c) && /remember|запомни/i.test(lab);
  })[0];
  if(rm && !rm.checked) rm.click();
  // капчу не обходим: ждём, пока человек её пройдёт
  var hasCaptcha = document.querySelector('.h-captcha, .g-recaptcha, [data-sitekey], iframe[data-hcaptcha-widget-id], textarea[name$="captcha-response"]');
  if(hasCaptcha){
    var solved = all('textarea[name$="captcha-response"]').some(function(t){ return t.value && t.value.length > 0; });
    if(!solved) return 'need-captcha';
  }
  var btns = all(BTN, scope).filter(vis);
  var btn = btns.filter(function(b){ return LOGIN_RX.test(b.textContent || b.value || ''); })[0]
         || btns.filter(function(b){ return b.type === 'submit'; })[0]
         || btns[0];
  if(!btn){  // кнопка-не-кнопка (div/a с текстом "Войти")
    btn = all('div, a, span', scope).filter(function(e){ return vis(e) && e.children.length === 0 && LOGIN_RX.test(e.textContent || ''); })[0];
  }
  if(btn){ btn.click(); return 'submitted'; }
  var form = pw.closest('form');
  if(form && form.requestSubmit){ form.requestSubmit(); return 'submitted'; }
  ['keydown', 'keypress', 'keyup'].forEach(function(n){
    pw.dispatchEvent(new KeyboardEvent(n, {key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true}));
  });
  return 'submitted';
})(%s, %s)
"""

JS_DIAG = r"""
(function(){
  var out = {};
  out.ua = navigator.userAgent;
  var v = document.createElement('video');
  out.hls_native = v.canPlayType('application/vnd.apple.mpegurl');
  out.mse = typeof MediaSource !== 'undefined';
  if(out.mse){
    ['video/mp4; codecs="avc1.64001f,mp4a.40.2"',
     'video/mp4; codecs="hvc1.1.6.L93.B0"',
     'video/mp4; codecs="hev1.1.6.L93.B0"',
     'video/mp4; codecs="mp4a.40.2"',
     'video/mp2t; codecs="avc1.64001f,mp4a.40.2"',
     'video/webm; codecs="vp9"'].forEach(function(t){ out[t] = MediaSource.isTypeSupported(t); });
  }
  out.has_hlsjs = typeof Hls !== 'undefined';
  out.password_inputs_visible = Array.prototype.slice.call(document.querySelectorAll('input[type=password]')).filter(function(e){
    var r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; }).length;
  out.cookie_names = document.cookie.split(';').map(function(c){ return c.split('=')[0].trim(); });
  return JSON.stringify(out);
})()
"""


# ---------------------------------------------------------------- диалоги
class CredDialog(QDialog):
    """Логин/пароль (и по желанию адрес плеера)."""

    def __init__(self, parent=None, title="Учётная запись", text="", with_url=False,
                 url="", login=""):
        super().__init__(parent)
        self.setWindowTitle(title)
        lay = QVBoxLayout(self)
        if text:
            lay.addWidget(QLabel(text))
        form = QFormLayout()
        self.url = QLineEdit(url)
        self.url.setPlaceholderText("https://адрес-веб-плеера/")
        self.login = QLineEdit(login)
        self.password = QLineEdit()
        self.password.setEchoMode(QLineEdit.EchoMode.Password)
        if with_url:
            form.addRow("Адрес плеера:", self.url)
        form.addRow("Логин:", self.login)
        form.addRow("Пароль:", self.password)
        lay.addLayout(form)
        bb = QDialogButtonBox(
            QDialogButtonBox.StandardButton.Ok | QDialogButtonBox.StandardButton.Cancel
        )
        bb.accepted.connect(self.accept)
        bb.rejected.connect(self.reject)
        lay.addWidget(bb)
        self.setMinimumWidth(380)


class AccountsDialog(QDialog):
    def __init__(self, win):
        super().__init__(win)
        self.win = win
        self.setWindowTitle("Учётные записи")
        self.setMinimumWidth(380)
        lay = QVBoxLayout(self)
        lay.addWidget(QLabel("Выберите запись и нажмите «Войти под выбранной»."))
        self.list = QListWidget()
        self.list.itemDoubleClicked.connect(lambda _i: self.on_switch())
        lay.addWidget(self.list)
        row = QHBoxLayout()
        for text, fn in (("Добавить", self.on_add), ("Изменить", self.on_edit),
                         ("Удалить", self.on_delete)):
            b = QPushButton(text)
            b.clicked.connect(fn)
            row.addWidget(b)
        lay.addLayout(row)
        row2 = QHBoxLayout()
        b = QPushButton("Адрес плеера…")
        b.clicked.connect(self.on_url)
        row2.addWidget(b)
        b = QPushButton("Войти под выбранной")
        b.setDefault(True)
        b.clicked.connect(self.on_switch)
        row2.addWidget(b)
        b = QPushButton("Закрыть")
        b.clicked.connect(self.accept)
        row2.addWidget(b)
        lay.addLayout(row2)
        self.refresh()

    def refresh(self):
        cfg = self.win.cfg
        self.list.clear()
        for i, a in enumerate(cfg["accounts"]):
            self.list.addItem(("● " if i == cfg["active"] else "   ") + a["login"])
        if cfg["accounts"]:
            self.list.setCurrentRow(cfg["active"])

    def on_switch(self):
        i = self.list.currentRow()
        if i < 0:
            return
        self.accept()
        self.win.switch_account(i)

    def on_add(self):
        d = CredDialog(self, "Новая учётная запись")
        if d.exec() == QDialog.DialogCode.Accepted and d.login.text() and d.password.text():
            self.win.cfg["accounts"].append({"login": d.login.text(), "password": d.password.text()})
            save_config(self.win.cfg)
            self.refresh()

    def on_edit(self):
        i = self.list.currentRow()
        if i < 0:
            return
        old = self.win.cfg["accounts"][i]
        d = CredDialog(self, "Изменить учётную запись",
                       text="Введите новый пароль (логин можно оставить).", login=old["login"])
        if d.exec() == QDialog.DialogCode.Accepted and d.login.text() and d.password.text():
            self.win.cfg["accounts"][i] = {"login": d.login.text(), "password": d.password.text()}
            save_config(self.win.cfg)
            self.refresh()
            if i == self.win.cfg["active"]:
                self.win.switch_account(i)

    def on_delete(self):
        i = self.list.currentRow()
        if i < 0:
            return
        acc = self.win.cfg["accounts"][i]
        if QMessageBox.question(self, "Удалить", f"Удалить запись «{acc['login']}» и её cookies?") \
                != QMessageBox.StandardButton.Yes:
            return
        was_active = i == self.win.cfg["active"]
        del self.win.cfg["accounts"][i]
        self.win.cfg["active"] = 0
        save_config(self.win.cfg)
        if was_active:
            self.win.load_active()
        shutil.rmtree(PROFILES_DIR / profile_key(acc["login"]), ignore_errors=True)
        self.refresh()

    def on_url(self):
        text, ok = QInputDialog.getText(self, "Адрес плеера", "Адрес веб-плеера:",
                                        text=self.win.cfg.get("url", ""))
        text = normalize_url(text)
        if ok and text:
            self.win.cfg["url"] = text
            save_config(self.win.cfg)
            self.win.load_active()


BRIDGE_KEYS = {
    Qt.Key.Key_Left.value: "ArrowLeft", Qt.Key.Key_Right.value: "ArrowRight",
    Qt.Key.Key_Up.value: "ArrowUp", Qt.Key.Key_Down.value: "ArrowDown",
    Qt.Key.Key_Home.value: "Home", Qt.Key.Key_End.value: "End",
    Qt.Key.Key_PageUp.value: "PageUp", Qt.Key.Key_PageDown.value: "PageDown",
    Qt.Key.Key_Return.value: "Enter", Qt.Key.Key_Enter.value: "Enter", Qt.Key.Key_Space.value: " ",
    Qt.Key.Key_Backspace.value: "Backspace", Qt.Key.Key_Escape.value: "Escape", Qt.Key.Key_F2.value: "F2",
}


class KeyTestDialog(QDialog):
    """Показывает коды нажатых кнопок (клавиатура, пульт, мышь): нужно, чтобы настроить нестандартные кнопки."""

    def __init__(self, parent=None):
        super().__init__(parent)
        self.setWindowTitle("Проверка клавиш")
        self.setModal(False)
        lay = QVBoxLayout(self)
        lay.addWidget(QLabel(
            "Нажимайте кнопки пульта, клавиатуры и мыши, пока это окно активно.\n"
            "Здесь видны коды каждой кнопки (они нужны для настройки). Окно можно закрыть кнопкой ниже."))
        self.out = QPlainTextEdit()
        self.out.setReadOnly(True)
        lay.addWidget(self.out)
        row = QHBoxLayout()
        b = QPushButton("Очистить")
        b.clicked.connect(self.out.clear)
        row.addWidget(b)
        b = QPushButton("Закрыть")
        b.clicked.connect(self.close)
        row.addWidget(b)
        lay.addLayout(row)
        self.resize(760, 420)

    def log(self, text):
        self.out.appendPlainText(time.strftime("%H:%M:%S  ") + text)


def key_description(ev):
    key = ev.key()
    try:
        name = Qt.Key(key).name.replace("Key_", "")
    except ValueError:
        name = ""
    seq = QKeySequence(key).toString()
    mods = ev.modifiers()
    mod_names = [n for f, n in ((Qt.KeyboardModifier.ControlModifier, "Ctrl"), (Qt.KeyboardModifier.ShiftModifier, "Shift"),
                                (Qt.KeyboardModifier.AltModifier, "Alt"), (Qt.KeyboardModifier.MetaModifier, "Meta")) if mods & f]
    return (f"{seq or name or '?':<14} Qt={name or '-'} (0x{key:x})  скан-код={ev.nativeScanCode()}  "
            f"vk={ev.nativeVirtualKey()}  текст={ev.text()!r}  модификаторы={'+'.join(mod_names) or '-'}"
            + ("  [повтор]" if ev.isAutoRepeat() else ""))


class KeyBridge(QObject):
    """Если Chromium потерял фокус ввода (после смены режима окна), клавиши управления пересылаются странице
    напрямую через JS, иначе они пропадают до клика мышью."""

    def __init__(self, win):
        super().__init__(win)
        self.win = win

    def eventFilter(self, obj, ev):
        w = self.win
        kt = w.keytest
        if kt is not None and kt.isVisible() and QApplication.activeWindow() is kt:
            if ev.type() == QEvent.Type.KeyPress:
                kt.log(key_description(ev))
                if w.args.diag:
                    diag("KEYTEST " + key_description(ev))
                return True                                     # клавиши показываем, но не исполняем
            if ev.type() == QEvent.Type.MouseButtonPress:
                kt.log(f"мышь: кнопка {ev.button().name.replace('Button', '')} (0x{ev.button().value:x})")
            return False
        if ev.type() != QEvent.Type.KeyPress:
            return False
        # «Назад» с пульта (XF86Back): закрыть окно / выйти из полного экрана, как правая кнопка мыши
        if ev.key() == Qt.Key.Key_Back.value and not w.asking and w.page is not None:
            aw = QApplication.activeWindow()
            if aw is None or aw is w:
                w.page.runJavaScript("window.__wtwBack && window.__wtwBack()")
                return True
        if w.page_focused or w.asking or w.page is None:
            return False
        aw = QApplication.activeWindow()
        if aw is not None and aw is not w:
            return False
        key = BRIDGE_KEYS.get(ev.key())
        mods = ev.modifiers()
        if key is None or mods & (Qt.KeyboardModifier.AltModifier | Qt.KeyboardModifier.MetaModifier):
            return False
        payload = {"key": key, "ctrl": bool(mods & Qt.KeyboardModifier.ControlModifier),
                   "shift": bool(mods & Qt.KeyboardModifier.ShiftModifier), "repeat": ev.isAutoRepeat()}
        w.page.runJavaScript("window.__wtwKey && window.__wtwKey(" + json.dumps(payload) + ")")
        return True


HELP_HTML = """
<p style="margin-top:0"><b>Alla ya v bar</b> &middot; версия <b>@VERSION@</b><br>
<a href="@GITHUB@">@GITHUB@</a></p>
<h3 style="margin-top:0">Клавиши (и D-pad пульта)</h3>
<table cellspacing="4">
<tr><td><b>&larr; / &rarr;</b></td><td>перемотка &minus;10 / +10 секунд (удерживайте для непрерывной перемотки)</td></tr>
<tr><td><b>&uarr; / &darr;</b></td><td>перемещение по передачам этого канала, <b>Enter</b> включает выбранную, <b>Esc</b> отмена</td></tr>
<tr><td><b>Ctrl + &uarr; / &darr;</b></td><td>громкость выше / ниже</td></tr>
<tr><td><b>Ctrl + &larr; / &rarr;</b></td><td>сразу предыдущая / следующая передача (после последней архивной включается эфир; в эфире вперёд нельзя)</td></tr>
<tr><td><b>PageUp / PageDown</b></td><td>предыдущий / следующий канал</td></tr>
<tr><td><b>Правая кнопка мыши</b> или «Назад» на пульте</td><td>закрыть окно выбора, меню передач, настройки или подтверждение; в полном экране выйти из него</td></tr>
<tr><td><b>Ctrl + H</b> или кнопка &#10226; в шапке</td><td>история просмотра: что смотрели раньше (Enter возвращает на тот же канал, в ту же передачу и в то же место)</td></tr>
<tr><td><b>Ctrl + Shift + K</b></td><td>проверка клавиш: показывает коды кнопок пульта и мыши</td></tr>
<tr><td><b>Backspace</b></td><td>окно «категории &ndash; каналы &ndash; передачи» (&larr; &rarr; столбцы, &uarr; &darr; выбор, Enter открыть, Backspace/Esc закрыть)</td></tr>
<tr><td><b>Пробел</b></td><td>пауза / продолжить</td></tr>
<tr><td><b>Enter</b> (OK на пульте)</td><td>в полноэкранном режиме пауза / продолжить (когда открыт список передач или окно выбора, подтверждает выбор)</td></tr>
<tr><td><b>F11</b>, <b>Home</b> (&laquo;Домой&raquo; на пульте) или двойной клик по видео</td><td>полный экран и обратно (<b>Esc</b> тоже выходит)</td></tr>
<tr><td><b>F2</b> или кнопка &#9881; в шапке</td><td>настройки меню передач (прозрачность, общая и для окна выбора, цвета, размер шрифта, высота; есть &laquo;Вернуть умолчания&raquo;)</td></tr>
<tr><td><b>Ctrl + +</b> / <b>Ctrl + &minus;</b> / <b>Ctrl + 0</b></td><td>масштаб интерфейса больше / меньше / 100% (также Ctrl + колесо)</td></tr>
<tr><td><b>Ctrl + B</b></td><td>шкала передачи вкл/выкл</td></tr>
<tr><td><b>Ctrl + Shift + A</b></td><td>учётные записи и адрес плеера</td></tr>
<tr><td><b>F5</b> / <b>Ctrl + R</b></td><td>перезагрузить страницу</td></tr>
<tr><td><b>F1</b></td><td>эта справка</td></tr>
<tr><td><b>Ctrl + Q</b></td><td>выход</td></tr>
</table>
<h3>Мышь</h3>
<table cellspacing="4">
<tr><td><b>Колесо над видео</b></td><td>громкость (над списками колесо прокручивает списки)</td></tr>
<tr><td><b>Ctrl + колесо</b></td><td>масштаб интерфейса</td></tr>
<tr><td><b>Клик по шкале под видео</b></td><td>перемотка в нужное место передачи</td></tr>
<tr><td><b>Двойной клик по видео</b></td><td>полный экран</td></tr>
<tr><td><b>&laquo;&#9737;&raquo;/&laquo;К текущей передаче&raquo;</b> над списком передач</td><td>прыжок списка на то, что смотрим</td></tr>
<tr><td><b>Кнопка &#10226; в шапке</b></td><td>история просмотра</td></tr>
<tr><td><b>Кнопка &#9776; в шапке</b></td><td>окно «категории &ndash; каналы &ndash; передачи»</td></tr>
<tr><td><b>Кнопка &laquo;?&raquo; в шапке</b></td><td>эта справка</td></tr>
<tr><td><b>Кнопка &#9881; в шапке</b></td><td>настройки меню передач</td></tr>
</table>
<p style="color:#666">В списке передач: ряд просматриваемой передачи светло-красный, ряд прямого эфира светло-зелёный.
Если нужно, чтобы &uarr; / &darr; переключали каналы или громкость, задайте в config.json <code>"updown": "channels"</code> или <code>"volume"</code>.</p>
"""


class HelpDialog(QDialog):
    """Небольшое немодальное окно справки: ничего в основном окне не меняет."""

    def __init__(self, parent=None):
        super().__init__(parent)
        self.setWindowTitle("Справка")
        self.setModal(False)
        lay = QVBoxLayout(self)
        view = QTextBrowser()
        view.setOpenLinks(False)
        view.anchorClicked.connect(lambda url: QDesktopServices.openUrl(url))
        view.setHtml(HELP_HTML.replace("@VERSION@", __version__).replace("@GITHUB@", GITHUB_URL))
        lay.addWidget(view)
        row = QHBoxLayout()
        kb = QPushButton("Проверка клавиш пульта…")
        kb.clicked.connect(lambda: parent.show_keytest() if parent is not None else None)
        row.addWidget(kb)
        b = QPushButton("Закрыть")
        b.clicked.connect(self.close)
        row.addWidget(b)
        lay.addLayout(row)
        self.resize(640, 560)


# ---------------------------------------------------------------- окно
class Window(QMainWindow):
    def __init__(self, args):
        super().__init__()
        self.args = args
        self.cfg = load_config()
        self.env_url = normalize_url(os.environ.get("WEBTV_URL", ""))   # разовая подмена, в конфиг не пишется
        self.attempts = []          # времена отправок логина
        self.last_attempt = 0.0
        self.asking = False
        self.diag_done = False
        self.captcha_hint = False
        self.program_title = ""
        self.page_focused = True
        self.last_refocus = 0.0
        self.keytest = None
        self.help_dialog = None
        self.profile = None
        self.page = None
        self.interceptor = Interceptor() if args.diag else None

        self.setWindowTitle(APP_TITLE)
        self.zoom = 1.0
        self.ui_timer = QTimer(self)
        self.ui_timer.setSingleShot(True)
        self.ui_timer.timeout.connect(self.save_ui_state)
        self.ui_ready = False
        self.apply_ui_state()
        self.view = QWebEngineView(self)
        self.view.setContextMenuPolicy(Qt.ContextMenuPolicy.NoContextMenu)   # правая кнопка = «Назад»
        self.setCentralWidget(self.view)
        self.statusBar().hide()

        QShortcut(QKeySequence("F11"), self, activated=self.toggle_fullscreen)
        QShortcut(QKeySequence("Ctrl+R"), self, activated=self.view.reload)
        QShortcut(QKeySequence("F5"), self, activated=self.view.reload)
        QShortcut(QKeySequence("Ctrl+Shift+A"), self, activated=self.manage_accounts)
        QShortcut(QKeySequence("Ctrl+Shift+L"), self, activated=self.manage_accounts)
        for seq in ("Ctrl++", "Ctrl+="):
            QShortcut(QKeySequence(seq), self, activated=lambda: self.change_zoom(0.1))
        QShortcut(QKeySequence("Ctrl+-"), self, activated=lambda: self.change_zoom(-0.1))
        QShortcut(QKeySequence("Ctrl+0"), self, activated=lambda: self.change_zoom(reset=True))
        QShortcut(QKeySequence("Ctrl+B"), self, activated=self.toggle_program_bar)
        QShortcut(QKeySequence("F1"), self, activated=self.show_help)
        QShortcut(QKeySequence("Ctrl+Shift+K"), self, activated=self.show_keytest)
        QShortcut(QKeySequence("Ctrl+Q"), self, activated=self.close)

        if not self.start_url or not self.cfg["accounts"]:
            if not self.first_setup():
                sys.exit(0)

        self.timer = QTimer(self)
        self.timer.timeout.connect(self.autologin_tick)
        self.timer.start(2500)
        self.focus_timer = QTimer(self)
        self.focus_timer.timeout.connect(self.ensure_focus)
        self.focus_timer.start(1000)
        self.key_bridge = KeyBridge(self)
        QApplication.instance().installEventFilter(self.key_bridge)
        self.load_active()
        QTimer.singleShot(1500, lambda: setattr(self, "ui_ready", True))

    @property
    def start_url(self):
        return self.env_url or self.cfg.get("url", "")

    # --- первая настройка
    def first_setup(self):
        d = CredDialog(
            self, "Первая настройка", with_url=True, url=self.start_url,
            text="Введите адрес веб-плеера, логин и пароль.\n"
                 "Данные хранятся только на этом компьютере (файл с правами 600).")
        if d.exec() != QDialog.DialogCode.Accepted:
            return False
        url = normalize_url(d.url.text())
        if not url or not d.login.text() or not d.password.text():
            return False
        self.cfg["url"] = url
        self.cfg["accounts"] = [{"login": d.login.text(), "password": d.password.text()}]
        self.cfg["active"] = 0
        save_config(self.cfg)
        return True

    # --- учётные записи и профили
    def current_account(self):
        accs = self.cfg["accounts"]
        return accs[self.cfg["active"]] if accs else None

    def load_active(self):
        """(Пере)создать профиль и страницу под активную запись и открыть сайт."""
        acct = self.current_account()
        key = profile_key(acct["login"]) if acct else "default"
        base = PROFILES_DIR / key
        base.mkdir(parents=True, exist_ok=True)
        old_page, old_profile = self.page, self.profile

        profile = QWebEngineProfile(f"wtw-{key}", self)
        profile.setPersistentStoragePath(str(base / "storage"))
        profile.setCachePath(str(base / "cache"))
        # главное против "забывания" cookies: сохраняем и сессионные
        profile.setPersistentCookiesPolicy(
            QWebEngineProfile.PersistentCookiesPolicy.ForcePersistentCookies)
        if self.interceptor:
            profile.setUrlRequestInterceptor(self.interceptor)

        page = Page(profile, self.view, self.args.diag, site_domain(self.start_url))
        s = page.settings()
        s.setAttribute(QWebEngineSettings.WebAttribute.FullScreenSupportEnabled, True)
        s.setAttribute(QWebEngineSettings.WebAttribute.PlaybackRequiresUserGesture, False)
        extras = build_extras_script(self.cfg, self.args.diag)
        if extras is not None:
            page.scripts().insert(extras)
        page.fullScreenRequested.connect(self.on_fullscreen)
        page.loadFinished.connect(self.on_loaded)
        page.programTitle.connect(self.on_program_title)
        page.focusState.connect(self.on_page_focus)
        page.command.connect(self.on_page_command)
        self.profile, self.page = profile, page
        self.view.setPage(page)
        self.page_focused = True
        self.view.setZoomFactor(self.zoom)
        self.program_title = ""
        self.update_window_title()
        self.attempts.clear()
        self.last_attempt = 0.0
        self.captcha_hint = False
        self.statusBar().hide()
        self.view.load(QUrl(self.start_url))

        if old_page is not None:    # сначала страница, потом профиль
            old_page.deleteLater()
            QTimer.singleShot(1000, old_profile.deleteLater)

    def switch_account(self, idx):
        if not (0 <= idx < len(self.cfg["accounts"])):
            return
        self.cfg["active"] = idx
        save_config(self.cfg)
        self.load_active()

    def manage_accounts(self):
        if self.asking:
            return
        self.asking = True
        try:
            AccountsDialog(self).exec()
        finally:
            self.asking = False

    def toggle_program_bar(self):
        """Включить/выключить шкалу передачи (если страница её поддерживает)."""
        if self.page is not None:
            self.page.runJavaScript(
                "window.__wtwToggleBar ? window.__wtwToggleBar() : 'n/a'",
                lambda r: self.statusBar().showMessage(f"Шкала передачи: {r}", 2500)
                if r in ("on", "off") else None)
            if not self.statusBar().isVisible():
                self.statusBar().show()
                QTimer.singleShot(2600, lambda: None if self.captcha_hint else self.statusBar().hide())

    # --- полный экран
    def on_fullscreen(self, request):
        request.accept()
        if request.toggleOn():
            self.showFullScreen()
        else:
            self.showNormal()

    def toggle_fullscreen(self):
        self.set_fullscreen(not self.isFullScreen())

    def focus_view(self):
        """Вернуть клавиатурный фокус странице. Простого setFocus мало: Qt считает, что фокус уже у виджета,
        а Chromium его потерял, поэтому сначала снимаем фокус, потом ставим заново."""
        if self.view is None:
            return
        aw = QApplication.activeWindow()
        if aw is not None and aw is not self:
            return
        self.last_refocus = time.time()
        self.activateWindow()
        self.view.clearFocus()
        QTimer.singleShot(60, lambda: self.view.setFocus(Qt.FocusReason.ActiveWindowFocusReason))
        if self.page is not None:
            QTimer.singleShot(120, lambda: self.page.runJavaScript("window.focus()"))

    def on_page_focus(self, focused):
        self.page_focused = focused
        if not focused and time.time() - self.last_refocus > 1.5:
            QTimer.singleShot(100, self.ensure_focus)

    def ensure_focus(self):
        """Если окно активно, а у страницы нет фокуса (по версии Qt или Chromium), вернуть его."""
        if self.view is None or self.asking or not self.isActiveWindow():
            return                      # не отбираем фокус у других окон и программ
        fw = QApplication.focusWidget()
        qt_lost = fw is None or not (fw is self.view or self.view.isAncestorOf(fw))
        if (qt_lost or not self.page_focused) and time.time() - self.last_refocus > 1.5:
            self.focus_view()

    def changeEvent(self, e):
        super().changeEvent(e)
        if e.type() in (QEvent.Type.WindowStateChange, QEvent.Type.ActivationChange):
            QTimer.singleShot(250, self.ensure_focus)

    def set_fullscreen(self, on):
        """Полный экран окна + режим «только видео» на странице (чтобы были видны шкала и подсказки)."""
        if on:
            self.showFullScreen()
        else:
            self.showNormal()
        if self.page is not None:
            self.page.runJavaScript(
                f"window.__wtwTheater && window.__wtwTheater({'true' if on else 'false'})")
        for ms in (150, 600, 1500):     # окно меняет состояние не мгновенно
            QTimer.singleShot(ms, self.focus_view)

    # --- масштаб интерфейса и память размера окна
    def change_zoom(self, delta=0.0, reset=False):
        z = 1.0 if reset else round(min(3.0, max(0.5, self.zoom + delta)), 2)
        self.zoom = z
        self.view.setZoomFactor(z)
        self.schedule_ui_save()
        if self.page is not None:
            self.page.runJavaScript(
                f"window.__wtwOsd && window.__wtwOsd('Масштаб {round(z * 100)}%')")

    def apply_ui_state(self):
        """Применить сохранённые размер/положение/масштаб, если набор мониторов тот же."""
        st = self.cfg.get("ui", {}).get(screen_signature())
        scr = QApplication.primaryScreen()
        avail = scr.availableGeometry() if scr else None
        w, h = 1280, 760
        if avail:
            w, h = min(w, avail.width()), min(h, avail.height())
        if st:
            try:
                sw, sh = int(st["w"]), int(st["h"])
                if avail and 300 <= sw <= avail.width() and 200 <= sh <= avail.height():
                    w, h = sw, sh
                self.zoom = min(3.0, max(0.5, float(st.get("zoom", 1.0))))
            except (KeyError, TypeError, ValueError):
                pass
        self.resize(w, h)
        if st and "x" in st and "y" in st:
            try:
                x, y = int(st["x"]), int(st["y"])
                if any(sc.geometry().contains(x + 50, y + 50) for sc in QApplication.screens()):
                    self.move(x, y)
            except (TypeError, ValueError):
                pass
        if st and st.get("max"):
            self.setWindowState(Qt.WindowState.WindowMaximized)

    def schedule_ui_save(self):
        if self.ui_ready:
            self.ui_timer.start(800)

    def save_ui_state(self):
        if self.isFullScreen() or self.isMinimized():
            return
        g = self.normalGeometry() if self.isMaximized() else self.geometry()
        ui = self.cfg.setdefault("ui", {})
        ui[screen_signature()] = {"w": g.width(), "h": g.height(), "x": g.x(), "y": g.y(),
                                  "max": self.isMaximized(), "zoom": self.zoom}
        while len(ui) > 6:                      # не копим подписи старых мониторов бесконечно
            ui.pop(next(iter(ui)))
        save_config(self.cfg)

    def resizeEvent(self, e):
        super().resizeEvent(e)
        self.schedule_ui_save()

    def moveEvent(self, e):
        super().moveEvent(e)
        self.schedule_ui_save()

    def closeEvent(self, e):
        self.ui_timer.stop()
        self.save_ui_state()
        super().closeEvent(e)

    def update_window_title(self):
        acct = self.current_account()
        base = self.program_title or APP_TITLE
        self.setWindowTitle(f"{base} - {acct['login']}" if acct else base)

    def on_program_title(self, title):
        self.program_title = title.strip()
        self.update_window_title()

    def on_page_command(self, cmd):
        if cmd == "fs":
            self.toggle_fullscreen()
        elif cmd == "fs-off":
            if self.isFullScreen():
                self.set_fullscreen(False)
        elif cmd == "help":
            self.show_help()
        elif cmd == "zoom+":
            self.change_zoom(0.1)
        elif cmd == "zoom-":
            self.change_zoom(-0.1)
        elif cmd == "logout":
            # пользователь вышел (после подтверждения): дать выбрать учётную запись
            QTimer.singleShot(300, self.manage_accounts)

    def show_keytest(self):
        if self.keytest is None:
            self.keytest = KeyTestDialog(self)
        self.keytest.show()
        self.keytest.raise_()
        self.keytest.activateWindow()

    def show_help(self):
        if self.help_dialog is None:
            self.help_dialog = HelpDialog(self)
        self.help_dialog.show()
        self.help_dialog.raise_()
        self.help_dialog.activateWindow()

    def keyPressEvent(self, e):
        if e.key() == Qt.Key.Key_Escape and self.isFullScreen():
            self.page.triggerAction(QWebEnginePage.WebAction.ExitFullScreen)
            self.set_fullscreen(False)
        else:
            super().keyPressEvent(e)

    # --- автологин
    def autologin_tick(self):
        acct = self.current_account()
        if self.asking or not acct or self.page is None:
            return
        if time.time() - self.last_attempt < 6:
            return
        js = JS_AUTOLOGIN % (json.dumps(acct["login"]), json.dumps(acct["password"]))
        self.page.runJavaScript(js, self.on_autologin_result)

    def clear_hint(self):
        if self.captcha_hint:
            self.captcha_hint = False
            self.statusBar().clearMessage()
            self.statusBar().hide()

    def on_autologin_result(self, res):
        if res == "no-form":
            self.attempts.clear()       # мы внутри, всё хорошо
            self.clear_hint()
            return
        if res == "need-captcha":
            if not self.captcha_hint:
                self.captcha_hint = True
                self.statusBar().show()
                self.statusBar().showMessage(
                    "Пройдите капчу (галочка «Я человек») - остальное сделаю сам")
                self.raise_()
                self.activateWindow()
                if self.args.diag:
                    diag("AUTOLOGIN waiting for captcha")
            return
        if res == "submitted":
            now = time.time()
            self.last_attempt = now
            self.attempts = [t for t in self.attempts if now - t < 90] + [now]
            self.clear_hint()
            if self.args.diag:
                diag(f"AUTOLOGIN submitted (#{len(self.attempts)})")
            if len(self.attempts) >= 4:
                self.attempts.clear()
                QMessageBox.warning(
                    self, "Вход не удался",
                    "Сайт не принял логин/пароль или форма устроена иначе.\n"
                    "Проверьте данные в окне «Учётные записи» (Ctrl+Shift+A).")
                self.manage_accounts()
        elif self.args.diag:
            diag(f"AUTOLOGIN result: {res}")

    # --- после загрузки
    def on_loaded(self, ok):
        if ok and self.isFullScreen():
            QTimer.singleShot(1500, lambda: self.set_fullscreen(True))
        if self.args.diag and not self.diag_done:
            self.diag_done = True
            u = self.page.url()
            diag(f"LOADED ok={ok} url={u.host()}{u.path()}")
            QTimer.singleShot(6000, lambda: self.page.runJavaScript(
                JS_DIAG, lambda r: diag("DIAG " + str(r))))


def main():
    ap = argparse.ArgumentParser(prog=APP_NAME)
    ap.add_argument("--diag", action="store_true",
                    help=f"писать диагностику (секреты маскируются) в {DIAG_LOG}")
    ap.add_argument("--reset-login", action="store_true",
                    help="удалить сохранённые настройки: адрес, логины и пароли")
    ap.add_argument("--reset-cookies", action="store_true",
                    help="стереть профили всех записей (cookies и кэш)")
    ap.add_argument("--version", action="version", version=f"{APP_NAME} {__version__}")
    args, qt_args = ap.parse_known_args()

    if args.reset_login and CONFIG_FILE.exists():
        CONFIG_FILE.unlink()
    if args.reset_cookies:
        shutil.rmtree(PROFILES_DIR, ignore_errors=True)

    app = QApplication([sys.argv[0]] + qt_args)
    app.setApplicationName(APP_NAME)
    app.setDesktopFileName(APP_NAME)
    app.setWindowIcon(QIcon.fromTheme(APP_NAME))
    w = Window(args)
    w.show()
    sys.exit(app.exec())


if __name__ == "__main__":
    main()

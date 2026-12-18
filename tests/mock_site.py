"""Тестовый сайт: форма входа с «капчей» (токен появляется через 7 с, как будто человек её прошёл).
Запуск: python3 tests/mock_site.py  (порт 8098)."""
import http.server, json, time
LOG=open('/tmp/webtv-mock.log','w')
def log(m): LOG.write(f"{time.time():.1f} {m}\n"); LOG.flush()
HTML="""<!doctype html><meta charset=utf-8><body>
<div id=authRegSlide>
 <input id=al name=auth_login type=text><input id=ap name=auth_password type=password>
 <div class=h-captcha id=captchadiv data-sitekey=x><textarea name=h-captcha-response style=display:none></textarea></div>
 <input id=rememberMe type=checkbox><button type=button id=authButton>Войти</button>
</div>
<div id=ok style="display:none">WORK</div>
<script>
// "человек" ставит галочку через 7 секунд
setTimeout(()=>{document.querySelector('textarea[name=h-captcha-response]').value='TOKEN123';},7000);
document.getElementById('authButton').onclick=async()=>{
  const r=await fetch('/login',{method:'POST',body:JSON.stringify({l:al.value,p:ap.value,rm:rememberMe.checked,c:document.querySelector('textarea[name=h-captcha-response]').value})});
  const j=await r.json(); if(j.ok){authRegSlide.style.display='none';ok.style.display='block';}};
fetch('/me').then(r=>r.json()).then(j=>{if(j.ok){authRegSlide.style.display='none';ok.style.display='block';}});
</script>"""
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self,*a): pass
    def _s(self,body,ct='text/html',cookie=None):
        self.send_response(200); self.send_header('Content-Type',ct)
        if cookie: self.send_header('Set-Cookie',cookie)
        self.end_headers(); self.wfile.write(body.encode())
    def do_GET(self):
        if self.path=='/me': return self._s(json.dumps({'ok':'sid=good' in (self.headers.get('Cookie') or '')}),'application/json')
        self._s(HTML)
    def do_POST(self):
        d=json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        good=d['l']=='tester' and d['p']=='s3cr"et\\x' and d['rm'] and d['c']=='TOKEN123'
        log(f"LOGIN attempt good={good} remember={d['rm']} captcha={'yes' if d['c'] else 'EMPTY'}")
        self._s(json.dumps({'ok':good}),'application/json','sid=good; Path=/; Max-Age=2592000' if good else None)
http.server.ThreadingHTTPServer(('127.0.0.1',8098),H).serve_forever()

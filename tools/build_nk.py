#!/usr/bin/env python3
"""Збирає сайт «НК ВЛНК» (GitHub Pages на акаунті vlnkogts) з коду порталу.
   python3 tools/build_nk.py <тека_виходу> <адреса_exec_Apps_Script> [google_client_id]
   Код порталу спільний; тут лише назва, кольори, іконки й адреса сервера."""
import sys, os, re, shutil, subprocess, json
src = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
out, exe = sys.argv[1], sys.argv[2]
gcid = sys.argv[3] if len(sys.argv) > 3 else ''
assert re.match(r'^https://script\.google\.com/macros/s/[\w-]+/exec$', exe), 'адреса має бути …/exec'
if os.path.isdir(out):
    for n in os.listdir(out):
        if n != '.git': (shutil.rmtree if os.path.isdir(os.path.join(out, n)) else os.remove)(os.path.join(out, n))
else: os.makedirs(out)
SKIP = {'.git', '.wrangler', 'worker', 'gas', 'gs', 'tools', 'node_modules', 'wrangler.toml', 'wrangler.jsonc', 'package.json', 'package-lock.json', '_headers', '_redirects'}
for n in os.listdir(src):
    if n in SKIP or n.startswith('.'): continue
    p = os.path.join(src, n)
    (shutil.copytree if os.path.isdir(p) else shutil.copy2)(p, os.path.join(out, n))
def edit(path, fn):
    p = os.path.join(out, path); s = open(p, encoding='utf-8').read(); t = fn(s)
    assert t != s, 'не змінено: ' + path
    open(p, 'w', encoding='utf-8').write(t)
# 1) налаштування
open(os.path.join(out, 'config.js'), 'w', encoding='utf-8').write(f"""/* НК ВЛНК — налаштування підключення (сервер Google Apps Script на vlnkogts@gmail.com) */
window.VLNK_CONFIG = {{
  backend: 'cf',            // логіка сервера ВЛНК+ (вхід Google/код на пошту, права, файли, пошта, push)
  gsApi: {json.dumps(exe)}, // вебзастосунок Apps Script (…/exec)
  appName: 'НК ВЛНК',
  googleClientId: {json.dumps(gcid)},
  m365: {{ tenant: '', clientId: '', site: '' }}
}};
""")
# 3) кольори: смарагдова тема
EMER = {'--pri: #1f4e8c; --pri-2: #2d66b3; --pri-bg: #e6eef9;': '--pri: #0f766e; --pri-2: #14958a; --pri-bg: #e2f4f1;',
        '--pri: #7fb0f0; --pri-2: #9cc2f4; --pri-bg: #1d2b40;': '--pri: #5ed3c2; --pri-2: #86e0d3; --pri-bg: #123631;',
        '.top { background: #13233a; }': '.top { background: #0d2a27; }',
        '--bg: #f4f6fa;': '--bg: #f3f7f6;',
        '.top .brand { flex: none; display: flex; align-items: center; background: #f0f2f3; border-radius: 8px; padding: 3px 6px; line-height: 0; }': '.top .brand { flex: none; display: flex; align-items: center; line-height: 0; }',
        '.top .brand img { height: 24px; width: auto; display: block; }': '.top .brand img { height: 30px; width: 30px; display: block; border-radius: 8px; box-shadow: 0 0 0 1.5px rgba(255,255,255,.55); }'}
def css(s):
    for a, b in EMER.items(): s = s.replace(a, b)
    return s
edit('app.css', css)
# 4) назва й колір у сторінці, маніфесті, сповіщеннях
def idx(s):
    s = s.replace('<title>Портал ВЛНК</title>', '<title>НК ВЛНК</title>').replace('<h1 id="title">Портал ВЛНК</h1>', '<h1 id="title">НК ВЛНК</h1>')
    s = s.replace('<img src="icons/logo.png" alt="NDT ВЛНК">', '<img src="icons/icon-192.png" alt="НК ВЛНК">')
    s = s.replace('content="#1f4e8c"', 'content="#0f766e"').replace('alt="NDT ВЛНК"', 'alt="НК ВЛНК"')
    s = s.replace('<meta name="apple-mobile-web-app-title" content="ВЛНК">', '<meta name="apple-mobile-web-app-title" content="НК ВЛНК">')
    return s
edit('index.html', idx)
m = json.load(open(os.path.join(out, 'manifest.webmanifest'), encoding='utf-8'))
m.update(name='НК ВЛНК', short_name='НК ВЛНК', theme_color='#0f766e', background_color='#f3f7f6', id='./?nk')
json.dump(m, open(os.path.join(out, 'manifest.webmanifest'), 'w', encoding='utf-8'), ensure_ascii=False, indent=2)
edit('sw.js', lambda s: s.replace("'Портал ВЛНК", "'НК ВЛНК").replace("const CACHE = 'vlnk-v", "const CACHE = 'nk-vlnk-v"))
for f in ('js/cf.js', 'js/ui.js'):
    p = os.path.join(out, f); s = open(p, encoding='utf-8').read(); open(p, 'w', encoding='utf-8').write(s.replace('alt="NDT ВЛНК"', 'alt="НК ВЛНК"'))
# 5) іконки
subprocess.check_call([sys.executable, os.path.join(src, 'tools', 'nk_icons.py'), os.path.join(out, 'icons')])
open(os.path.join(out, '.nojekyll'), 'w').close()
open(os.path.join(out, 'README.md'), 'w', encoding='utf-8').write('# НК ВЛНК\n\nПортал лабораторії неруйнівного контролю. Сторінки — GitHub Pages, сервер — Google Apps Script (vlnkogts@gmail.com), дані — Google Таблиці й Диск.\n')
print('Готово:', out)

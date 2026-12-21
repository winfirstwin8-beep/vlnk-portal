# Іконки «НК ВЛНК»: смарагдове тло, біле «НК» і підпис «ВЛНК», символ радіації (НК)
import sys
from PIL import Image, ImageDraw, ImageFont
out = sys.argv[1]
EM = (15, 118, 110); EM2 = (20, 149, 138); WHITE = (255, 255, 255); ORANGE = (234, 88, 12)
F = '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf'
def draw(size, maskable=False, radius=True):
    s = size * 4
    im = Image.new('RGBA', (s, s), (0, 0, 0, 0)); d = ImageDraw.Draw(im)
    if maskable: d.rectangle([0, 0, s, s], fill=EM)
    else: d.rounded_rectangle([0, 0, s - 1, s - 1], radius=int(s * 0.22) if radius else 0, fill=EM)
    sc = 0.78 if maskable else 1.0
    cx = s / 2
    # смуга знизу
    f1 = ImageFont.truetype(F, int(s * 0.36 * sc)); f2 = ImageFont.truetype(F, int(s * 0.15 * sc))
    t1 = 'НК'; w1 = d.textlength(t1, font=f1)
    d.text((cx - w1 / 2, s * (0.20 if not maskable else 0.26)), t1, font=f1, fill=WHITE)
    t2 = 'ВЛНК'; w2 = d.textlength(t2, font=f2)
    y2 = s * (0.64 if not maskable else 0.62)
    d.rounded_rectangle([cx - w2 / 2 - s * 0.05, y2 - s * 0.01, cx + w2 / 2 + s * 0.05, y2 + s * 0.17 * sc], radius=int(s * 0.04), fill=WHITE)
    d.text((cx - w2 / 2, y2), t2, font=f2, fill=EM)
    # помаранчева крапка-акцент
    r = s * 0.045 * sc
    d.ellipse([s * 0.80 - r, s * 0.18 - r, s * 0.80 + r, s * 0.18 + r] if not maskable else [s * 0.74 - r, s * 0.24 - r, s * 0.74 + r, s * 0.24 + r], fill=ORANGE)
    return im.resize((size, size), Image.LANCZOS)
draw(192).save(out + '/icon-192.png'); draw(512).save(out + '/icon-512.png')
draw(192, True).save(out + '/maskable-192.png'); draw(512, True).save(out + '/maskable-512.png')
draw(180, True).convert('RGB').save(out + '/apple-touch-icon.png'); draw(64).save(out + '/favicon.png')
# логотип (шапка й екран входу): смарагдова плашка «НК ВЛНК»
lg = Image.new('RGBA', (440, 160), (0, 0, 0, 0)); d = ImageDraw.Draw(lg)
d.rounded_rectangle([0, 0, 439, 159], radius=36, fill=EM)
f = ImageFont.truetype(F, 92); t = 'НК ВЛНК'; w = d.textlength(t, font=f); d.text((220 - w / 2, 26), t, font=f, fill=WHITE)
d.ellipse([400, 14, 424, 38], fill=ORANGE)
lg.save(out + '/logo.png')

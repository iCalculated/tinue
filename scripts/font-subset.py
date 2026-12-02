# The letters in the duel pictures (server/paint.js): a bold sans's outlines as JSON, for a server without fonts.
#   uv run --with fonttools python scripts/font-subset.py OpenSans-Bold.ttf > server/font/open-sans-bold.json
# Open Sans Bold 3.003 (SIL OFL 1.1, server/font/OFL.txt): the family Noto Sans, the page's font, was drawn from.
# { em, glyphs: { char: [advance, [contour, ...]] } }; a contour is [x, y, on, x, y, on, ...], y up, quadratic, font units.
import json, sys
from fontTools.ttLib import TTFont
from fontTools.pens.recordingPen import DecomposingRecordingPen
from fontTools.pens.ttGlyphPen import TTGlyphPen

CHARS = [chr(c) for c in range(32, 127)] + list('–—·…’')
font = TTFont(sys.argv[1])
glyphs, cmap = font.getGlyphSet(), font.getBestCmap()
out = {}
for ch in CHARS:
    name = cmap[ord(ch)]
    pen = TTGlyphPen(None)
    rec = DecomposingRecordingPen(glyphs)
    glyphs[name].draw(rec)
    rec.replay(pen)
    g = pen.glyph()
    contours, at = [], 0
    for end in (g.endPtsOfContours if g.numberOfContours > 0 else []):
        contours.append([int(v) for i in range(at, end + 1) for v in (*g.coordinates[i], g.flags[i] & 1)])
        at = end + 1
    out[ch] = [int(glyphs[name].width), contours]
json.dump({'em': font['head'].unitsPerEm, 'glyphs': out}, sys.stdout, ensure_ascii=False, separators=(',', ':'))
print()

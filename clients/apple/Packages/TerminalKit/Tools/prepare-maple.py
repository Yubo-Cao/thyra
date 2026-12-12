"""uv run --with fonttools python Tools/prepare-maple.py MapleMono-NF.zip

Source: https://github.com/subframe7536/maple-font/releases/tag/v7.9
Maple's braille is spaced for text, leaving a wide gutter across cell boundaries.
Replace only those outlines with a regular 2 x 4 dot grid spanning the full
advance and line height. Both SwiftTerm renderers then use the same atlas glyphs.
"""
from hashlib import sha256
from io import BytesIO
from pathlib import Path
from sys import argv
from zipfile import ZipFile

from fontTools.pens.ttGlyphPen import TTGlyphPen
from fontTools.ttLib import TTFont

DEST = Path(__file__).resolve().parents[1] / "Sources/TerminalKit/Fonts"
DIGEST = "59098b87c895d871635d37680e88000ae2b2b25b55428195b228ec589e35fb89"


def braille(font):
    cmap = font.getBestCmap()
    # Italic faces omit BRAILLE PATTERN BLANK. Match the upright faces.
    for table in font["cmap"].tables:
        if table.isUnicode():
            table.cmap.setdefault(0x2800, table.cmap[0xA0])
    advance = font["hmtx"][cmap[ord("M")]][0]
    top = font["hhea"].ascent
    height = top - font["hhea"].descent
    assert (advance, top, height) == (600, 1020, 1320)
    for bits in range(1, 256):
        pen = TTGlyphPen(None)
        # Unicode dots 1-3, 4-6, then 7 and 8 on the bottom row.
        for row, pair in enumerate(((1, 8), (2, 16), (4, 32), (64, 128))):
            for col, mask in enumerate(pair):
                if not bits & mask:
                    continue
                x = (2 * col + 1) * advance // 4
                y = top - (2 * row + 1) * height // 8
                r = 95
                pen.moveTo((x, y + r))
                pen.qCurveTo((x + r, y + r), (x + r, y))
                pen.qCurveTo((x + r, y - r), (x, y - r))
                pen.qCurveTo((x - r, y - r), (x - r, y))
                pen.qCurveTo((x - r, y + r), (x, y + r))
                pen.closePath()
        name = cmap[0x2800 + bits]
        glyph = pen.glyph()
        glyph.recalcBounds(font["glyf"])
        font["glyf"][name] = glyph
        font["hmtx"][name] = advance, glyph.xMin


archive = Path(argv[1]).read_bytes()
if sha256(archive).hexdigest() != DIGEST:
    raise ValueError("Expected MapleMono-NF.zip v7.9")
with ZipFile(BytesIO(archive)) as source:
    source.extract("LICENSE.txt", DEST)
    for style in ("Regular", "Bold", "Italic", "BoldItalic"):
        filename = f"MapleMono-NF-{style}.ttf"
        face = TTFont(BytesIO(source.read(filename)), recalcTimestamp=False)
        braille(face)
        face.save(DEST / filename)

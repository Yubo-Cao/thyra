"""Fits the CJK glyphs of the bundled terminal font to its Latin ones.

Maple Mono NF CN draws CJK about 900 units wide in a two-cell advance (1200
units), so Chinese text looks letter-spaced on the terminal grid; enlarged to
fill its cells at the same weight, it looks heavier and bigger than the Latin
text beside it. This draws every two-cell glyph of the East Asian wide blocks
(and their GSUB variants) one weight lighter than the face it is in, enlarged
by SCALE around the middle of its box, which gives both scripts about the same
ink per cell. Each changed chunk gets a new content hash, and the stylesheets
point at the new names. Outlines always come from the source fonts, so it can
run again with other values.

Usage, after scripts/build-terminal-font.ts slices the font (fontTools is a
one-off tool, not a project dependency; the source is the folder of
MapleMono-NF-CN-*.ttf that the chunks were made from):
  python3 -m venv /tmp/ft && /tmp/ft/bin/pip install fonttools brotli
  /tmp/ft/bin/python scripts/fit-terminal-font-cjk.py <source folder>
  bun scripts/build-terminal-font.ts --split
"""

import hashlib
import sys
from pathlib import Path

from fontTools.pens.recordingPen import DecomposingRecordingPen
from fontTools.pens.transformPen import TransformPen
from fontTools.pens.ttGlyphPen import TTGlyphPen
from fontTools.ttLib import TTFont

SCALE = 1.06
# The weight whose CJK glyphs each face takes.
SOURCES = {"400": "Light", "700": "SemiBold", "400-italic": "LightItalic"}
WIDE_ADVANCE = 1200
# Middle of the CJK design box (x 0..1200, ink y about -90..850).
CENTER = (600, 380)
WIDE_RANGES = [
    (0x1100, 0x115F),
    (0x2E80, 0x303E),
    (0x3041, 0x33FF),
    (0x3400, 0x4DBF),
    (0x4E00, 0x9FFF),
    (0xA000, 0xA4CF),
    (0xA960, 0xA97F),
    (0xAC00, 0xD7A3),
    (0xF900, 0xFAFF),
    (0xFE30, 0xFE4F),
    (0xFF00, 0xFF60),
    (0xFFE0, 0xFFE6),
    (0x20000, 0x3FFFD),
]

ROOT = Path(__file__).resolve().parent.parent / "web/public/assets/fonts/maple-mono-nf-cn"


def is_wide(code_point: int) -> bool:
    return any(low <= code_point <= high for low, high in WIDE_RANGES)


def variants(font: TTFont) -> dict[tuple[str, str, int], str]:
    """What single and alternate substitutions make: (feature, glyph, n) -> glyph."""
    made: dict[tuple[str, str, int], str] = {}
    if "GSUB" not in font:
        return made
    table = font["GSUB"].table
    for record in table.FeatureList.FeatureRecord:
        for index in record.Feature.LookupListIndex:
            for sub in table.LookupList.Lookup[index].SubTable:
                if sub.LookupType == 7:
                    sub = sub.ExtSubTable
                if sub.LookupType == 1:
                    for glyph, out in sub.mapping.items():
                        made.setdefault((record.FeatureTag, glyph, 0), out)
                elif sub.LookupType == 3:
                    for glyph, outs in sub.alternates.items():
                        for n, out in enumerate(outs):
                            made.setdefault((record.FeatureTag, glyph, n), out)
    return made


def fit_chunk(path: Path, source: TTFont, source_variants: dict) -> tuple[bool, int]:
    font = TTFont(path)
    if "glyf" not in font:
        return False, 0
    hmtx = font["hmtx"]
    source_map = source.getBestCmap()
    # Glyph in the chunk -> the same glyph in the source.
    same = {
        name: source_map[code_point]
        for code_point, name in font.getBestCmap().items()
        if is_wide(code_point) and code_point in source_map
    }
    made = variants(font)
    missed = set()
    grew = True
    while grew:
        grew = False
        for (tag, glyph, n), out in made.items():
            if glyph not in same or out in same:
                continue
            twin = source_variants.get((tag, same[glyph], n))
            if twin:
                same[out] = twin
                missed.discard(out)
                grew = True
            else:
                missed.add(out)
    same = {name: twin for name, twin in same.items() if hmtx[name][0] == WIDE_ADVANCE}
    if not same:
        return False, len(missed)
    glyph_set = source.getGlyphSet()
    glyf = font["glyf"]
    cx, cy = CENTER
    transform = (SCALE, 0, 0, SCALE, cx * (1 - SCALE), cy * (1 - SCALE))
    for name, twin in sorted(same.items()):
        assert source["hmtx"][twin][0] == WIDE_ADVANCE, (path, name, twin)
        recording = DecomposingRecordingPen(glyph_set)
        glyph_set[twin].draw(recording)
        pen = TTGlyphPen(None)
        recording.replay(TransformPen(pen, transform))
        glyph = pen.glyph()
        glyph.recalcBounds(glyf)
        glyf[name] = glyph
        hmtx[name] = (WIDE_ADVANCE, getattr(glyph, "xMin", 0))
    font.save(path)
    return True, len(missed)


def main() -> None:
    folder = Path(sys.argv[1])
    renames: dict[str, str] = {}
    missed = 0
    for face, weight in SOURCES.items():
        source = TTFont(folder / f"MapleMono-NF-CN-{weight}.ttf")
        source_variants = variants(source)
        for path in sorted((ROOT / face).glob("*.woff2")):
            changed, left = fit_chunk(path, source, source_variants)
            missed += left
            if not changed:
                continue
            digest = hashlib.sha256(path.read_bytes()).hexdigest()[:10]
            target = path.with_name(f"{digest}.woff2")
            path.rename(target)
            renames[f"{face}/{path.name}"] = f"{face}/{target.name}"
    for css in ROOT.glob("fonts-*.css"):
        text = css.read_text()
        for old, new in renames.items():
            text = text.replace(f"/{old}\"", f"/{new}\"")
        css.write_text(text)
    print(f"fitted {len(renames)} chunks, {missed} variants not in the source")


if __name__ == "__main__":
    main()

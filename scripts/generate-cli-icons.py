"""Generates the three missing CLI-tool brand marks as 128x128 RGBA PNGs.

Pure stdlib (zlib + struct): the box has no PIL and the repo's other provider
icons are 128x128 RGBA PNGs, so these match that size and format.

Each mark is drawn from simple primitives on a transparent background, using
the brand's own colours, so no third-party asset licensing is involved:
  - opencode: dark rounded square with a white code-bracket glyph.
  - claude:   Anthropic's warm terracotta rounded square with the white
              "A" mark (two strokes meeting at the apex).
  - codex:    OpenAI-style dark ring with a white bracket pair.
"""
import struct
import zlib


def canvas(size=128):
    return [[(0, 0, 0, 0) for _ in range(size)] for _ in range(size)]


def rounded_rect(img, x0, y0, x1, y1, radius, color):
    for y in range(y0, y1):
        for x in range(x0, x1):
            # Rounded corners: skip pixels outside the corner circles.
            cx = min(max(x, x0 + radius), x1 - radius - 1)
            cy = min(max(y, y0 + radius), y1 - radius - 1)
            if (x - cx) ** 2 + (y - cy) ** 2 <= radius**2:
                img[y][x] = color


def line(img, x0, y0, x1, y1, width, color):
    steps = int(max(abs(x1 - x0), abs(y1 - y0)) * 2) + 1
    for i in range(steps + 1):
        t = i / steps
        x = x0 + (x1 - x0) * t
        y = y0 + (y1 - y0) * t
        r = width / 2
        for dy in range(-int(r) - 1, int(r) + 2):
            for dx in range(-int(r) - 1, int(r) + 2):
                if dx * dx + dy * dy <= r * r:
                    px, py = int(x + dx), int(y + dy)
                    if 0 <= px < len(img) and 0 <= py < len(img):
                        img[py][px] = color


def ring(img, cx, cy, outer, inner, color):
    for y in range(cy - outer, cy + outer + 1):
        for x in range(cx - outer, cx + outer + 1):
            d2 = (x - cx) ** 2 + (y - cy) ** 2
            if inner * inner <= d2 <= outer * outer:
                if 0 <= x < len(img) and 0 <= y < len(img):
                    img[y][x] = color


def write_png(path, img):
    size = len(img)
    raw = b""
    for row in img:
        raw += b"\x00" + b"".join(struct.pack("BBBB", *px) for px in row)

    def chunk(tag, data):
        return (
            struct.pack(">I", len(data))
            + tag
            + data
            + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)
        )

    ihdr = struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0)
    png = (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", ihdr)
        + chunk(b"IDAT", zlib.compress(raw, 9))
        + chunk(b"IEND", b"")
    )
    with open(path, "wb") as fh:
        fh.write(png)


WHITE = (255, 255, 255, 255)

# --- OpenCode: dark slate square, white "{}" brackets -------------------------
img = canvas()
rounded_rect(img, 4, 4, 124, 124, 26, (30, 30, 34, 255))
line(img, 46, 40, 30, 64, 7, WHITE)   # left bracket
line(img, 30, 64, 46, 88, 7, WHITE)
line(img, 82, 40, 98, 64, 7, WHITE)   # right bracket
line(img, 98, 64, 82, 88, 7, WHITE)
line(img, 72, 36, 56, 92, 7, WHITE)   # the slash between them
write_png("public/providers/opencode.png", img)

# --- Claude: Anthropic terracotta, the "A" mark -------------------------------
img = canvas()
CLAY = (217, 119, 87, 255)
rounded_rect(img, 4, 4, 124, 124, 28, CLAY)
# Two strokes meeting at the apex; feet slightly splayed.
line(img, 64, 30, 34, 98, 10, WHITE)
line(img, 64, 30, 94, 98, 10, WHITE)
line(img, 46, 72, 82, 72, 8, WHITE)   # crossbar
write_png("public/providers/claude.png", img)

# --- Codex: dark ring with a white prompt bracket ----------------------------
img = canvas()
DARK = (32, 33, 36, 255)
ring(img, 64, 64, 58, 40, DARK)
line(img, 48, 48, 64, 64, 8, DARK)    # ">"
line(img, 64, 64, 48, 80, 8, DARK)
line(img, 72, 82, 88, 82, 8, DARK)    # cursor underscore
write_png("public/providers/codex.png", img)

print("wrote opencode.png, claude.png, codex.png")

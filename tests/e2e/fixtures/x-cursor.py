"""Print the pointer the X server shows now, as JSON: size, hotspot and a hash of its image.

With a path argument it also saves the image, four times larger, as a PNG
(needs Pillow). Run it against the test run's private Xvfb display only:

    DISPLAY=:90 python3 -I tests/e2e/fixtures/x-cursor.py [out.png]
"""

import hashlib
import json
import sys

from Xlib import display
from Xlib.ext import xfixes  # noqa: F401  (adds the XFixes requests to Display)

d = display.Display()
d.xfixes_query_version()
image = d.xfixes_get_cursor_image(d.screen().root)
pixels = [int(p) & 0xFFFFFFFF for p in image.cursor_image]
raw = b"".join(p.to_bytes(4, "little") for p in pixels)
print(json.dumps({
    "width": image.width,
    "height": image.height,
    "xhot": image.xhot,
    "yhot": image.yhot,
    "hash": hashlib.sha1(raw).hexdigest()[:16],
}))

if len(sys.argv) > 1:
    from PIL import Image

    rgba = bytearray()
    for p in pixels:
        a = (p >> 24) & 0xFF
        r, g, b = (p >> 16) & 0xFF, (p >> 8) & 0xFF, p & 0xFF
        if a:
            # XFixes gives premultiplied alpha.
            r, g, b = min(255, r * 255 // a), min(255, g * 255 // a), min(255, b * 255 // a)
        rgba += bytes((r, g, b, a))
    picture = Image.frombytes("RGBA", (image.width, image.height), bytes(rgba))
    picture = picture.resize((image.width * 4, image.height * 4), Image.NEAREST)
    backdrop = Image.new("RGBA", picture.size, (150, 150, 150, 255))
    backdrop.alpha_composite(picture)
    backdrop.save(sys.argv[1])

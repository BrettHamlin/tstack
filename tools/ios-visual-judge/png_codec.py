#!/usr/bin/env python3
"""Pure-Python PNG decoder/encoder for deterministic visual diffing.

Supports non-interlaced PNGs using only the Python standard library (struct + zlib):
- 1, 2, 4, 8, and 16-bit grayscale (color type 0) with optional tRNS
- 8 and 16-bit RGB (color type 2) with optional tRNS
- 1, 2, 4, and 8-bit indexed/palette (color type 3) with optional tRNS
- 8 and 16-bit grayscale+alpha (color type 4)
- 8 and 16-bit RGBA (color type 6)
"""

from __future__ import annotations

import struct
import zlib
from dataclasses import dataclass
from pathlib import Path

PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"


@dataclass(frozen=True)
class RGBAImage:
    width: int
    height: int
    pixels: bytes  # length == width * height * 4 (R, G, B, A)

    def pixel_at(self, x: int, y: int) -> tuple[int, int, int, int]:
        idx = (y * self.width + x) * 4
        return (
            self.pixels[idx],
            self.pixels[idx + 1],
            self.pixels[idx + 2],
            self.pixels[idx + 3],
        )


def _paeth_predictor(a: int, b: int, c: int) -> int:
    p = a + b - c
    pa = abs(p - a)
    pb = abs(p - b)
    pc = abs(p - c)
    if pa <= pb and pa <= pc:
        return a
    if pb <= pc:
        return b
    return c


def _unfilter_scanlines(
    raw: bytes, height: int, stride: int, filter_bpp: int
) -> bytearray:
    expected_len = (stride + 1) * height
    if len(raw) < expected_len:
        raise ValueError(
            f"Decompressed PNG data too short: got {len(raw)}, expected {expected_len}"
        )

    out = bytearray(height * stride)
    prev_row = bytearray(stride)

    pos = 0
    for y in range(height):
        filter_type = raw[pos]
        pos += 1
        row = bytearray(raw[pos : pos + stride])
        pos += stride

        if filter_type == 0:  # None
            pass
        elif filter_type == 1:  # Sub
            for i in range(filter_bpp, stride):
                row[i] = (row[i] + row[i - filter_bpp]) & 0xFF
        elif filter_type == 2:  # Up
            for i in range(stride):
                row[i] = (row[i] + prev_row[i]) & 0xFF
        elif filter_type == 3:  # Average
            for i in range(stride):
                left = row[i - filter_bpp] if i >= filter_bpp else 0
                up = prev_row[i]
                row[i] = (row[i] + ((left + up) >> 1)) & 0xFF
        elif filter_type == 4:  # Paeth
            for i in range(stride):
                left = row[i - filter_bpp] if i >= filter_bpp else 0
                up = prev_row[i]
                up_left = prev_row[i - filter_bpp] if i >= filter_bpp else 0
                row[i] = (row[i] + _paeth_predictor(left, up, up_left)) & 0xFF
        else:
            raise ValueError(f"Unsupported PNG filter type: {filter_type}")

        out[y * stride : (y + 1) * stride] = row
        prev_row = row

    return out


def _unpack_sub8_row(row: bytes, width: int, bit_depth: int) -> list[int]:
    """Unpack 1-, 2-, or 4-bit samples from a single scanline."""
    samples: list[int] = []
    mask = (1 << bit_depth) - 1
    per_byte = 8 // bit_depth
    for byte in row:
        for shift_idx in range(per_byte - 1, -1, -1):
            if len(samples) == width:
                break
            samples.append((byte >> (shift_idx * bit_depth)) & mask)
    return samples


def decode_png(data: bytes) -> RGBAImage:
    if len(data) < 8 or data[:8] != PNG_SIGNATURE:
        raise ValueError("Invalid PNG signature")

    pos = 8
    width = height = bit_depth = color_type = interlace = None
    idat_chunks: list[bytes] = []
    palette: bytes | None = None
    trns: bytes | None = None

    while pos + 8 <= len(data):
        length, chunk_type = struct.unpack(">I4s", data[pos : pos + 8])
        pos += 8
        if pos + length + 4 > len(data):
            raise ValueError("Truncated PNG chunk")
        chunk_data = data[pos : pos + length]
        pos += length + 4  # skip CRC

        if chunk_type == b"IHDR":
            if len(chunk_data) != 13:
                raise ValueError("Invalid IHDR chunk length")
            width, height, bit_depth, color_type, comp, flt, interlace = struct.unpack(
                ">IIBBBBB", chunk_data
            )
            if comp != 0 or flt != 0:
                raise ValueError("Unsupported PNG compression/filter method")
        elif chunk_type == b"PLTE":
            palette = chunk_data
        elif chunk_type == b"tRNS":
            trns = chunk_data
        elif chunk_type == b"IDAT":
            idat_chunks.append(chunk_data)
        elif chunk_type == b"IEND":
            break

    if width is None or height is None or bit_depth is None or color_type is None:
        raise ValueError("Missing IHDR chunk")
    if interlace != 0:
        raise ValueError("Interlaced PNGs are not supported")

    allowed_depths = {
        0: (1, 2, 4, 8, 16),
        2: (8, 16),
        3: (1, 2, 4, 8),
        4: (8, 16),
        6: (8, 16),
    }
    if color_type not in allowed_depths:
        raise ValueError(f"Unsupported PNG color type: {color_type}")
    if bit_depth not in allowed_depths[color_type]:
        raise ValueError(
            f"Unsupported PNG bit depth {bit_depth} for color type {color_type}"
        )

    channels_map = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}
    channels = channels_map[color_type]
    bits_per_pixel = channels * bit_depth
    stride = (width * bits_per_pixel + 7) // 8
    filter_bpp = max(1, bits_per_pixel // 8)

    try:
        raw = zlib.decompress(b"".join(idat_chunks))
    except zlib.error as exc:
        raise ValueError(f"Failed to decompress PNG IDAT: {exc}") from exc

    unfiltered = _unfilter_scanlines(raw, height, stride, filter_bpp)

    if color_type == 6 and bit_depth == 8:
        return RGBAImage(width=width, height=height, pixels=bytes(unfiltered))

    rgba = bytearray(width * height * 4)

    if color_type == 6 and bit_depth == 16:
        for i in range(width * height):
            src = i * 8
            dst = i * 4
            rgba[dst] = unfiltered[src]
            rgba[dst + 1] = unfiltered[src + 2]
            rgba[dst + 2] = unfiltered[src + 4]
            rgba[dst + 3] = unfiltered[src + 6]

    elif color_type == 2:  # RGB (8 or 16-bit)
        trns_rgb: tuple[int, int, int] | None = None
        if trns is not None and len(trns) >= 6:
            trns_rgb = struct.unpack(">HHH", trns[:6])
        if bit_depth == 8:
            for i in range(width * height):
                src = i * 3
                dst = i * 4
                r, g, b = unfiltered[src], unfiltered[src + 1], unfiltered[src + 2]
                a = 0 if (trns_rgb is not None and (r, g, b) == trns_rgb) else 255
                rgba[dst] = r
                rgba[dst + 1] = g
                rgba[dst + 2] = b
                rgba[dst + 3] = a
        else:  # 16-bit
            for i in range(width * height):
                src = i * 6
                dst = i * 4
                r16, g16, b16 = struct.unpack(">HHH", unfiltered[src : src + 6])
                a = 0 if (trns_rgb is not None and (r16, g16, b16) == trns_rgb) else 255
                rgba[dst] = r16 >> 8
                rgba[dst + 1] = g16 >> 8
                rgba[dst + 2] = b16 >> 8
                rgba[dst + 3] = a

    elif color_type == 0:  # Grayscale (1, 2, 4, 8, or 16-bit)
        trns_gray: int | None = None
        if trns is not None and len(trns) >= 2:
            trns_gray = struct.unpack(">H", trns[:2])[0]
        if bit_depth == 8:
            for i in range(width * height):
                v = unfiltered[i]
                a = 0 if (trns_gray is not None and v == trns_gray) else 255
                dst = i * 4
                rgba[dst] = v
                rgba[dst + 1] = v
                rgba[dst + 2] = v
                rgba[dst + 3] = a
        elif bit_depth == 16:
            for i in range(width * height):
                v16 = struct.unpack(">H", unfiltered[i * 2 : i * 2 + 2])[0]
                v = v16 >> 8
                a = 0 if (trns_gray is not None and v16 == trns_gray) else 255
                dst = i * 4
                rgba[dst] = v
                rgba[dst + 1] = v
                rgba[dst + 2] = v
                rgba[dst + 3] = a
        else:  # 1, 2, 4-bit
            max_val = (1 << bit_depth) - 1
            for y in range(height):
                row_bytes = bytes(unfiltered[y * stride : (y + 1) * stride])
                samples = _unpack_sub8_row(row_bytes, width, bit_depth)
                for x, s in enumerate(samples):
                    v = (s * 255) // max_val
                    a = 0 if (trns_gray is not None and s == trns_gray) else 255
                    dst = (y * width + x) * 4
                    rgba[dst] = v
                    rgba[dst + 1] = v
                    rgba[dst + 2] = v
                    rgba[dst + 3] = a

    elif color_type == 4:  # Grayscale + Alpha (8 or 16-bit)
        if bit_depth == 8:
            for i in range(width * height):
                v = unfiltered[i * 2]
                a = unfiltered[i * 2 + 1]
                dst = i * 4
                rgba[dst] = v
                rgba[dst + 1] = v
                rgba[dst + 2] = v
                rgba[dst + 3] = a
        else:  # 16-bit
            for i in range(width * height):
                src = i * 4
                v = unfiltered[src]
                a = unfiltered[src + 2]
                dst = i * 4
                rgba[dst] = v
                rgba[dst + 1] = v
                rgba[dst + 2] = v
                rgba[dst + 3] = a

    elif color_type == 3:  # Indexed (1, 2, 4, or 8-bit)
        if palette is None:
            raise ValueError("Indexed PNG missing PLTE chunk")
        palette_entries = len(palette) // 3
        for y in range(height):
            row_bytes = bytes(unfiltered[y * stride : (y + 1) * stride])
            if bit_depth == 8:
                indices = list(row_bytes[:width])
            else:
                indices = _unpack_sub8_row(row_bytes, width, bit_depth)
            for x, idx in enumerate(indices):
                if idx >= palette_entries:
                    raise ValueError(
                        f"Palette index {idx} out of bounds (palette has {palette_entries} entries)"
                    )
                dst = (y * width + x) * 4
                rgba[dst] = palette[idx * 3]
                rgba[dst + 1] = palette[idx * 3 + 1]
                rgba[dst + 2] = palette[idx * 3 + 2]
                rgba[dst + 3] = (
                    trns[idx] if (trns is not None and idx < len(trns)) else 255
                )

    return RGBAImage(width=width, height=height, pixels=bytes(rgba))


def load_png(path: str | Path) -> RGBAImage:
    return decode_png(Path(path).read_bytes())


def _png_chunk(chunk_type: bytes, data: bytes) -> bytes:
    crc = zlib.crc32(chunk_type + data) & 0xFFFFFFFF
    return struct.pack(">I4s", len(data), chunk_type) + data + struct.pack(">I", crc)


def encode_png(image: RGBAImage) -> bytes:
    ihdr = struct.pack(">IIBBBBB", image.width, image.height, 8, 6, 0, 0, 0)
    stride = image.width * 4
    raw = bytearray()
    for y in range(image.height):
        raw.append(0)  # Filter type 0 (None)
        start = y * stride
        raw.extend(image.pixels[start : start + stride])
    compressed = zlib.compress(bytes(raw), level=6)
    return (
        PNG_SIGNATURE
        + _png_chunk(b"IHDR", ihdr)
        + _png_chunk(b"IDAT", compressed)
        + _png_chunk(b"IEND", b"")
    )


def save_png(image: RGBAImage, path: str | Path) -> None:
    out_path = Path(path)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_bytes(encode_png(image))

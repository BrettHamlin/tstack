#!/usr/bin/env python3
"""Pure-Python PNG decoder/encoder for deterministic visual diffing.

Supports 8-bit grayscale (color type 0), RGB (2), indexed/palette (3),
grayscale+alpha (4), and RGBA (6) non-interlaced PNGs using only the
Python standard library (struct + zlib).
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
    raw: bytes, width: int, height: int, bytes_per_pixel: int
) -> bytearray:
    stride = width * bytes_per_pixel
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
            for i in range(bytes_per_pixel, stride):
                row[i] = (row[i] + row[i - bytes_per_pixel]) & 0xFF
        elif filter_type == 2:  # Up
            for i in range(stride):
                row[i] = (row[i] + prev_row[i]) & 0xFF
        elif filter_type == 3:  # Average
            for i in range(stride):
                left = row[i - bytes_per_pixel] if i >= bytes_per_pixel else 0
                up = prev_row[i]
                row[i] = (row[i] + ((left + up) >> 1)) & 0xFF
        elif filter_type == 4:  # Paeth
            for i in range(stride):
                left = row[i - bytes_per_pixel] if i >= bytes_per_pixel else 0
                up = prev_row[i]
                up_left = prev_row[i - bytes_per_pixel] if i >= bytes_per_pixel else 0
                row[i] = (row[i] + _paeth_predictor(left, up, up_left)) & 0xFF
        else:
            raise ValueError(f"Unsupported PNG filter type: {filter_type}")

        out[y * stride : (y + 1) * stride] = row
        prev_row = row

    return out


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
        chunk_data = data[pos : pos + length]
        pos += length + 4  # skip CRC

        if chunk_type == b"IHDR":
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
    if bit_depth != 8:
        raise ValueError(f"Unsupported PNG bit depth: {bit_depth} (only 8-bit supported)")
    if interlace != 0:
        raise ValueError("Interlaced PNGs are not supported")

    bpp_map = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}
    if color_type not in bpp_map:
        raise ValueError(f"Unsupported PNG color type: {color_type}")
    bpp = bpp_map[color_type]

    raw = zlib.decompress(b"".join(idat_chunks))
    unfiltered = _unfilter_scanlines(raw, width, height, bpp)

    if color_type == 6:
        return RGBAImage(width=width, height=height, pixels=bytes(unfiltered))

    rgba = bytearray(width * height * 4)
    if color_type == 2:  # RGB
        for i in range(width * height):
            src = i * 3
            dst = i * 4
            rgba[dst] = unfiltered[src]
            rgba[dst + 1] = unfiltered[src + 1]
            rgba[dst + 2] = unfiltered[src + 2]
            rgba[dst + 3] = 255
    elif color_type == 0:  # Grayscale
        for i in range(width * height):
            v = unfiltered[i]
            dst = i * 4
            rgba[dst] = v
            rgba[dst + 1] = v
            rgba[dst + 2] = v
            rgba[dst + 3] = 255
    elif color_type == 4:  # Grayscale + Alpha
        for i in range(width * height):
            v = unfiltered[i * 2]
            a = unfiltered[i * 2 + 1]
            dst = i * 4
            rgba[dst] = v
            rgba[dst + 1] = v
            rgba[dst + 2] = v
            rgba[dst + 3] = a
    elif color_type == 3:  # Indexed
        if palette is None:
            raise ValueError("Indexed PNG missing PLTE chunk")
        for i in range(width * height):
            idx = unfiltered[i]
            dst = i * 4
            rgba[dst] = palette[idx * 3]
            rgba[dst + 1] = palette[idx * 3 + 1]
            rgba[dst + 2] = palette[idx * 3 + 2]
            rgba[dst + 3] = trns[idx] if (trns is not None and idx < len(trns)) else 255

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

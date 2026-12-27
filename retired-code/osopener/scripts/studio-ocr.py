"""Locate visible Service Studio text without sending screenshots to an agent.

Usage: python studio-ocr.py IMAGE --query 'Manage Dependencies' [--query MODULE]
Prints one compact JSON object. A query succeeds only when it has one match.
"""

import argparse
import json
import sys
from pathlib import Path

from rapidocr_onnxruntime import RapidOCR
from PIL import Image


def normalize(value: str) -> str:
    return "".join(char.lower() for char in value if char.isalnum())


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("image", type=Path)
    parser.add_argument("--query", action="append")
    parser.add_argument("--all", action="store_true", help="Return OCR lines for local name matching")
    parser.add_argument("--pixel", nargs=2, type=int, metavar=("X", "Y"))
    parser.add_argument("--min-confidence", type=float, default=0.80)
    args = parser.parse_args()

    if not args.image.is_file():
        print(json.dumps({"ok": False, "error": "IMAGE_NOT_FOUND"}))
        return 2

    if args.pixel:
        with Image.open(args.image) as image:
            x, y = args.pixel
            if x < 0 or y < 0 or x >= image.width or y >= image.height:
                print(json.dumps({"ok": False, "error": "PIXEL_OUT_OF_BOUNDS"}))
                return 2
            print(json.dumps({"ok": True, "rgb": list(image.convert("RGB").getpixel((x, y)))}))
            return 0

    if not args.query and not args.all:
        print(json.dumps({"ok": False, "error": "QUERY_REQUIRED"}))
        return 2

    found, _ = RapidOCR()(str(args.image))
    lines = []
    for box, label, confidence in found or []:
        if confidence < args.min_confidence:
            continue
        x1 = min(point[0] for point in box)
        y1 = min(point[1] for point in box)
        x2 = max(point[0] for point in box)
        y2 = max(point[1] for point in box)
        lines.append({
            "text": label,
            "confidence": round(float(confidence), 3),
            "box": [round(x1), round(y1), round(x2), round(y2)],
            "center": [round((x1 + x2) / 2), round((y1 + y2) / 2)],
        })

    if args.all:
        print(json.dumps({"ok": True, "lines": lines}, separators=(",", ":")))
        return 0

    matches = {}
    for query in args.query:
        needle = normalize(query)
        if not needle:
            print(json.dumps({"ok": False, "error": "EMPTY_QUERY"}))
            return 2
        hits = [line for line in lines if needle in normalize(line["text"])]
        matches[query] = hits

    unique = all(len(hits) == 1 for hits in matches.values())
    print(json.dumps({"ok": unique, "matches": matches}, separators=(",", ":")))
    return 0 if unique else 1


if __name__ == "__main__":
    sys.exit(main())

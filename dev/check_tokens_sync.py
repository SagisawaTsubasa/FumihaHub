#!/usr/bin/env python3
"""tokens.css 四仓同步对拍门（SR-BLUCIAN-133 R1 [2] / WHA-BLUCIAN-134 [3]，TF2）.

在役同步面 = 四仓 tokens.css：FumihaHub（canonical 源）+ FumihaLighting +
Stockroom + WHA-State-Scanner。逐份输出字节数/行数/sha256，两两 filecmp，
任一 drift 即 exit 1。四份 kit.js（Hub/Lighting/lux/ANL 逐字同代件）只输出
哈希作观察面，不强制同代——退役 lux/ANL 停代是预期（判断书 TF2 §2 裁定）。

其余三仓与 lux/ANL kit 按 HA_ROOT（parents[2]）sibling 布局解析，非 sibling 检出对缺席仓报 [MISSING] 并 exit 1（fail-closed）；Hub 自身两条目经 SCRIPT_REPO（parents[1]）自派生，与检出名/位置无关（FXR2 TG2）。
运行时点：每次 tokens.css 编辑后 + 批次收口步。用法：python dev/check_tokens_sync.py
"""

import filecmp
import hashlib
import itertools
import sys
from pathlib import Path

HA_ROOT = Path(__file__).resolve().parents[2]
SCRIPT_REPO = Path(__file__).resolve().parents[1]  # 本脚本所在仓根，与检出名/位置无关

TOKENS_CSS = {
    "FumihaHub": SCRIPT_REPO / "custom_components/fumiha_hub/static/tokens.css",
    "FumihaLighting": HA_ROOT
    / "FumihaLighting/custom_components/fumiha_lighting/static/tokens.css",
    "Stockroom": HA_ROOT / "Stockroom/custom_components/stockroom/static/tokens.css",
    "WHA-State-Scanner": HA_ROOT
    / "WHA-State-Scanner/custom_components/sensor_switch_controller/static/tokens.css",
}

# 观察面（非门）：四份逐字同代 kit.js；退役 lux/ANL 停代是预期，不强制同代。
KIT_JS = {
    "FumihaHub": SCRIPT_REPO / "custom_components/fumiha_hub/static/kit.js",
    "FumihaLighting": HA_ROOT
    / "FumihaLighting/custom_components/fumiha_lighting/static/kit.js",
    "lux_balance": HA_ROOT / "lux_balance/custom_components/lux_balance/static/kit.js",
    "auto_night_light": HA_ROOT
    / "auto_night_light/custom_components/auto_night_light/static/kit.js",
}


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(65536), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _report(label: str, mapping: dict) -> dict:
    hashes = {}
    for name, path in mapping.items():
        if not path.is_file():
            print(f"[MISSING] {label} {name}: {path}")
            hashes[name] = None
            continue
        data = path.read_bytes()
        digest = _sha256(path)
        hashes[name] = digest
        line_count = data.count(b"\n")
        print(f"{label} {name}: bytes={len(data)} lines={line_count} sha256={digest}")
    return hashes


def main() -> int:
    print("== tokens.css live sync surface (gate) ==")
    hashes = _report("tokens", TOKENS_CSS)
    drift = []
    missing = sorted(name for name, digest in hashes.items() if digest is None)
    if missing:
        drift.append("missing copies: " + ", ".join(missing))
    present = {digest for digest in hashes.values() if digest is not None}
    if len(present) > 1:
        drift.append("sha256 mismatch across copies")
    for (name_a, path_a), (name_b, path_b) in itertools.combinations(
        TOKENS_CSS.items(), 2
    ):
        if path_a.is_file() and path_b.is_file():
            same = filecmp.cmp(path_a, path_b, shallow=False)
            verdict = "OK" if same else "DRIFT"
            print(f"filecmp {name_a} vs {name_b}: {verdict}")
            if not same:
                drift.append(f"filecmp drift: {name_a} vs {name_b}")
    print("== kit.js observation surface (no gate) ==")
    _report("kit", KIT_JS)
    if drift:
        print("DRIFT DETECTED:")
        for item in drift:
            print(f"  - {item}")
        return 1
    print("GATE GREEN: all four live tokens.css copies are byte-identical.")
    return 0


if __name__ == "__main__":
    sys.exit(main())

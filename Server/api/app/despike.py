"""Lọc gai (Hampel) cho điện áp Us trước khi tính Rs, rho, ứng suất.

Mạch gửi gói MQTT mỗi giây; lúc ESP32 phát Wi-Fi, dòng vọt làm nguồn/đất nhún và ADC ghi một vết
tụt ~0,4 mV dài 1-2 mẫu, lặp đúng nhịp 1 giây (đo trên đoạn ghi 2026-12-05). Bộ lọc trung vị trượt
5 mẫu thay các mẫu lệch xa trung vị cục bộ bằng chính trung vị đó; bước nhảy thật (đặt tải) dài hơn
2 mẫu nên được giữ nguyên.
"""
from __future__ import annotations

import numpy as np

from . import config

HALF = 2  # cửa sổ 2*HALF+1 = 5 mẫu


class Despiker:
    def __init__(self):
        self.tail: dict[int, np.ndarray] = {}   # sensor_id -> HALF mẫu cuối của gói trước

    def apply(self, sensor_id: int, x: np.ndarray) -> tuple[np.ndarray, int]:
        """Trả về (mảng đã lọc, số mẫu đã thay)."""
        if not config.DESPIKE or x.size == 0:
            return x, 0
        prev = self.tail.get(sensor_id)
        self.tail[sensor_id] = x[-HALF:].copy()
        if prev is None or not np.isfinite(prev).all():
            prev = np.full(HALF, x[0])
        ext = np.concatenate([prev, x, np.full(HALF, x[-1])])
        win = np.lib.stride_tricks.sliding_window_view(ext, 2 * HALF + 1)
        med = np.nanmedian(win, axis=1)
        # độ nhiễu của cả gói, ước lượng bền từ sai phân liên tiếp (gai chỉ chiếm vài mẫu nên không kéo lệch)
        d = np.diff(x[np.isfinite(x)])
        sigma = float(np.median(np.abs(d))) * 1.4826 / np.sqrt(2) if d.size else 0.0
        thr = max(config.DESPIKE_K * sigma, config.DESPIKE_MIN_V)
        bad = np.isfinite(x) & (np.abs(x - med) > thr)
        if not bad.any():
            return x, 0
        # thay bằng trung vị của các mẫu lành trong cửa sổ (bỏ chính các mẫu gai ra cho sát giá trị thật)
        ok = np.concatenate([np.ones(HALF, bool), ~bad, np.ones(HALF, bool)])
        okw = np.lib.stride_tricks.sliding_window_view(ok, 2 * HALF + 1)
        y = x.copy()
        for i in np.flatnonzero(bad):
            good = win[i][okw[i]]
            y[i] = float(np.nanmedian(good)) if good.size else med[i]
        return y, int(bad.sum())

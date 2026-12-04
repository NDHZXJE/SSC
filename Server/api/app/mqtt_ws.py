"""MQTT qua WebSocket trên chính domain web: wss://<domain>/mqtt.

Node ở bất kỳ mạng nào chỉ cần Internet, không phụ thuộc IP LAN của server. Cloudflare Tunnel
đã chuyển HTTPS/WebSocket của domain về cổng 8000, nên endpoint này chỉ cần nối từng khung
WebSocket nhị phân (mỗi khung là các byte MQTT) sang TCP tới Mosquitto và ngược lại.
Đăng nhập do Mosquitto kiểm tra (gói CONNECT mang tài khoản/mật khẩu), endpoint không tự xét.
"""
from __future__ import annotations

import asyncio
import logging

from fastapi import APIRouter, WebSocket, WebSocketDisconnect

from . import config

log = logging.getLogger("ssc.mqtt_ws")
router = APIRouter()
MAX_CONN = 200
_active = 0


@router.websocket("/mqtt")
async def mqtt_over_ws(ws: WebSocket):
    global _active
    sub = ws.scope.get("subprotocols") or []
    if _active >= MAX_CONN:
        await ws.close(code=1013)
        return
    # Client MQTT gửi subprotocol "mqtt" (hoặc "mqttv3.1"); phải chọn lại đúng tên đó.
    proto = next((p for p in sub if p.lower().startswith("mqtt")), None)
    await ws.accept(subprotocol=proto)
    try:
        reader, writer = await asyncio.wait_for(asyncio.open_connection(config.MQTT_HOST, config.MQTT_PORT), 5)
    except Exception as e:
        log.warning("Không nối được broker cho WebSocket: %s", e)
        await ws.close(code=1011)
        return
    _active += 1
    peer = ws.headers.get("cf-connecting-ip") or (ws.client.host if ws.client else "?")

    async def ws_to_tcp():
        while True:
            msg = await ws.receive()
            if msg["type"] == "websocket.disconnect":
                return
            data = msg.get("bytes") or (msg.get("text") or "").encode()
            if data:
                writer.write(data)
                await writer.drain()

    async def tcp_to_ws():
        while True:
            data = await reader.read(65536)
            if not data:
                return
            await ws.send_bytes(data)

    tasks = [asyncio.create_task(ws_to_tcp()), asyncio.create_task(tcp_to_ws())]
    try:
        await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
    except WebSocketDisconnect:
        pass
    finally:
        for t in tasks:
            t.cancel()
        writer.close()
        try:
            await ws.close()
        except Exception:
            pass
        _active -= 1
        log.debug("WebSocket MQTT %s đóng", peer)

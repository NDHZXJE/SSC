#!/bin/sh
# Tạo mosquitto/passwd từ MQTT_SERVER_PASS và MQTT_NODE_PASS trong .env (tự sinh nếu chưa có).
# Chạy trong thư mục Server:  sh mosquitto/make_passwd.sh   rồi  docker compose up -d mqtt api
set -e
cd "$(dirname "$0")/.."
touch .env
gen() { head -c 24 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 24; }
grep -q '^MQTT_SERVER_PASS=.' .env || echo "MQTT_SERVER_PASS=$(gen)" >> .env
grep -q '^MQTT_NODE_PASS=.' .env || echo "MQTT_NODE_PASS=$(gen)" >> .env
SP=$(grep '^MQTT_SERVER_PASS=' .env | cut -d= -f2-)
NP=$(grep '^MQTT_NODE_PASS=' .env | cut -d= -f2-)
: > mosquitto/passwd
docker run --rm -v "$PWD/mosquitto:/m" eclipse-mosquitto:2.0.20 sh -c \
  "mosquitto_passwd -b /m/passwd ssc-server '$SP' && mosquitto_passwd -b /m/passwd ssc-node '$NP' && chmod 0700 /m/passwd && chown 1883:1883 /m/passwd"
echo "Đã tạo mosquitto/passwd (ssc-server, ssc-node). Mật khẩu nằm trong .env."

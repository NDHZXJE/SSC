import os

DATABASE_URL = os.getenv("DATABASE_URL", "postgresql://ssc:ssc@localhost:5432/ssc")
MQTT_HOST = os.getenv("MQTT_HOST", "localhost")
MQTT_PORT = int(os.getenv("MQTT_PORT", "1883"))
MQTT_USER = os.getenv("MQTT_USER", "")
MQTT_PASS = os.getenv("MQTT_PASS", "")
SECRET_KEY = os.getenv("SECRET_KEY", "doi-chuoi-nay-khi-trien-khai")
ADMIN_USER = os.getenv("ADMIN_USER", "admin")
ADMIN_PASSWORD = os.getenv("ADMIN_PASSWORD", "admin123")
ONLINE_TIMEOUT_S = int(os.getenv("ONLINE_TIMEOUT_S", "10"))
LIVE_BUFFER_S = int(os.getenv("LIVE_BUFFER_S", "120"))
ENV_PERIOD_S = float(os.getenv("ENV_PERIOD_S", "60"))   # chu kỳ ghi nhiệt độ/độ ẩm vào env_samples (giây)
STATIC_DIR = os.getenv("STATIC_DIR", os.path.join(os.path.dirname(__file__), "..", "static"))

# Lọc gai Us (despike.py): thay mẫu lệch quá max(K·σ nhiễu của gói, MIN_V) so với trung vị 5 mẫu. Đặt DESPIKE=0 để tắt.
DESPIKE = os.getenv("DESPIKE", "1") not in ("0", "false", "no")
DESPIKE_K = float(os.getenv("DESPIKE_K", "4"))
DESPIKE_MIN_V = float(os.getenv("DESPIKE_MIN_V", "0.00015"))   # 150 µV

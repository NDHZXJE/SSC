-- SSC database schema. Runs at API startup; every statement is idempotent.

CREATE TABLE IF NOT EXISTS users (
    id          SERIAL PRIMARY KEY,
    username    TEXT UNIQUE NOT NULL,
    pw_hash     TEXT NOT NULL,
    role        TEXT NOT NULL CHECK (role IN ('admin', 'viewer')),
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One SSC block (cục bê tông tự cảm biến)
CREATE TABLE IF NOT EXISTS sensors (
    id                  SERIAL PRIMARY KEY,
    code                TEXT UNIQUE NOT NULL,          -- mã in QR trên cục
    name                TEXT NOT NULL DEFAULT '',
    mix                 TEXT NOT NULL DEFAULT 'F2',    -- F2 | F1P1 | khác
    electrode_area_mm2  DOUBLE PRECISION NOT NULL DEFAULT 2000,  -- A
    electrode_gap_mm    DOUBLE PRECISION NOT NULL DEFAULT 30,    -- L
    load_area_mm2       DOUBLE PRECISION NOT NULL DEFAULT 2500,  -- Ac (diện tích chịu nén)
    rho0_ref            DOUBLE PRECISION,              -- ρs0(0) tại 20 °C, W = 0 (Ω·m)
    moisture_pct        DOUBLE PRECISION NOT NULL DEFAULT 0,     -- W dùng cho bù (khi chưa có cảm biến)
    location            TEXT NOT NULL DEFAULT '',
    cast_date           DATE,
    note                TEXT NOT NULL DEFAULT '',
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One IoT node. 1 board = 1 SSC block.
CREATE TABLE IF NOT EXISTS devices (
    id          TEXT PRIMARY KEY,                       -- vd: ssc-a1b2c3 (theo MAC)
    sensor_id   INTEGER UNIQUE REFERENCES sensors(id) ON DELETE SET NULL,
    rr_ohm      DOUBLE PRECISION NOT NULL DEFAULT 820,  -- điện trở tham chiếu R1 đo thực
    fw          TEXT NOT NULL DEFAULT '',
    ip          TEXT NOT NULL DEFAULT '',
    rssi        INTEGER,
    last_seen   TIMESTAMPTZ,
    config      JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Ghép mạch bằng mã 6 số: node chưa ghép gửi "pair" trong gói status, quản trị nhập mã đó trên web.
ALTER TABLE devices ADD COLUMN IF NOT EXISTS paired BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE devices ADD COLUMN IF NOT EXISTS pair_code TEXT;
UPDATE devices SET paired = true WHERE sensor_id IS NOT NULL AND NOT paired;  -- node đã gán cục từ trước coi như đã ghép
-- OTA qua server: ota_ok = firmware trên mạch biết nhận lệnh ssc/<id>/ota; ota = lần nạp gần nhất
-- {"job","token","fw_id","version","from","state","pct","msg","at"}
ALTER TABLE devices ADD COLUMN IF NOT EXISTS ota_ok BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE devices ADD COLUMN IF NOT EXISTS ota JSONB;

-- Ảnh firmware ESP32 (.bin của idf.py build) tải lên để nạp OTA
CREATE TABLE IF NOT EXISTS firmware (
    id          SERIAL PRIMARY KEY,
    version     TEXT NOT NULL,                          -- đọc từ esp_app_desc_t trong ảnh
    project     TEXT NOT NULL DEFAULT '',
    idf_ver     TEXT NOT NULL DEFAULT '',
    built       TEXT NOT NULL DEFAULT '',               -- ngày giờ build ghi trong ảnh
    chip        TEXT NOT NULL DEFAULT '',
    size        INTEGER NOT NULL,
    sha256      TEXT NOT NULL UNIQUE,
    notes       TEXT NOT NULL DEFAULT '',
    data        BYTEA NOT NULL,
    uploaded_by TEXT,
    uploaded_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Raw samples, 100 per second per sensor: tín hiệu điện (Us là kênh chính, xem như dao động ký).
-- Cột temp/rh chỉ còn dữ liệu cũ; từ 2026-12 nhiệt độ, độ ẩm ghi riêng vào env_samples.
CREATE TABLE IF NOT EXISTS samples (
    time        TIMESTAMPTZ NOT NULL,
    sensor_id   INTEGER NOT NULL,
    us          REAL,       -- điện áp hai đầu SSC (V)
    up          REAL,       -- điện áp nguồn (V)
    rs          REAL,       -- điện trở SSC (Ω)
    rho         REAL,       -- điện trở suất (Ω·m)
    stress      REAL,       -- ứng suất ước tính (MPa), NULL nếu chưa hiệu chuẩn
    temp        REAL,       -- (cũ) °C
    rh          REAL        -- (cũ) % độ ẩm
);
CREATE INDEX IF NOT EXISTS samples_sensor_time ON samples (sensor_id, time DESC);

-- Nhiệt độ, độ ẩm của từng cục: bảng riêng, 1 dòng mỗi ENV_PERIOD_S giây (mặc định 60 s)
-- là trung bình các giá trị node gửi trong khoảng đó. Biến đổi chậm nên không cần 100 mẫu/giây.
CREATE TABLE IF NOT EXISTS env_samples (
    time        TIMESTAMPTZ NOT NULL,   -- cuối khoảng lấy trung bình
    sensor_id   INTEGER NOT NULL,
    device_id   TEXT,
    temp        REAL,       -- °C (DS18B20 trong bê tông, không có thì cảm biến không khí)
    rh          REAL,       -- % độ ẩm không khí quanh cục
    n           INTEGER     -- số gói đã lấy trung bình
);
CREATE INDEX IF NOT EXISTS env_samples_sensor_time ON env_samples (sensor_id, time DESC);

CREATE TABLE IF NOT EXISTS calib_runs (
    id          SERIAL PRIMARY KEY,
    sensor_id   INTEGER NOT NULL REFERENCES sensors(id) ON DELETE CASCADE,
    note        TEXT NOT NULL DEFAULT '',
    created_by  TEXT NOT NULL DEFAULT '',
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    status      TEXT NOT NULL DEFAULT 'open'   -- open | fitted
);

CREATE TABLE IF NOT EXISTS calib_steps (
    id          SERIAL PRIMARY KEY,
    run_id      INTEGER NOT NULL REFERENCES calib_runs(id) ON DELETE CASCADE,
    load_kn     DOUBLE PRECISION NOT NULL,
    stress_mpa  DOUBLE PRECISION NOT NULL,
    rho         DOUBLE PRECISION NOT NULL,
    rho_std     DOUBLE PRECISION,
    rs          DOUBLE PRECISION,
    temp        DOUBLE PRECISION,
    rh          DOUBLE PRECISION,
    n_samples   INTEGER NOT NULL,
    t_from      TIMESTAMPTZ NOT NULL,
    t_to        TIMESTAMPTZ NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Versioned per-sensor calibration models
CREATE TABLE IF NOT EXISTS calib_models (
    id          SERIAL PRIMARY KEY,
    sensor_id   INTEGER NOT NULL REFERENCES sensors(id) ON DELETE CASCADE,
    run_id      INTEGER REFERENCES calib_runs(id) ON DELETE SET NULL,
    kind        TEXT NOT NULL DEFAULT 'linear',  -- linear | eq14 | ml
    k           DOUBLE PRECISION,       -- Ω·m / MPa
    rho0        DOUBLE PRECISION,       -- ρs(0) lúc hiệu chuẩn
    rho0_ref    DOUBLE PRECISION,       -- quy về 20 °C, W = 0
    temp        DOUBLE PRECISION,
    moisture    DOUBLE PRECISION,
    r2          DOUBLE PRECISION,
    rmse_mpa    DOUBLE PRECISION,
    params      JSONB NOT NULL DEFAULT '{}'::jsonb,
    active      BOOLEAN NOT NULL DEFAULT false,
    approved_by TEXT,
    approved_at TIMESTAMPTZ,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS calib_one_active ON calib_models (sensor_id) WHERE active;

-- ---------------------------------------------------------------- mô hình AI lai (hybrid.py)
ALTER TABLE sensors ADD COLUMN IF NOT EXISTS batch TEXT NOT NULL DEFAULT '';           -- mẻ đúc
ALTER TABLE sensors ADD COLUMN IF NOT EXISTS fc_mpa DOUBLE PRECISION;                  -- cường độ nén
ALTER TABLE sensors ADD COLUMN IF NOT EXISTS is_reference BOOLEAN NOT NULL DEFAULT false;  -- cục đối chứng không tải
ALTER TABLE sensors ADD COLUMN IF NOT EXISTS reference_sensor_id INTEGER REFERENCES sensors(id) ON DELETE SET NULL;
ALTER TABLE samples ADD COLUMN IF NOT EXISTS stress_lo REAL;   -- cận dưới 95% (MPa)
ALTER TABLE samples ADD COLUMN IF NOT EXISTS stress_hi REAL;   -- cận trên 95% (MPa)

-- Quét nhiệt không tải (tủ nhiệt)
CREATE TABLE IF NOT EXISTS calib_temp_steps (
    id          SERIAL PRIMARY KEY,
    sensor_id   INTEGER NOT NULL REFERENCES sensors(id) ON DELETE CASCADE,
    temp        DOUBLE PRECISION NOT NULL,
    moisture    DOUBLE PRECISION,
    rho         DOUBLE PRECISION NOT NULL,
    rho_std     DOUBLE PRECISION,
    n_samples   INTEGER NOT NULL DEFAULT 0,
    t_from      TIMESTAMPTZ,
    t_to        TIMESTAMPTZ,
    source      TEXT NOT NULL DEFAULT 'live',   -- live | import
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Mốc lắp đặt: rho lúc chưa tải tại công trình
CREATE TABLE IF NOT EXISTS install_readings (
    id          SERIAL PRIMARY KEY,
    sensor_id   INTEGER NOT NULL REFERENCES sensors(id) ON DELETE CASCADE,
    time        TIMESTAMPTZ NOT NULL DEFAULT now(),
    rho0        DOUBLE PRECISION NOT NULL,
    temp        DOUBLE PRECISION,
    moisture    DOUBLE PRECISION,
    rho_ref     DOUBLE PRECISION,       -- rho cục đối chứng cùng lúc
    source      TEXT NOT NULL DEFAULT 'live',
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Kiểm chứng ngoài hiện trường: lúc biết chắc tải
CREATE TABLE IF NOT EXISTS field_checks (
    id          SERIAL PRIMARY KEY,
    sensor_id   INTEGER NOT NULL REFERENCES sensors(id) ON DELETE CASCADE,
    time        TIMESTAMPTZ NOT NULL,
    stress_true DOUBLE PRECISION NOT NULL,
    rho         DOUBLE PRECISION NOT NULL,
    temp        DOUBLE PRECISION,
    moisture    DOUBLE PRECISION,
    rho_ref     DOUBLE PRECISION,
    stress_pred DOUBLE PRECISION,
    source      TEXT NOT NULL DEFAULT 'live',
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Prior theo cấp phối, tính lại từ các cục đã hiệu chuẩn
CREATE TABLE IF NOT EXISTS ai_priors (
    mix         TEXT PRIMARY KEY,
    stats       JSONB NOT NULL,
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Kết quả kiểm tra trôi
CREATE TABLE IF NOT EXISTS drift_events (
    id          SERIAL PRIMARY KEY,
    sensor_id   INTEGER NOT NULL REFERENCES sensors(id) ON DELETE CASCADE,
    time        TIMESTAMPTZ NOT NULL DEFAULT now(),
    status      TEXT NOT NULL,          -- ok | check
    flags       JSONB NOT NULL DEFAULT '[]'::jsonb
);
CREATE INDEX IF NOT EXISTS drift_events_sensor ON drift_events (sensor_id, time DESC);

-- Bối cảnh thí nghiệm + hội thoại với trợ lý AI, lưu kèm mỗi lần lưu ở trang Nhập dữ liệu
CREATE TABLE IF NOT EXISTS experiment_notes (
    id          BIGSERIAL PRIMARY KEY,
    sheet       TEXT NOT NULL,
    sensor_id   INT REFERENCES sensors(id) ON DELETE SET NULL,
    context     TEXT,
    chat        JSONB,
    n_rows      INT,
    created_by  TEXT,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Thí nghiệm: một khoảng thời gian có tên trên một cục, để xem lại Us/nhiệt độ của đúng lần đo đó.
-- Xóa thí nghiệm chỉ xóa nhãn, không đụng tới dữ liệu trong samples.
CREATE TABLE IF NOT EXISTS experiments (
    id          SERIAL PRIMARY KEY,
    sensor_id   INTEGER NOT NULL REFERENCES sensors(id) ON DELETE CASCADE,
    name        TEXT NOT NULL,
    kind        TEXT NOT NULL DEFAULT 'khac',   -- nen | nhiet | theo-doi | lap-dat | khac
    t_from      TIMESTAMPTZ NOT NULL,
    t_to        TIMESTAMPTZ NOT NULL,
    note        TEXT NOT NULL DEFAULT '',
    created_by  TEXT,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at  TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS experiments_sensor_time ON experiments (sensor_id, t_from DESC);

-- Đoạn ghi bấm trên dao động ký: chỉ những khoảng này hiện ở chế độ Xem lại. Khi bắt đầu ghi, server
-- đặt tốc độ lấy mẫu của mạch (rate_sps) và trả lại tốc độ cũ (prev_rate) khi dừng. t_to NULL = đang ghi.
CREATE TABLE IF NOT EXISTS recordings (
    id          SERIAL PRIMARY KEY,
    sensor_id   INTEGER NOT NULL REFERENCES sensors(id) ON DELETE CASCADE,
    device_id   TEXT,
    name        TEXT NOT NULL DEFAULT '',
    rate_sps    INTEGER NOT NULL,
    prev_rate   INTEGER,
    t_from      TIMESTAMPTZ NOT NULL DEFAULT now(),
    t_to        TIMESTAMPTZ,
    note        TEXT NOT NULL DEFAULT '',
    created_by  TEXT,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS recordings_sensor_time ON recordings (sensor_id, t_from DESC);

-- ---------------------------------------------------------------- hiệu chuẩn theo kiểu thí nghiệm (calib_tests.py)
ALTER TABLE calib_runs ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'manual';   -- manual | static | impact
ALTER TABLE calib_runs ADD COLUMN IF NOT EXISTS params JSONB NOT NULL DEFAULT '{}'::jsonb;  -- máy nén, load cell, khối lượng quả nặng...
ALTER TABLE calib_runs ADD COLUMN IF NOT EXISTS recording_id INTEGER REFERENCES recordings(id) ON DELETE SET NULL;
ALTER TABLE calib_runs ADD COLUMN IF NOT EXISTS t_from TIMESTAMPTZ;   -- đầu đoạn tín hiệu của lần thí nghiệm
ALTER TABLE calib_runs ADD COLUMN IF NOT EXISTS t_to TIMESTAMPTZ;

-- Chuỗi lực nhập từ file: máy nén (press) hoặc load cell đối chiếu (loadcell). Thời điểm thật = t + offset_s.
CREATE TABLE IF NOT EXISTS calib_series (
    id          SERIAL PRIMARY KEY,
    run_id      INTEGER NOT NULL REFERENCES calib_runs(id) ON DELETE CASCADE,
    source      TEXT NOT NULL,                  -- press | loadcell
    filename    TEXT NOT NULL DEFAULT '',
    unit        TEXT NOT NULL DEFAULT 'kn',
    scale       DOUBLE PRECISION NOT NULL DEFAULT 1,
    absolute    BOOLEAN NOT NULL DEFAULT false, -- file có giờ thật (t là giây epoch)
    t           DOUBLE PRECISION[] NOT NULL,    -- giây (epoch hoặc tính từ đầu file)
    force_kn    DOUBLE PRECISION[] NOT NULL,
    offset_s    DOUBLE PRECISION,               -- NULL = chưa căn
    align       TEXT NOT NULL DEFAULT 'none',   -- none | absolute | auto | manual
    corr        DOUBLE PRECISION,               -- hệ số tương quan khi căn tự động
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (run_id, source)
);

-- Mỗi lần thả quả nặng (thí nghiệm va đập)
CREATE TABLE IF NOT EXISTS calib_drops (
    id          SERIAL PRIMARY KEY,
    run_id      INTEGER NOT NULL REFERENCES calib_runs(id) ON DELETE CASCADE,
    mass_kg     DOUBLE PRECISION NOT NULL,
    height_m    DOUBLE PRECISION NOT NULL,
    t_mark      TIMESTAMPTZ NOT NULL,           -- lúc bấm "Thả"
    note        TEXT NOT NULL DEFAULT '',
    metrics     JSONB,                          -- đỉnh Δρ, độ lệch còn lại, hồi phục... (tính khi đủ dữ liệu)
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS calib_drops_run ON calib_drops (run_id, t_mark);

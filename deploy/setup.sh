#!/usr/bin/env bash
# Chạy TRÊN VM (Debian 12) bằng root, từ thư mục project đã giải nén:
#   sudo DOMAIN=34-1-2-3.sslip.io PACKAGE_NAME=com.your.app PUBSUB_SA_EMAIL=... bash deploy/setup.sh
set -euo pipefail
: "${DOMAIN:?cần DOMAIN, ví dụ 34-1-2-3.sslip.io}"
: "${PACKAGE_NAME:?cần PACKAGE_NAME}"
LIFETIME_PRODUCTS="${LIFETIME_PRODUCTS:-}"
PUBSUB_SA_EMAIL="${PUBSUB_SA_EMAIL:-}"
APP=/opt/billing
export DEBIAN_FRONTEND=noninteractive

# 1) swap 1 GB (e2-micro chỉ có 1 GB RAM, đủ để npm ci không bị OOM)
if ! swapon --show | grep -q /swapfile; then
  fallocate -l 1G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
  grep -q /swapfile /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

# 2) gói cần thiết: Node 22, Caddy (HTTPS tự động), sqlite3 (backup)
apt-get update -y
apt-get install -y curl gpg ca-certificates sqlite3 debian-keyring debian-archive-keyring apt-transport-https
if ! command -v node >/dev/null || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 20 ]; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
fi
if ! command -v caddy >/dev/null; then
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
  apt-get update -y && apt-get install -y caddy
fi

# 3) app
id billing >/dev/null 2>&1 || useradd --system --home "$APP" --shell /usr/sbin/nologin billing
mkdir -p "$APP/data"
cp -r package.json package-lock.json src "$APP/"
( cd "$APP" && npm ci --omit=dev --no-audit --no-fund )
if [ ! -f "$APP/service-account.json" ]; then
  echo "!! Chưa có $APP/service-account.json — chép file key vào rồi: systemctl restart billing"
fi
chown -R billing:billing "$APP"
chmod 600 "$APP/service-account.json" 2>/dev/null || true

# 4) biến môi trường (giữ TOKEN_KEY cũ nếu đã có, đổi key = đăng xuất mọi thiết bị)
ENVF=/etc/billing.env
TOKEN_KEY="$(grep -s '^TOKEN_KEY=' $ENVF | cut -d= -f2- || true)"
[ -n "$TOKEN_KEY" ] || TOKEN_KEY="$(openssl rand -base64 32)"
cat > $ENVF <<EOF
PORT=3000
DB_PATH=$APP/data/billing.db
TOKEN_KEY=$TOKEN_KEY
PACKAGE_NAME=$PACKAGE_NAME
LIFETIME_PRODUCTS=$LIFETIME_PRODUCTS
GOOGLE_APPLICATION_CREDENTIALS=$APP/service-account.json
PUBSUB_AUDIENCE=https://$DOMAIN/v1/google/rtdn
PUBSUB_SA_EMAIL=$PUBSUB_SA_EMAIL
EOF
chmod 600 $ENVF

# 5) systemd
cat > /etc/systemd/system/billing.service <<EOF
[Unit]
Description=Play Billing API
After=network-online.target
Wants=network-online.target

[Service]
User=billing
WorkingDirectory=$APP
EnvironmentFile=$ENVF
ExecStart=/usr/bin/node --max-old-space-size=192 src/server.js
Restart=always
RestartSec=3
MemoryMax=420M
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
ReadWritePaths=$APP/data

[Install]
WantedBy=multi-user.target
EOF

# 6) Caddy: HTTPS + reverse proxy
cat > /etc/caddy/Caddyfile <<EOF
$DOMAIN {
	encode gzip
	reverse_proxy 127.0.0.1:3000
}
EOF

# 7) backup SQLite mỗi ngày 03:00, giữ 7 bản
mkdir -p /var/backups/billing && chown billing:billing /var/backups/billing
cat > /etc/cron.d/billing-backup <<EOF
0 3 * * * billing sqlite3 $APP/data/billing.db ".backup /var/backups/billing/billing-\$(date +\%u).db"
EOF

systemctl daemon-reload
systemctl enable --now billing
systemctl restart billing caddy
sleep 2
curl -fsS "http://127.0.0.1:3000/healthz" && echo " <- app OK"
echo "Kiểm tra HTTPS: curl https://$DOMAIN/healthz   (lần đầu Caddy cần ~10-30 giây để lấy chứng chỉ)"

#!/usr/bin/env bash
# Development/test MySQL inside WSL (Ubuntu). Run as root inside the distro; tools/dev-db/setup.mjs
# does that for you from Windows. Safe to run again: it (re)creates the test user with a new
# password and writes the password and MySQL's CA certificate to the folder given as $1.
#
# The instance is for development and tests only: it listens on 127.0.0.1:3307, and the test
# user may only touch databases named nexticket_test_*.
set -euo pipefail
OUT="${1:?usage: setup-wsl-mysql.sh <output folder>}"
mkdir -p "$OUT"

if ! command -v mysqld >/dev/null; then
  echo "Installing MySQL server (first time only)..."
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq
  apt-get install -y -qq mysql-server >/dev/null
fi

cat > /etc/mysql/mysql.conf.d/zz-nexticket-test.cnf <<'CNF'
[mysqld]
# NexTicket development/test instance: loopback only, non-default port, UTC.
bind-address = 127.0.0.1
port = 3307
mysqlx = OFF
default-time-zone = '+00:00'
character-set-server = utf8mb4
collation-server = utf8mb4_0900_ai_ci
CNF

service mysql restart >/dev/null 2>&1 || service mysql start >/dev/null
for i in $(seq 1 30); do mysqladmin --protocol=socket -uroot ping >/dev/null 2>&1 && break; sleep 1; done

PW=$(head -c 32 /dev/urandom | base64 | tr -d '/+=' | head -c 28)
mysql --protocol=socket -uroot <<SQL
CREATE USER IF NOT EXISTS 'nexticket_test'@'localhost' IDENTIFIED BY '${PW}';
CREATE USER IF NOT EXISTS 'nexticket_test'@'127.0.0.1' IDENTIFIED BY '${PW}';
ALTER USER 'nexticket_test'@'localhost' IDENTIFIED BY '${PW}';
ALTER USER 'nexticket_test'@'127.0.0.1' IDENTIFIED BY '${PW}';
GRANT ALL PRIVILEGES ON \`nexticket\\_test\\_%\`.* TO 'nexticket_test'@'localhost';
GRANT ALL PRIVILEGES ON \`nexticket\\_test\\_%\`.* TO 'nexticket_test'@'127.0.0.1';
FLUSH PRIVILEGES;
SQL

umask 077
printf '%s' "$PW" > "$OUT/test-db-password"
cp /var/lib/mysql/ca.pem "$OUT/mysql-ca.pem"
chmod 0644 "$OUT/mysql-ca.pem"
mysql --protocol=socket -uroot -N -e "SELECT CONCAT('MySQL ', VERSION(), ' on ', @@bind_address, ':', @@port, ', time zone ', @@global.time_zone)"
echo "setup ok"

#!/bin/bash
set -euo pipefail
umask 077
exec 9>/run/restaurant-revenue-backup.lock
flock -n 9 || exit 0
install -d -m 700 /srv/restaurant-revenue-backups
stamp=$(date -u +%Y%m%dT%H%M%SZ)
target="/srv/restaurant-revenue-backups/restaurant-revenue-$stamp.tar.age"
tar -czf - -C / opt/restaurant-revenue-bot etc/restaurant-revenue-bot.env \
  etc/systemd/system/restaurant-revenue-bot.service \
  etc/systemd/system/restaurant-revenue-bot.service.d \
  etc/systemd/system/restaurant-revenue-refresh.service \
  etc/systemd/system/restaurant-revenue-refresh.timer \
  | age -R /etc/avans-recovery-backup.pub -o "$target.partial"
mv "$target.partial" "$target"
sha256sum "$target"
/usr/local/sbin/restaurant-revenue-upload-s3 "$target"

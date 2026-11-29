#!/bin/sh
# Alertmanager cannot read environment variables in its config, so the webhook URL goes through a file.
set -eu
if [ -n "${ALERT_WEBHOOK_URL:-}" ]; then
  umask 077
  printf '%s' "$ALERT_WEBHOOK_URL" > /alertmanager/.discord_webhook_url
  config=/etc/alertmanager/alertmanager.discord.yml
else
  echo "ALERT_WEBHOOK_URL is empty: alerts are shown in the UI only, nothing is sent" >&2
  config=/etc/alertmanager/alertmanager.silent.yml
fi
exec /bin/alertmanager --config.file="$config" --storage.path=/alertmanager

#!/bin/sh
# The services require `Authorization: Bearer $METRICS_TOKEN` on /metrics when it is set and ignore the header when it
# is not, so the token file always exists.
set -eu
umask 077
printf '%s' "${METRICS_TOKEN:-none}" > /prometheus/.metrics_token
exec /bin/prometheus --config.file=/etc/prometheus/prometheus.yml --storage.tsdb.path=/prometheus --storage.tsdb.retention.time=15d

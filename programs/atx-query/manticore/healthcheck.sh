#!/usr/bin/env bash
# Exercise the SQL HTTP path without curl, Python, tables or optional Buddy features.
set -euo pipefail
exec 3<>/dev/tcp/127.0.0.1/9308
query='SHOW TABLES'
printf 'POST /sql?mode=raw HTTP/1.1\r\nHost: localhost\r\nContent-Type: text/plain\r\nContent-Length: %s\r\nConnection: close\r\n\r\n%s' "${#query}" "$query" >&3
IFS= read -r status <&3
[[ "$status" == 'HTTP/1.1 200 '* ]]
response=$(while IFS= read -r line || [[ -n "$line" ]]; do printf '%s\n' "$line"; done <&3)
[[ "$response" == *'"error":""'* ]]

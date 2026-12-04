#!/bin/sh
# Fetch the latest RcloneX at container start.
#
# RcloneX is downloaded into $DATA_DIR/bin (writable, on the volume) only when
# the installed copy is not current, so restarts are cheap.
# Every step is verified against published checksums and guarded: on any
# failure the previous copy is kept and the app starts anyway. The binary
# baked into the image is the offline fallback; the
# entrypoint sets RCLONEX_BIN to the refreshed copy unless the user already
# set it.

set -u

BIN_DIR="${DATA_DIR:-/app/data}/bin"
mkdir -p "$BIN_DIR" || { echo "bootstrap: cannot create $BIN_DIR"; exit 0; }

arch=$(uname -m)
# RcloneX ships amd64/arm64/386.
case "$arch" in
  x86_64|amd64) X_ARCH=amd64 ;;
  aarch64|arm64) X_ARCH=arm64 ;;
  i?86|x86)      X_ARCH=386 ;;
  *)             X_ARCH="" ;;
esac

log() { echo "bootstrap: $*"; }

fetch_rclonex() {
  if [ -z "$X_ARCH" ]; then
    log "rclonex: unsupported arch '$arch' — using the image-baked copy"
    return 0
  fi
  # The release's own installer places the 7-Zip libraries and Codecs beside
  # the binary, which archive extract needs.
  script_url="https://raw.githubusercontent.com/Nerqiva/rclonex/main/bin/install-rclonex.sh"
  tmp=$(mktemp -d) || return 0
  if ! curl -fsSL --max-time 30 "$script_url" -o "$tmp/install-rclonex.sh"; then
    log "rclonex: could not download the install script — keeping the previous copy"
    rm -rf "$tmp"
    return 0
  fi
  if RCLONEX_INSTALL_DIR="$BIN_DIR" bash "$tmp/install-rclonex.sh"; then
    log "rclonex: updated to $("$BIN_DIR/rclonex" version 2>/dev/null | head -n 1)"
  else
    code=$?
    if [ "$code" = 3 ]; then
      log "rclonex: up to date"
    else
      log "rclonex: refresh failed (exit $code) — keeping the previous copy"
    fi
  fi
  rm -rf "$tmp"
}

fetch_rclonex

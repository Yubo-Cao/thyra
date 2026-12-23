#!/bin/bash
# Send dist/Thyra-testflight.ipa to App Store Connect (on kitm). Apple mails the result after processing.
# Needs the App Store Connect API key described in ota-build.sh. --validate only checks the archive.
set -euo pipefail
cd "$(dirname "$0")/.."
source "$HOME/.config/thyra-signing.env"
ACTION=--upload-app
[[ "${1:-}" == --validate ]] && ACTION=--validate-app
xcrun altool "$ACTION" -f dist/Thyra-testflight.ipa -t ios \
  --apiKey "$THYRA_ASC_KEY_ID" --apiIssuer "$THYRA_ASC_ISSUER_ID"

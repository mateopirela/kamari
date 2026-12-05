#!/bin/zsh
# Stores the secrets the production environment needs. Run it with no
# arguments from the project folder and paste each value when asked.
# Nothing you paste is shown or logged. Press Enter on an empty line to skip one.
set -e
cd "$(dirname "$0")/.."

ask() { # ask NAME "what to paste" [scope]
  local value
  read -rs "value?$2 (Enter to skip): "
  echo
  value="${value//[[:space:]]/}"
  if [ -z "$value" ]; then
    echo "  skipped $1"
    return
  fi
  if [ -n "$3" ]; then
    printf %s "$value" | aws amplifygen3 var set "$1" --secret --scope "$3" --env production --app kamari
  else
    printf %s "$value" | aws amplifygen3 var set "$1" --secret --env production --app kamari
  fi
}

ask SMTP_USERNAME "Gmail address that sends sign-in emails" BACKEND
ask SMTP_PASSWORD "Gmail app password for that address" BACKEND
ask ELEVENLABS_API_KEY "ElevenLabs API key"
ask PERCIA_API_KEY "Percia API key"
echo "Done. Secrets take effect on the next production deploy."

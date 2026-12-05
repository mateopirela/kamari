#!/bin/zsh
# Stores the ElevenLabs API key for local development (.env.local) and for the
# preview site (an Amplify secret). Run it with no arguments, from the project
# folder, and paste the key when asked. The key is never shown or logged.
set -e
cd "$(dirname "$0")/.."
name=ELEVENLABS_API_KEY

read -rs "value?Paste your ElevenLabs API key and press Enter (nothing will show as you paste): "
echo
value="${value//[[:space:]]/}"
if [ -z "$value" ]; then
  echo "Nothing was pasted, so nothing changed."
  exit 1
fi

# Local: replace any earlier line for this key.
touch .env.local
grep -v "^$name=" .env.local > .env.local.tmp || true
printf '%s=%s\n' "$name" "$value" >> .env.local.tmp
mv .env.local.tmp .env.local
echo "Saved for local development."

# Preview site.
printf %s "$value" | aws amplifygen3 var set "$name" --secret --env preview --app kamari

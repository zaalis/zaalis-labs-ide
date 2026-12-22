#!/bin/bash
# Zaalis on the Mac. Copied by src/mac-build/ssh.js, run as
#   /bin/bash agent-<hash>.sh <verb> <arguments, three octal digits a byte>
# Written for the bash 3.2 of macOS: no associative array, no mapfile.
# Everything lives under ~/ZaalisBuilds:
#   <project>/                 the sources and the caches of the build
#   .zaalis/<project>/         what Zaalis knows about it (list of files sent)
#   .zaalis/<project>/runs/<id>/  one build: command, log, result, files
set -u
unset LC_ALL; LANG=en_US.UTF-8; export LANG
umask 077
case "$0" in /*) SELF="$0" ;; *) SELF="$PWD/$0" ;; esac
BASE="$HOME/ZaalisBuilds"
META="$BASE/.zaalis"

# A login shell may print a greeting: the PC ignores what precedes this line.
[ "${1:-}" = supervise ] || printf 'ZAALIS-BEGIN\n'

fail() { printf 'ZAALIS-ERROR %s %s\n' "$1" "${2:-}" >&2; exit 3; }
decode() { [ "$1" = - ] && return; printf "$(printf '%s' "$1" | sed 's/.../\\&/g')"; }
case "$*" in *[!A-Za-z0-9\ -]*) fail bad_argument ;; esac

VERB="${1:-}"; [ $# -gt 0 ] && shift
A1="$(decode "${1:--}")"; A2="$(decode "${2:--}")"; A3="$(decode "${3:--}")"; A4="$(decode "${4:--}")"

# An SSH session does not read the profile of the user: look for the tools
# where Homebrew (Apple Silicon, then Intel), rustup and the usual Node
# managers put them. Under Rosetta uname answers x86_64 on Apple Silicon.
silicon() { [ "$(sysctl -n hw.optional.arm64 2>/dev/null)" = 1 ]; }
add_path() { if [ -d "$1" ]; then case ":$PATH:" in *":$1:"*) ;; *) PATH="$1:$PATH" ;; esac; fi; }
tools_path() {
  local dir
  PATH="${PATH:-/usr/bin:/bin}"
  for dir in /sbin /usr/sbin /bin /usr/bin; do add_path "$dir"; done
  for dir in "$HOME"/development/flutter/bin "$HOME"/flutter/bin "$HOME"/fvm/default/bin "$HOME"/.pub-cache/bin "$HOME"/.local/bin \
    "$HOME"/.bun/bin "$HOME"/Library/pnpm "$HOME"/.gem/bin; do add_path "$dir"; done
  for dir in "$HOME"/.nvm/versions/node/*/bin "$HOME"/.local/share/fnm/node-versions/*/installation/bin \
    "$HOME/Library/Application Support/fnm/node-versions"/*/installation/bin "$HOME"/.asdf/shims "$HOME"/.local/share/mise/shims "$HOME"/.volta/bin; do add_path "$dir"; done
  if silicon; then
    add_path /usr/local/sbin; add_path /usr/local/bin; add_path /opt/homebrew/sbin; add_path /opt/homebrew/bin
  else
    add_path /opt/homebrew/bin; add_path /usr/local/sbin; add_path /usr/local/bin
  fi
  add_path "$HOME/.rbenv/shims"; add_path "$HOME/.cargo/bin"
  export PATH
}
has() { command -v "$1" >/dev/null 2>&1; }
say() { printf '%s=%s\n' "$1" "$(printf '%s' "$2" | tr '\n\r' '  ')"; }

project() {
  case "$1" in ''|.*|-*|*/*|*[!A-Za-z0-9._-]*) fail bad_argument project ;; esac
  P="$BASE/$1"; M="$META/$1"
}
run_dir() {
  case "$1" in ''|-*|*[!A-Za-z0-9-]*) fail bad_argument run ;; esac
  R="$M/runs/$1"
}
sum() { if has shasum; then shasum -a 256; else sha256sum; fi 2>/dev/null; }
born() { ps -o lstart= -p "$1" 2>/dev/null | tr -s ' ' '_'; }
alive() { [ -n "${1:-}" ] && kill -0 "$1" 2>/dev/null && [ "$(born "$1")" = "${2:-}" ]; }

# A process, everything it started, and the process groups they lead.
family() {
  ps -axo pid=,ppid=,pgid= | awk -v root="$1" -v self="$$" '
    { pid[NR]=$1; parent[$1]=$2; group[$1]=$3 }
    END {
      member[root]=1; grew=1
      while (grew) { grew=0
        for (i=1;i<=NR;i++) { p=pid[i]; if (!(p in member) && ((parent[p] in member) || group[p]==root)) { member[p]=1; grew=1 } } }
      for (p in member) if (p != self && p+0 > 1) { print p; if (group[p]==p) print "-" p }
    }'
}
end_family() {
  local list left i p state
  list="$(family "$1")"
  [ -n "$list" ] || return 0
  for i in $list; do kill -TERM -- "$i" 2>/dev/null; done
  for i in 1 2 3 4 5 6 7 8 9 10 11 12; do
    left=''
    for p in $list; do
      # No `case` inside $( ): the bash of macOS cannot read it.
      [ "${p#-}" = "$p" ] || continue
      kill -0 "$p" 2>/dev/null || continue
      state="$(ps -o stat= -p "$p" 2>/dev/null)"
      [ -n "$state" ] && [ "${state#Z}" = "$state" ] && left=1
    done
    [ -z "$left" ] && return 0
    sleep 0.25
  done
  for i in $list $(family "$1"); do kill -KILL -- "$i" 2>/dev/null; done
}

busy() { # prints "<project> <run>" while a build is alive on this Mac
  local where pid when
  [ -f "$META/active/owner" ] || return 1
  read -r where pid when < "$META/active/owner"
  if alive "$pid" "$when"; then printf '%s' "$where"; return 0; fi
  rm -rf "$META/active"; return 1
}

case "$VERB" in

version) echo ok ;;

probe)
  tools_path
  say system "$(uname -s)"
  if silicon; then say cpu arm64; else say cpu "$(uname -m)"; fi
  say session "$(uname -m)"
  say rosetta "$(sysctl -n sysctl.proc_translated 2>/dev/null)"
  arch -x86_64 /usr/bin/true >/dev/null 2>&1 && say runs_x64 1
  say macos "$(sw_vers -productVersion 2>/dev/null)"
  say name "$(scutil --get ComputerName 2>/dev/null)"
  say host "$(scutil --get LocalHostName 2>/dev/null)"
  say free_kb "$(df -Pk "$HOME" | awk 'NR==2 {print $4}')"
  # Without the Apple tools, `xcodebuild` and `git` are stubs that open an
  # installation window on the Mac: xcode-select answers without one.
  dev="$(xcode-select -p 2>/dev/null)"
  say developer "$dev"
  case "$dev" in
    '') ;;
    *CommandLineTools*) ;;
    *)
      out="$(xcodebuild -version 2>&1)"; code=$?
      if [ $code -eq 0 ]; then
        say xcode "$(printf '%s\n' "$out" | sed -n 's/^Xcode //p')"
        say ios_sdk "$(xcodebuild -showsdks 2>/dev/null | sed -n 's/.*-sdk iphoneos//p' | tail -n 1)"
      else case "$out" in *license*|*licence*) say xcode_license 1 ;; esac; say xcode_error "$out"; fi ;;
  esac
  has node && say node "$(node -v 2>/dev/null)"
  has npm && say npm "$(npm -v 2>/dev/null)"
  has pnpm && say pnpm 1
  has yarn && say yarn 1
  has bun && say bun 1
  has cargo && say cargo "$(cargo -V 2>/dev/null)"
  if has rustup; then say rustup 1; say rust_targets "$(rustup target list --installed 2>/dev/null | tr '\n' ' ')"
  elif has rustc; then say rust_targets "$(rustc -vV 2>/dev/null | sed -n 's/^host: //p')"; fi
  has flutter && say flutter 1
  has pod && say pods 1
  if [ -n "$dev" ]; then
    say identities "$(security find-identity -v -p codesigning 2>/dev/null | sed -n 's/^ *[0-9]*) [0-9A-F]* "\(.*\)"$/\1/p' | tr '\n' '|')"
  fi
  exit 0 ;;

# Can a session opened by SSH sign with this certificate? A throwaway file
# says so before a long build.
signing)
  tools_path
  identity="$(security find-identity -v -p codesigning 2>/dev/null | grep -F -- "$A1" | sed -n 's/^ *[0-9]*) \([0-9A-F]*\) .*/\1/p' | head -n 1)"
  [ -n "$identity" ] || { say signing no_identity; exit 0; }
  probe="$(mktemp -d "${TMPDIR:-/tmp}/zaalis-sign.XXXXXX")" || fail disk_full
  cp /usr/bin/true "$probe/probe"
  if out="$(codesign --force --timestamp=none --sign "$identity" "$probe/probe" 2>&1 </dev/null)"; then say signing ok
  else case "$out" in *errSecInternalComponent*|*"nteraction is not allowed"*) say signing keychain_locked ;; *) say signing "failed $out" ;; esac; fi
  rm -rf "$probe" ;;

# stdin: paths separated by NUL. Answers "<sha256>  <path>" for those present.
hashes)
  project "$A1"
  mkdir -p "$P" "$M" || fail disk_full
  cd "$P" || fail disk_full
  if has shasum; then xargs -0 shasum -a 256 -- 2>/dev/null; else xargs -0 sha256sum -- 2>/dev/null; fi
  exit 0 ;;

sent) project "$A1"; [ -f "$M/sent" ] && cat "$M/sent"; exit 0 ;;

# stdin: paths to delete, NUL separated: only files Zaalis sent itself.
delete)
  project "$A1"; cd "$P" || exit 0
  while IFS= read -r -d '' file; do
    case "/$file/" in */../*|//*) fail bad_argument path ;; esac
    if [ -L "$file" ] || [ ! -d "$file" ]; then rm -f -- "$file"; fi
    dir="$(dirname -- "$file")"
    while [ "$dir" != . ] && rmdir -- "$dir" 2>/dev/null; do dir="$(dirname -- "$dir")"; done
  done
  exit 0 ;;

# stdin: a tar archive made by the PC.
extract)
  project "$A1"; mkdir -p "$P" && cd "$P" || fail disk_full
  out="$(tar -xpmf - 2>&1)" || { case "$out" in *"No space left"*|*"disk full"*) fail disk_full ;; *) fail connection_lost "$(printf '%s' "$out" | tail -n 1)" ;; esac; } ;;

commit) # stdin: the full list of files now sent
  project "$A1"; mkdir -p "$M" && cat > "$M/sent.part" && mv -f "$M/sent.part" "$M/sent" || fail disk_full ;;

put) # stdin: one of the files that describe a run
  project "$A1"; run_dir "$A2"
  case "$A3" in command.sh|artifacts) ;; *) fail bad_argument name ;; esac
  mkdir -p "$R" && cat > "$R/$A3.part" && mv -f "$R/$A3.part" "$R/$A3" || fail disk_full ;;

# start <project> <run> <longest duration in seconds>
start)
  project "$A1"; run_dir "$A2"
  [ -f "$R/command.sh" ] || fail bad_argument command
  case "$A3" in ''|*[!0-9]*) fail bad_argument timeout ;; esac
  if [ -f "$R/started" ]; then echo started; exit 0; fi
  if other="$(busy)"; then echo "busy $other"; exit 0; fi
  mkdir "$META/active" 2>/dev/null || { echo "busy ?"; exit 0; }
  : > "$R/log"; : > "$R/started"
  # Its own process group, and nothing left open on the SSH session: it goes
  # on when the network does not.
  # (`nohup` is avoided: on macOS it fails without a console.)
  trap '' HUP
  set -m
  "$BASH" "$SELF" supervise "$1" "$2" "$3" </dev/null >/dev/null 2>&1 &
  for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do [ -f "$META/active/owner" ] && break; sleep 0.1; done
  echo started ;;

supervise)
  project "$A1"; run_dir "$A2"; limit="$A3"
  printf '%s %s %s\n' "$A1/$A2" "$$" "$(born $$)" > "$META/active/owner.part"
  cp "$META/active/owner.part" "$R/supervisor"; mv -f "$META/active/owner.part" "$META/active/owner"
  tools_path
  # What is built is meant for others: readable by every account.
  umask 022
  cd "$P" || exit 1
  : > "$R/since"; sleep 1
  ZAALIS_OUT="$R/made"; export ZAALIS_OUT; mkdir -p "$ZAALIS_OUT"
  awake=''; has caffeinate && awake='caffeinate -i -m -s'
  set -m
  $awake "$BASH" "$R/command.sh" >> "$R/log" 2>&1 </dev/null &
  build=$!
  set +m
  echo "$build" > "$R/pid"
  spent=0; why=''
  while kill -0 "$build" 2>/dev/null; do
    if [ -f "$R/stop" ]; then why=stopped; end_family "$build"; break; fi
    if [ "$spent" -ge "$((limit * 2))" ]; then why=timeout; end_family "$build"; break; fi
    sleep 0.5; spent=$((spent + 1))
  done
  wait "$build" 2>/dev/null; code=$?
  [ -f "$R/stop" ] && why=stopped
  if [ -z "$why" ]; then
    if [ $code -eq 0 ]; then
      why=ok; echo collecting > "$R/stage"
      "$BASH" "$SELF" collect "$1" "$2" >/dev/null 2>> "$R/log" || why=collect_failed
    else why=failed; fi
  fi
  printf 'result=%s\nexit=%s\n' "$why" "$code" > "$R/done.part"
  mv -f "$R/done.part" "$R/done"
  rm -rf "$META/active"
  # Keep the last five builds of the project.
  ls -1t "$M/runs" | tail -n +6 | while IFS= read -r old; do rm -rf "$M/runs/$old"; done ;;

# Gathers what the build produced. Each line of `artifacts`: kind<TAB>pattern.
collect)
  project "$A1"; run_dir "$A2"; cd "$P" || exit 1
  tools_path
  rm -rf "$R/out"; mkdir -p "$R/out"; : > "$R/list"
  find_in() { # kind, pattern, extra test
    case "$1" in
      path) find . -type d \( -name node_modules -o -name .git -o -name dist-mac \) -prune -o -path "./$2" "${@:3}" -print0 ;;
      search) find . -type d \( -name node_modules -o -name .git -o -name Pods -o -name dist-mac -o -name DerivedData -o -name deps \) -prune \
        -o \( -name '*.dmg' -o -name '*.pkg' -o -name '*.ipa' -o -name '*.app' \) "${@:3}" -print0 ;;
      made) find "$R/made" -mindepth 1 -maxdepth 1 -print0 ;;
    esac
  }
  while IFS="$(printf '\t')" read -r kind pattern; do
    [ -n "$kind" ] || continue
    before="$(wc -c < "$R/list")"
    if [ "$kind" = made ]; then find_in made >> "$R/list"; continue; fi
    find_in "$kind" "$pattern" -newer "$R/since" >> "$R/list"
    # An up-to-date build rewrites nothing: its last files are the right ones.
    [ "$(wc -c < "$R/list")" -gt "$before" ] || [ "$kind" = search ] || find_in "$kind" "$pattern" >> "$R/list"
  done < "$R/artifacts"
  count=0
  while IFS= read -r -d '' item; do
    case "$item" in */*.app/*) continue ;; esac
    name="$(basename -- "$item")"
    # The folder of a Rust target says which processor the file is for.
    case "$item" in *aarch64-apple-*) tag=-arm64 ;; *x86_64-apple-*) tag=-x64 ;; *) tag='' ;; esac
    pack=''
    if [ -d "$item" ]; then
      case "$name" in *.app) pack=1; target="${name%.app}$tag.app.zip" ;; *) continue ;; esac
    else
      case "$name" in *.*) target="$name" ;; *) pack=1; target="$name$tag.zip" ;; esac
    fi
    if [ -e "$R/out/$target" ]; then
      target="$(printf '%s' "${item#./}" | tr / -)"; [ -n "$pack" ] && target="$target.zip"
      [ -e "$R/out/$target" ] && continue
    fi
    # ditto keeps the rights, the links and the signature of an application.
    if [ -n "$pack" ]; then ditto -c -k --sequesterRsrc --keepParent "$item" "$R/out/$target" || exit 1
    else cp -p "$item" "$R/out/$target" || exit 1; fi
    count=$((count + 1)); [ $count -ge 40 ] && break
  done < "$R/list"
  rm -rf "$R/made"
  cd "$R/out" && : > "$R/sums"
  for file in *; do
    [ -f "$file" ] || continue
    printf '%s %s %s\n' "$(sum < "$file" | cut -d ' ' -f 1)" "$(wc -c < "$file" | tr -d ' ')" "$file" >> "$R/sums"
  done
  exit 0 ;;

status)
  project "$A1"; run_dir "$A2"
  if [ ! -f "$R/started" ]; then say state none; exit 0; fi
  say size "$(wc -c < "$R/log" | tr -d ' ')"
  if [ -f "$R/done" ]; then say state 'done'; cat "$R/done"; exit 0; fi
  if [ -f "$R/supervisor" ]; then
    read -r where pid when < "$R/supervisor"
    if alive "$pid" "$when"; then say state running; say stage "$(cat "$R/stage" 2>/dev/null || echo building)"; exit 0; fi
    [ -f "$R/done" ] && { say state 'done'; cat "$R/done"; exit 0; }
  fi
  say state lost ;;

# follow <project> <run> <bytes already received>: the log as it grows.
follow)
  project "$A1"; run_dir "$A2"; at="$A3"
  case "$at" in ''|*[!0-9]*) fail bad_argument offset ;; esac
  read -r where pid when < "$R/supervisor" 2>/dev/null
  while :; do
    over=0; [ -f "$R/done" ] && over=1
    [ $over = 1 ] || alive "${pid:-}" "${when:-}" || over=1
    size="$(wc -c < "$R/log" | tr -d ' ')"
    if [ "$size" -gt "$at" ]; then
      tail -c "+$((at + 1))" "$R/log" | head -c "$((size - at))" || exit 0
      at=$size
    fi
    [ $over = 1 ] && exit 0
    sleep 0.4
  done ;;

stop)
  project "$A1"; run_dir "$A2"; [ -d "$R" ] || exit 0
  : > "$R/stop"
  for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25 26 27 28 29 30; do
    [ -f "$R/done" ] && exit 0
    read -r where pid when < "$R/supervisor" 2>/dev/null || break
    alive "$pid" "$when" || break
    sleep 0.3
  done
  # The supervisor is gone or stuck: end the build from here.
  [ -f "$R/pid" ] && end_family "$(cat "$R/pid")"
  [ -f "$R/done" ] || printf 'result=stopped\nexit=130\n' > "$R/done"
  busy >/dev/null; exit 0 ;;

files) project "$A1"; run_dir "$A2"; [ -f "$R/sums" ] && cat "$R/sums"; exit 0 ;;

# fetch <project> <run> <file> <bytes already received>
fetch)
  project "$A1"; run_dir "$A2"
  case "$A3" in ''|.*|*/*) fail bad_argument file ;; esac
  case "$A4" in ''|*[!0-9]*) fail bad_argument offset ;; esac
  [ -f "$R/out/$A3" ] || fail bad_download
  exec tail -c "+$((A4 + 1))" "$R/out/$A3" ;;

authorize) # stdin: one public key line, added once
  IFS= read -r line
  case "$line" in *'ssh-ed25519 '*) ;; *) fail bad_argument key ;; esac
  mkdir -p "$HOME/.ssh" && chmod 700 "$HOME/.ssh" || fail disk_full
  keys="$HOME/.ssh/authorized_keys"; touch "$keys" && chmod 600 "$keys" || fail disk_full
  if ! grep -qxF -- "$line" "$keys"; then
    [ -s "$keys" ] && [ -n "$(tail -c 1 "$keys")" ] && echo >> "$keys"
    printf '%s\n' "$line" >> "$keys" || fail disk_full
  fi ;;

revoke) # <base64 of the public key>: only the line that holds it goes away
  keys="$HOME/.ssh/authorized_keys"
  case "$A1" in ''|*[!A-Za-z0-9+/=]*) fail bad_argument key ;; esac
  [ -f "$keys" ] || exit 0
  # Written in place, so that a link or special rights are kept.
  kept="$(grep -vF -- " $A1" "$keys"; printf x)"; kept="${kept%x}"
  cp -p "$keys" "$keys.zaalis-backup" && printf '%s' "$kept" > "$keys" && rm -f "$keys.zaalis-backup" ;;

*) fail bad_argument verb ;;
esac

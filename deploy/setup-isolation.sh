#!/bin/bash
# One-time setup: isolate #work from the home side of atomserver.
#
#   claudebot  runs the Discord bot. Can't read /home/tom or /home/work.
#   tom        runs Claude for home channels (claude-runner-tom), as before.
#   work       runs Claude for #work (claude-runner-work), sandboxed, holds
#              all work logins. No sudo, no docker.
#
# Safe to re-run. Usage: sudo bash deploy/setup-isolation.sh
set -euo pipefail

REPO=/home/tom/claude-code-discord-bot
HOME_BASE=/home/tom/discord-claude-integration
WORK_BASE=/home/work/discord-claude-integration
ENV_DIR=/etc/claude-discord-bot
STATE=/var/lib/claude-discord-bot

[[ $EUID -eq 0 ]] || { echo "Run with sudo." >&2; exit 1; }
step() { echo; echo "== $*"; }
fail() { echo "!! $*" >&2; exit 1; }

step "Preflight"
[[ -f $REPO/src/runner/runner.ts ]] || fail "Bot code not found at $REPO"
[[ -x /home/tom/.bun/bin/bun ]] || fail "bun not found at /home/tom/.bun/bin/bun"
command -v rsync >/dev/null || apt-get install -y rsync
echo "ok"

step "Users"
if ! id claudebot &>/dev/null; then
  useradd --system --home-dir "$STATE" --no-create-home --shell /usr/sbin/nologin claudebot
  echo "created claudebot"
fi
if ! id work &>/dev/null; then
  useradd --create-home --shell /bin/bash work
  passwd -l work >/dev/null  # no password logins; use: sudo -iu work
  echo "created work"
fi
chmod 700 /home/work
for g in sudo docker adm tom; do
  if id -nG work | tr ' ' '\n' | grep -qx "$g"; then gpasswd -d work "$g"; fi
done
if id -nG tom | tr ' ' '\n' | grep -qx work; then gpasswd -d tom work; fi
echo "claudebot: $(id claudebot)"
echo "work:      $(id work)"

step "bun (root-owned copy, so tom can't swap the binary the bot and work runner use)"
install -o root -g root -m 755 /home/tom/.bun/bin/bun /usr/local/bin/bun
/usr/local/bin/bun --version

step "Bot config -> $ENV_DIR/env (root-only; systemd passes it to the bot)"
mkdir -p "$ENV_DIR"; chmod 700 "$ENV_DIR"
if [[ ! -f $ENV_DIR/env ]]; then
  [[ -f $REPO/.env ]] || fail "No $REPO/.env to migrate"
  grep -E '^(DISCORD_TOKEN|ALLOWED_USER_ID|BASE_FOLDER|MCP_[A-Z_]+|STRICT_CHANNELS)=' "$REPO/.env" > "$ENV_DIR/env"
fi
chmod 600 "$ENV_DIR/env"
echo
echo "The current bot token has been readable by tom. Reset it now:"
echo "  discord.com/developers/applications -> your bot -> Bot -> Reset Token"
read -r -s -p "Paste the NEW token (or press Enter to keep the current one): " NEW_TOKEN; echo
if [[ -n "$NEW_TOKEN" ]]; then
  grep -v '^DISCORD_TOKEN=' "$ENV_DIR/env" > "$ENV_DIR/env.new" || true
  printf 'DISCORD_TOKEN=%s\n' "$NEW_TOKEN" >> "$ENV_DIR/env.new"
  install -m 600 "$ENV_DIR/env.new" "$ENV_DIR/env"; rm -f "$ENV_DIR/env.new"
  echo "token updated"
fi
unset NEW_TOKEN
if [[ -f $REPO/.env ]] && grep -q '^DISCORD_TOKEN=' "$REPO/.env"; then
  grep -v '^DISCORD_TOKEN=' "$REPO/.env" > "$REPO/.env.new" || true
  echo "# DISCORD_TOKEN now lives in $ENV_DIR/env (root-only)" >> "$REPO/.env.new"
  mv "$REPO/.env.new" "$REPO/.env"; chown tom:tom "$REPO/.env"; chmod 600 "$REPO/.env"
  echo "removed the token from $REPO/.env"
fi

step "Bot state -> $STATE"
mkdir -p "$STATE"
if [[ -f $REPO/sessions.db && ! -f $STATE/sessions.db ]]; then
  cp "$REPO/sessions.db" "$STATE/sessions.db"
  echo "copied sessions.db (home channels keep their conversations)"
fi
chown -R claudebot:claudebot "$STATE"; chmod 700 "$STATE"

step "#work folder -> $WORK_BASE/work"
mkdir -p "$WORK_BASE/work"
if [[ -d $HOME_BASE/work ]]; then
  cp -an "$HOME_BASE/work/." "$WORK_BASE/work/"
  rm -rf "$HOME_BASE/work"
  echo "moved #work folder out of tom's home"
fi
chown -R work:work /home/work/discord-claude-integration

step "Lock down /mnt/Barno/notes.txt"
if [[ -f /mnt/Barno/notes.txt ]]; then
  chown tom:tom /mnt/Barno/notes.txt; chmod 600 /mnt/Barno/notes.txt
  ls -l /mnt/Barno/notes.txt
fi

step "Install code, deploy command and services"
install -o root -g root -m 755 "$REPO/deploy/claude-bot-deploy" /usr/local/sbin/claude-bot-deploy
for u in claude-discord-bot claude-runner-tom claude-runner-work; do
  install -o root -g root -m 644 "$REPO/deploy/$u.service" "/etc/systemd/system/$u.service"
done
systemctl daemon-reload
systemctl enable claude-runner-tom claude-runner-work claude-discord-bot >/dev/null
/usr/local/sbin/claude-bot-deploy --yes

step "Checks"
ok=1
check() { if eval "$2" &>/dev/null; then echo "  PASS  $1"; else echo "  FAIL  $1"; ok=0; fi; }
nope()  { if eval "$2" &>/dev/null; then echo "  FAIL  $1"; ok=0; else echo "  PASS  $1"; fi; }
sleep 2
for u in claude-runner-tom claude-runner-work claude-discord-bot; do check "$u running" "systemctl is-active --quiet $u"; done
nope  "approval server (3001) not reachable from the LAN" "ss -tlnH | awk '{print \$4}' | grep -E '^(\\*|0\\.0\\.0\\.0|\\[::\\]):3001\$'"
check "approval server listening on loopback"         "ss -tlnH | awk '{print \$4}' | grep -qx '127.0.0.1:3001'"
nope  "tom can't reach the work runner"                "sudo -u tom test -x /run/claude-runner-work"
nope  "tom can't read /home/work"                      "sudo -u tom ls /home/work"
nope  "tom can't read the bot config"                  "sudo -u tom cat $ENV_DIR/env"
nope  "work can't read /home/tom"                      "sudo -u work ls /home/tom"
nope  "work can't read notes.txt"                      "sudo -u work cat /mnt/Barno/notes.txt"
nope  "work can't use sudo"                            "sudo -u work sudo -n true"
nope  "tom can change the bot code"                    "sudo -u tom touch /opt/claude-discord-bot/src/index.ts"
nope  "work can change the bot code"                   "sudo -u work touch /opt/claude-discord-bot/src/index.ts"

# Look inside the real work sandbox (the runner's own mount namespace), as work.
PID=$(systemctl show -p MainPID --value claude-runner-work)
if [[ -n $PID && $PID != 0 ]]; then
  inbox() { nsenter -t "$PID" -m -- setpriv --reuid=work --regid=work --init-groups -- bash -c "$1"; }
  nope  "sandbox: /home/tom invisible"         "inbox 'ls /home/tom'"
  nope  "sandbox: /mnt/Barno invisible"        "inbox 'ls /mnt/Barno/Media'"
  nope  "sandbox: AppData not writable"        "inbox 'touch /mnt/Barno/AppData/x'"
  nope  "sandbox: /DATA invisible"             "inbox 'ls /DATA/AppData'"
  nope  "sandbox: bot config invisible"        "inbox 'ls $ENV_DIR'"
  nope  "sandbox: system files not writable"   "inbox 'touch /usr/local/bin/x'"
  check "sandbox: /home/work writable"         "inbox 'touch /home/work/.sandbox-check && rm /home/work/.sandbox-check'"
else
  echo "  FAIL  work runner not running, sandbox not checked"; ok=0
fi

echo
if [[ $ok == 1 ]]; then echo "All checks passed."; else echo "Some checks FAILED. See above."; fi
cat <<'NEXT'

Next, as the work user (sudo -iu work):
  1. Install Claude Code:   curl -fsSL https://claude.ai/install.sh | bash
  2. Log in:                ~/.local/bin/claude   (then /login, then /exit)
  3. GitHub as tomcgray:    read -s T; echo "$T" | gh auth login --with-token; unset T
                            gh auth setup-git
  4. Git identity:          git config --global user.name "Tom Gray"
                            git config --global user.email "<tomcgray's commit email>"
Then say hi in #work.

To deploy bot code changes from now on:  sudo claude-bot-deploy
NEXT

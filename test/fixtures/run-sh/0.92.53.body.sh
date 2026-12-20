exec >> "$sd/agent.log" 2>&1
ts() { date '+%Y-%m-%d %H:%M:%S'; }
note_status() { echo "$(ts) $*" > "$sd/launch-status"; }
workdir="$(pwd -P)"
have_tmux=0
command -v tmux >/dev/null 2>&1 && have_tmux=1
child=""

# Stopping the service stops the agent. launchctl kickstart -k, bootout,
# systemctl --user restart and uninstall all send TERM here; the tmux server
# daemonizes out of launchd's process group, so without this it (and claude in
# it) would outlive the job and the next run.sh would find it in the folder.
# Every wait below is `sleep & wait`, so the trap runs at once, not after a nap.
#
# Without tmux, hoai runs as a job of its OWN process group (set -m below), so
# the stop reaches the whole group: node, the expect it spawned and the claude
# under expect. TERM to node alone ended node and left expect and claude
# running in the folder. -- -<pgid> names the group; the plain pid is the
# fallback for a group that is already gone.
on_stop() {
  echo "[$(ts)] stop requested: ending agent $id"
  if [ "$have_tmux" = 1 ]; then tmux -L "$sock" kill-server >/dev/null 2>&1; fi
  if [ -n "$child" ]; then
    kill -TERM -- "-$child" >/dev/null 2>&1 || kill -TERM "$child" >/dev/null 2>&1
  fi
  exit 0
}
trap on_stop TERM INT HUP

# A server still on this agent's OWN socket was left by a run.sh that could not
# trap (SIGKILL). This run.sh supersedes it, so it goes first: left alone, its
# claude would sit in the folder and the singleton wait below would wait on our
# own orphan forever. Only this agent's socket is touched, never another server.
if [ "$have_tmux" = 1 ] && tmux -L "$sock" list-sessions >/dev/null 2>&1; then
  echo "[$(ts)] a tmux server from an earlier run is still on socket $sock; ending it before taking over"
  tmux -L "$sock" kill-server >/dev/null 2>&1
fi

# Singleton handoff: wait for any incumbent 'claude' already running in THIS
# workspace (a manual session started before Always-on was flipped, or the
# session that just installed this supervisor) to exit, so we never
# double-connect as the same assistant. Sessions in other dirs are ignored.
others_in_workdir() {
  local pid cwd
  # Match the basename so both a bare-name launch (comm=claude) and an absolute-
  # path launch (comm=/path/claude) are caught. NOTE: a node-hosted claude
  # (comm=node) isn't detected, native + path installs are.
  for pid in $(ps -axww -o pid=,comm= | awk '{n=$2; sub(/.*\//,"",n); if(n=="claude") print $1}'); do
    if [ "$(uname -s)" = "Darwin" ]; then
      cwd="$(lsof -a -d cwd -p "$pid" -Fn 2>/dev/null | sed -n 's/^n//p' | head -1)"
    else
      cwd="$(readlink "/proc/$pid/cwd" 2>/dev/null)"
    fi
    [ "$cwd" = "$workdir" ] && printf '%s ' "$pid"
  done
}
while [ -n "$(others_in_workdir)" ]; do
  echo "[$(ts)] waiting for an incumbent claude in $workdir to exit before taking over"
  note_status "outcome=waiting-for-incumbent pids=$(others_in_workdir)"
  sleep 5 & wait $!
done

fails=$(cat "$sd/failcount" 2>/dev/null || echo 0)
case "$fails" in ''|*[!0-9]*) fails=0 ;; esac
start=$(date +%s)
echo "[$(ts)] starting agent (consecutive fast-fails: $fails)"
# Which claude this launch will find by name, and what it is. A stale one used to
# exit rc=1 at once and leave no trace of which binary it was (board row 84296679).
claude_at="$(command -v claude 2>/dev/null || true)"
if [ -n "$claude_at" ]; then
  echo "[$(ts)] claude: $claude_at $("$claude_at" --version </dev/null 2>&1 | head -n 1)"
else
  echo "[$(ts)] claude: not found on the service PATH ($PATH)"
fi
# Cleared first, so a launch that dies before hoai can write its line is never
# reported with the reason the PREVIOUS launch left behind.
note_status "outcome=starting"

# The node this launch runs on. Baked at install, but a node upgrade (a new
# Homebrew keg, an nvm or asdf switch) can remove that exact file, and then
# every launch failed, and was reported as a missing plugin root because the
# root lookup below runs on it. The service PATH leads with the directory node
# was found in at install and carries the usual ones after it, so the node it
# has now is that install's successor. None at all is its own named outcome.
node_missing=0
if [ ! -f "$node_bin" ] || [ ! -x "$node_bin" ]; then
  found_node="$(command -v node 2>/dev/null || true)"
  if [ -n "$found_node" ]; then
    echo "[$(ts)] the node baked at install ($node_bin) is gone; using $found_node from the service PATH"
    node_bin="$found_node"
  else
    node_missing=1
  fi
fi

# The installPath a Claude Code install record gives the HOAI plugin, read from
# this config dir's installed_plugins.json: the record named $1
# (<plugin>@<marketplace>), or with no name THE one HOAI plugin installed
# (hoai@<any marketplace>; the name is HOAI_PLUGIN_NAME in
# bin/bgos-install-method.mjs), never one of several. Prints nothing and fails
# when there is no such record.
installed_root() { # $1 record key, or '' for the sole HOAI plugin
  local cfg="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
  "$node_bin" -e '
    const fs = require("fs");
    const [file, key] = process.argv.slice(1);
    let doc = null;
    try { doc = JSON.parse(fs.readFileSync(file, "utf8")); } catch { process.exit(1); }
    const plugins = doc && doc.plugins && typeof doc.plugins === "object" ? doc.plugins : {};
    let name = key;
    if (!name) {
      const hoai = Object.keys(plugins).filter((k) => k.lastIndexOf("@") > 0 && k.slice(0, k.lastIndexOf("@")) === "hoai");
      if (hoai.length !== 1) process.exit(1);
      name = hoai[0];
    }
    const raw = plugins[name];
    const all = Array.isArray(raw) ? raw : raw && typeof raw === "object" ? [raw] : [];
    const records = all.filter((r) => r && typeof r === "object");
    const entry = records.find((r) => r.scope === "user") || records[0];
    const found = entry && typeof entry.installPath === "string" ? entry.installPath.trim() : "";
    if (!found) process.exit(1);
    process.stdout.write(found);
  ' "$cfg/plugins/installed_plugins.json" "$1" 2>/dev/null
}

# The CURRENT plugin root, resolved now, at every launch.
root=""
if [ "$node_missing" = 0 ]; then
  case "$topology" in
    marketplace)
      root="$(installed_root "$plugin_key")" || root=""
      ;;
    clone)
      root="$clone_root"
      # The checkout recorded at install can be pruned (an npx cache npm cleaned,
      # a versioned plugin cache dir an update replaced). Before that is a
      # failure, the installed plugin's own record is asked: hoai is the same
      # launcher from either root, and the channel still comes from the folder.
      if [ ! -f "$root/bin/hoai-core.mjs" ]; then
        found_root="$(installed_root "")" || found_root=""
        if [ -n "$found_root" ] && [ -f "$found_root/bin/hoai-core.mjs" ]; then
          echo "[$(ts)] the checkout recorded at install ($clone_root) has no bin/hoai-core.mjs any more; starting hoai from the installed plugin at $found_root"
          root="$found_root"
        fi
      fi
      ;;
  esac
fi

rc=0
how="hoai exit $rc"
if [ "$node_missing" = 1 ]; then
  rc=2
  how="node missing"
  note_status "outcome=node-missing baked=\"$node_bin\""
  echo "[$(ts)] cannot launch agent $id: no node at $node_bin (baked at install) and none on the service PATH. Install a current patched Node.js 22 or 24 LTS release (minimum 22.12.0), then: hoai-agent install --assistant $id --always-on"
elif [ -z "$root" ] || [ ! -f "$root/bin/hoai-core.mjs" ]; then
  rc=2
  how="plugin root missing"
  note_status "outcome=plugin-root-missing topology=$topology key=${plugin_key:-none} root=\"${root:-none}\""
  echo "[$(ts)] cannot launch agent $id: no bin/hoai-core.mjs at the $topology plugin root (${root:-not found}). Reinstall the plugin, or run hoai-agent install again."
elif [ "$have_tmux" = 1 ]; then
  # BGOS_TMUX_SESSION and BGOS_TMUX_SOCKET in the session's environment are what
  # turn remote compact ON in the daemon (lib/compact-inject.ts). Spelled as
  # `env` arguments rather than `new-session -e`, which older tmux (3.0 and 3.1,
  # still shipped by LTS distributions) does not have.
  #
  # -f /dev/null: this call starts the agent's OWN server, and a server reads
  # the owner's ~/.tmux.conf when it starts. remain-on-exit there kept a dead
  # hoai's pane, so the wait below never ended and nothing relaunched it;
  # destroy-unattached ended the detached session at once (a crash loop); a
  # continuum restore filled the agent's server with the owner's sessions. No
  # other call here starts a server, so only this one needs it.
  #
  # hoai's stderr goes to hoai.err, read back below: the pane (its stdout and
  # stdin, which attach and remote compact use) vanishes with hoai, and with it
  # the one line that says why a hoai died before it could write launch-status
  # (a node too old to parse it, a pruned import, a fatal error).
  : > "$sd/hoai.err"
  if tmux -f /dev/null -L "$sock" new-session -d -s "$sock" -x 200 -y 50 -c "$workdir" \
      /bin/sh -c 'err=$1; shift; exec "$@" 2>>"$err"' hoai-stderr "$sd/hoai.err" \
      /usr/bin/env HOAI_SUPERVISED=1 "HOAI_SUPERVISED_ASSISTANT_ID=$id" \
      "BGOS_TMUX_SESSION=$sock" "BGOS_TMUX_SOCKET=$sock" \
      "$node_bin" "$root/bin/hoai-core.mjs"; then
    # A fixed 200x50 window (the layout this Mac's own wrapper proved): an
    # attaching terminal of another size must not reflow the agent's screen.
    tmux -L "$sock" set-option -g window-size manual >/dev/null 2>&1
    tmux -L "$sock" resize-window -t "=$sock:" -x 200 -y 50 >/dev/null 2>&1
    echo "[$(ts)] agent $id is running in tmux session $sock (remote compact ON; watch it with: hoai-agent attach --assistant $id)"
    while tmux -L "$sock" has-session -t "=$sock" 2>/dev/null; do sleep 5 & wait $!; done
    how="ran in tmux, hoai's own outcome is in launch-status"
    if [ -s "$sd/hoai.err" ]; then
      echo "[$(ts)] hoai's error output (stderr) from this launch:"
      tail -n 40 "$sd/hoai.err" | sed 's/^/  | /'
    fi
    # Still the line written before the launch: hoai ended before it measured
    # anything. Named, with its last stderr line, so status and the WEDGED line
    # say why instead of "starting".
    case "$(cat "$sd/launch-status" 2>/dev/null)" in
      *" outcome=starting")
        last="$(awk 'NF { l = $0 } END { gsub(/"/, "", l); print substr(l, 1, 200) }' "$sd/hoai.err" 2>/dev/null)"
        note_status "outcome=hoai-exited-without-status detail=\"${last:-no error output}\""
        ;;
    esac
  else
    rc=$?
    how="tmux new-session exit $rc"
    note_status "outcome=tmux-failed rc=$rc"
  fi
else
  # No tmux on this host: hoai runs here instead (expect still gives claude its
  # terminal), and remote compact is OFF, which the status line says out loud.
  note_status "outcome=starting compact=off reason=no-tmux"
  echo "[$(ts)] tmux is not installed: running agent $id without it, so remote compact is OFF"
  # Its own process group (job control on for this one job), so on_stop can
  # end hoai together with the expect and claude it starts. Off again at once:
  # nothing else here wants job control. (A run.sh killed with SIGKILL cannot
  # end the group; launchd's process group cleanup no longer reaches it either,
  # so its claude is then the incumbent the next run.sh waits for, as with a
  # session started by hand.)
  set -m
  HOAI_SUPERVISED=1 HOAI_SUPERVISED_ASSISTANT_ID="$id" "$node_bin" "$root/bin/hoai-core.mjs" &
  child=$!
  set +m
  wait "$child" || rc=$?
  child=""
  how="hoai exit $rc"
fi

# Three launches in a row whose startup screen stayed unanswered (hoai's supervised
# tail counts them in gate-unanswered, waits 60 s on each, ends that claude by its
# pid and writes outcome=gate-held:<gate> on the third). Another launch would show
# the same screen: STOP, say so once in plain words with the screen's own words,
# and wait for a person. The words follow hoai's verdict (why=): the login and theme
# screens, and an account screen hoai did not answer, are held on their first
# sighting and only the owner may answer them, and a gate whose key claude ignored (why=key-ignored:<gate>, set only when
# a key went out and claude painted nothing after it) was pressed, so "nothing was
# pressed" would be false there. The count is cleared here, so a restart (which
# ends this run.sh through the trap) starts three fresh tries. launch-status keeps
# the reason for hoai-agent status and the watcher, which reports the agent failed.
case "$(cat "$sd/launch-status" 2>/dev/null)" in
  *" outcome=gate-held:"*)
    rm -f "$sd/gate-unanswered"
    echo 0 > "$sd/failcount"
    held_screen="$(sed -n 's/.* screen="\([^"]*\)".*/\1/p' "$sd/launch-status" 2>/dev/null | head -n 1)"
    # hoai's own verdict, from before the screen's words (which could say anything).
    held_why="$(sed -n 's/^[^"]* why=\([^ ]*\).*/\1/p' "$sd/launch-status" 2>/dev/null | head -n 1)"
    case "$held_why" in
      gate-refused:account)
        # Held on the FIRST sighting. hoai answers this screen (lib/gate-block.tcl, the account rule)
        # only when the account on it is the one the agent uses now (its login, or the saved account's
        # folder HOAI chose), in the words known from Claude Code; this one did not pass, so which
        # login to continue on is the owner's choice.
        echo "[$(ts)] STOPPED: agent $id is not started again. Claude Code asks which login to continue this session on (\"This session belongs to another account\"). HOAI answers that by itself only when it can tell that the account on the screen is the one this agent uses now, and it could not tell that here. Open the folder with hoai and choose there: cd \"$workdir\" && hoai. Then restart the agent: hoai-agent restart --assistant $id" ;;
      gate-refused:copy)
        # hoai chose Copy on the account screen (its account matched), and the screen after it was not
        # the confirm screen it knows: nothing was pressed there.
        echo "[$(ts)] STOPPED: agent $id is not started again. Claude Code asked which login to continue this session on, and HOAI chose to copy it to the login this agent uses now, but the screen after that did not show the words HOAI knows, so HOAI pressed nothing there. Open the folder with hoai and choose there: cd \"$workdir\" && hoai. Then restart the agent: hoai-agent restart --assistant $id" ;;
      gate-refused:login)
        # Claude Code is signed out on this machine (gatefix3): signing in is the owner's.
        echo "[$(ts)] STOPPED: agent $id is not started again. Claude Code asks how to log in (\"Select login method\"): it is not signed in on this machine, and HOAI never signs in for the owner. Sign in once in the folder with hoai and choose there: cd \"$workdir\" && hoai. Then restart the agent: hoai-agent restart --assistant $id" ;;
      gate-refused:theme)
        # Claude Code's first run setup (gatefix3): finishing setup is the owner's. All the block knows
        # is that the theme picker is up; a config folder never set up shows it too (gatefix4).
        echo "[$(ts)] STOPPED: agent $id is not started again. Claude Code is showing its first run setup (\"Choose the text style\") and HOAI never finishes setup for the owner. Finish it once in the folder with hoai: cd \"$workdir\" && hoai. Then restart the agent: hoai-agent restart --assistant $id" ;;
      gate-selection-stuck:*)
        # An arrow went out and the marker was never read on the line it was sent for: no Enter followed.
        held_before=""
        [ "$held_why" = "gate-selection-stuck:copy" ] && held_before=", after HOAI chose to copy this session to the login this agent uses now"
        echo "[$(ts)] STOPPED: agent $id is not started again. Claude Code showed a start up screen on 3 launches in a row$held_before, and HOAI could not see its arrow key move the marker there, so it pressed no Enter on it: \"${held_screen:-no words were read}\". To try again: hoai-agent restart --assistant $id" ;;
      key-ignored:*)
        # A key went to the gate read on screen, and claude painted nothing after it (gatefix2, gatefix3).
        echo "[$(ts)] STOPPED: agent $id is not started again. Claude Code stayed on a start up screen after HOAI pressed the option it read there, on 3 launches in a row: \"${held_screen:-no words were read}\". To try again: hoai-agent restart --assistant $id" ;;
      *)
        echo "[$(ts)] STOPPED: agent $id is not started again. Claude Code showed a start up screen HOAI could not read on 3 launches in a row, and nothing was pressed on it: \"${held_screen:-no words were read}\". To try again: hoai-agent restart --assistant $id" ;;
    esac
    while :; do sleep 3600 & wait $!; done
    ;;
esac

dur=$(( $(date +%s) - start ))
if [ "$dur" -lt 20 ]; then fails=$(( fails + 1 )); else fails=0; fi
echo "$fails" > "$sd/failcount"
if [ "$fails" -ge 3 ]; then
  echo "[$(ts)] WEDGED: agent exited after ${dur}s ($how), $fails times in a row."
  # The reason the launch MEASURED (hoai's gate outcome, a refusal, a missing
  # root), not a guess. The generation 1 text blamed auth or .mcp.json for what
  # was, as often, a declined startup gate.
  echo "[$(ts)]   Last launch: $(cat "$sd/launch-status" 2>/dev/null || echo 'no launch-status was written')"
  sleep 60 & wait $!
fi
exit "$rc"

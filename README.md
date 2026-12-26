# pi-reload-all

Pi extension that registers `/reload-all` to reload extensions, skills, prompts, themes, and context files across every running interactive/RPC/web Pi session sharing the same `$XDG_STATE_HOME` (`~/.local/state/pi/reload-all.trigger`).

Busy sessions queue the reload and apply it automatically on `agent_settled`; headless `-p` / `--mode json` subagent runs (`hasUI: false`) are ignored.

## Install

```bash
pi install git:github.com/bry-guy/pi-reload-all
```

## Trigger from the shell

Any script can signal all running Pi sessions by atomically replacing the trigger file:

```bash
state_dir="${XDG_STATE_HOME:-$HOME/.local/state}/pi"
mkdir -p "$state_dir"
tmp="$state_dir/reload-all.trigger.$$.tmp"
printf '%s-%s\n' "$(date +%s)" "$$" > "$tmp"
mv -f "$tmp" "$state_dir/reload-all.trigger"
```

## Restart

`/reload` keeps the running pi process, so it misses pi updates and code that extensions hold in memory. These commands quit pi and reopen the same session in the same terminal:

- `/restart` restarts this session. It refuses while background agents are running; `/restart force` stops them.
- `/restart-all` does the same for every session on this machine. Sessions that are busy, have background agents, or have unsent text in the prompt restart after a later turn ends.

The conversation, its current model, and startup flags such as `--no-extensions` or `--tools` are kept. A prompt given on the command line is not sent again, and unsent text is lost. A `--no-session` conversation is never restarted.

An extension can't relaunch pi after it exits, so start pi through this zsh function. Without it, both commands leave the session running and say why.

```zsh
pi() {
  local -a args=("$@")
  local marker="${XDG_STATE_HOME:-$HOME/.local/state}/pi/restart.$$.$RANDOM" arg rc
  while true; do
    PI_RESTART_ARGS_FILE=$marker PI_RESTART_SHELL_PID=$$ command pi "${args[@]}"
    rc=$?
    [[ -f $marker ]] || return $rc
    args=()
    while IFS= read -rd '' arg; do args+=("$arg"); done < "$marker"
    command rm -f -- "$marker"
  done
}
```

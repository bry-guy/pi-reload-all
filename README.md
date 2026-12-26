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

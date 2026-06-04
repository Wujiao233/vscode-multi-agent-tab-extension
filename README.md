# Multi Agent Sessions

VS Code/Cursor extension for launching workspace-scoped code-agent terminal sessions from an Activity Bar view.

## Features

- Adds an `Agent Sessions` Activity Bar tab.
- Starts Codex, Claude, or configured one-click profiles from the view title `+` action.
- Supports custom profiles such as `Codex(Auto)` -> `codex --allow-all`.
- Shows only active sessions; closed or missing terminal sessions are removed from the view.
- Uses a themed Webview session list so each session item can show three lines.
- Shows status/profile on line 1, model/context on line 2, and the last meaningful agent output on line 3.
- Shows a hover/focus close action on each session item.
- Opens each session in a VS Code terminal editor tab.
- Starts profiles immediately in an extension-owned PTY, so Codex/Claude launch without opening a shell and typing the command.
- Streams PTY output back into the list and infers `ready`, `running`, and `waiting` from Codex/Claude terminal text such as `Ready`, `Working`, and approval prompts.
- Normalizes TUI animation/control output so status rows avoid raw fragments such as `$(pass)`, separator lines, and charset animation artifacts.
- Uses `tmux new-session -A` per session so Remote SSH reloads can reattach to the same remote agent process when `tmux` is available.
- Keeps `tmux` status and mouse mode disabled so terminal selection/copy and VS Code/Cursor scroll behavior stay native.

## Profiles

Add custom profiles in settings:

```json
{
  "multiAgentSessions.profiles": [
    {
      "id": "codex-auto",
      "label": "Codex(Auto)",
      "provider": "codex",
      "commandLine": "codex --allow-all",
      "model": "gpt-5.5",
      "context": "full-auto"
    }
  ]
}
```

## Commands

- `Agent Sessions: Focus`
- `Agent Sessions: New Session`
- `Agent Sessions: Open Session`
- `Agent Sessions: Stop Session`
- `Agent Sessions: Restart Session`
- `Agent Sessions: Remove Session`
- `Agent Sessions: Refresh`

## Remote SSH

The extension runs as a workspace extension. In a Remote SSH window, VS Code/Cursor starts the extension host and PTY bridge on the remote machine.

Each agent session is launched through a deterministic `tmux` session named from the saved session id. After window reload, the extension recreates the terminal editor tab and attaches back to that `tmux` session. If the saved session has no command line and no matching terminal, it is removed from the active-session view.

Codex profiles are launched with `--no-alt-screen` automatically unless the profile already includes it. That keeps Codex scrollback in the VS Code/Cursor terminal while `tmux` still keeps the underlying agent process recoverable after reload. You can still write the flag explicitly in a custom profile:

```json
{
  "multiAgentSessions.profiles": [
    {
      "id": "codex-inline",
      "label": "Codex(Inline)",
      "provider": "codex",
      "commandLine": "codex --no-alt-screen",
      "model": "default",
      "context": "workspace"
    }
  ]
}
```

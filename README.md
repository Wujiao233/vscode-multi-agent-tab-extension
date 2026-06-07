# Multi Agent Sessions

Launch, monitor, and reconnect Codex, Claude, and other code-agent terminal sessions directly from a VS Code or Cursor Activity Bar view.

## Features

- Start Codex, Claude, or custom code-agent profiles from one Activity Bar view.
- Reconnect workspace-scoped agent sessions after VS Code reloads, including Remote SSH workflows when `tmux` is available.
- Show live session status, profile, model/context, and recent meaningful agent output.
- Patch fast output-only refreshes without replacing the whole session list.
- Open every session in a terminal editor tab instead of a detached terminal panel.
- Configure reusable one-click profiles through `multiAgentSessions.profiles`.
- Keep `tmux` status and mouse mode disabled so terminal selection, copy, and VS Code/Cursor scroll behavior stay native.

## Requirements

- VS Code or Cursor compatible with VS Code engine `^1.95.0`.
- The agent CLI you want to run, such as `codex` or `claude`, must already be installed on the machine where the extension host runs.
- `tmux` is optional but recommended for Remote SSH reload and reconnect behavior.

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

You can add any command-line agent by providing a unique `id`, a display `label`, and the `commandLine` to launch.

## Commands

- `Agent Sessions: Focus`
- `Agent Sessions: New Session`
- `Agent Sessions: Open Session`
- `Agent Sessions: Stop Session`
- `Agent Sessions: Restart Session`
- `Agent Sessions: Close Session`
- `Agent Sessions: Refresh`

## Remote SSH

The extension runs as a workspace extension. In a Remote SSH window, VS Code or Cursor starts the extension host and PTY bridge on the remote machine.

Each managed agent session is launched through a deterministic `tmux` session named from the saved session id. After a window reload, the extension recreates the terminal editor tab and attaches back to that `tmux` session. If the saved session has no command line and no matching terminal, it is removed from the active-session view.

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

## Privacy and Security

Multi Agent Sessions does not collect telemetry and does not send workspace data to a service. The extension launches only the command lines configured by the user. Values configured through `multiAgentSessions.agentEnv` are passed to launched terminals and are not persisted by this extension.

Do not put secrets directly into shared settings files. Prefer local user settings or environment-specific configuration for agent tokens and credentials.

## Development

```bash
npm install
npm test
npm run typecheck
npm run compile
```

Use `npm run package:vsix` to create a local VSIX after the compile and test checks pass.

## License

MIT

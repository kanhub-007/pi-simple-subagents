# pi-simple-subagents

Simple Subagents is a minimal Pi extension that lets the main agent assign arbitrary instructions to fresh child Pi sessions. It deliberately has no specialized roles, agent files, workflows, background runner, or fleet UI.

## Install

From GitHub after publishing:

```bash
pi install git:github.com/kanhub-007/pi-simple-subagents
```

For local development:

```bash
pi -e C:/HAL/Github/pi-simple-subagents
```

## Tool

The extension provides one tool, `subagent`.

```text
Use a subagent to inspect the authentication flow, identify risks, and return the relevant files and evidence.
```

For independent work, the main agent can launch several children in one call:

```json
{
  "tasks": [
    { "task": "Inspect the authentication flow and report risks." },
    { "task": "Inspect the test suite for authentication coverage gaps." }
  ],
  "maxConcurrency": 2
}
```

### Parameters

- `task`: one complete child instruction.
- `tasks`: independent child instructions to run in parallel; maximum 8.
- `cwd`: default child working directory, relative to the parent session.
- `model`: optional model override. Defaults to the parent model.
- `maxConcurrency`: 1–8, default 4.
- `mode`: `headless` (default) or `terminal`.
- `label`: a readable name for a single child; each item in `tasks` also accepts its own `label`.

Each child starts with fresh chat context, runs in its working directory, and follows that directory's project instructions. Its final report is returned to the parent. The child does **not** receive the parent chat history, so every task must include goal, scope, constraints, and expected output.

## Dedicated terminal children

Use `mode: "terminal"` to open a persistent named Windows Terminal tab for every child:

```json
{
  "mode": "terminal",
  "tasks": [
    { "label": "Auth audit", "task": "Inspect authentication and report security risks." },
    { "label": "Test coverage", "task": "Identify missing authentication tests." }
  ]
}
```

Terminal children retain a Pi session under `.pi/generic-subagents/sessions/` in their working directory. They report their activity and final result through `.pi/generic-subagents/runs/` so the parent Fleet can follow them. When a child settles, its final report is automatically handed back to the main Pi session; results completing close together are batched into one follow-up turn. Every later task you give the same persistent terminal child produces a new handoff too. The terminal stays open after the initial task settles, allowing manual follow-up in that child session.

Terminal mode currently requires **Windows Terminal** (`wt.exe`) on Windows. Headless mode remains the default.

## Subagent Fleet

While children run, a persistent `Subagent Fleet` widget above the editor shows active and queued work. Use `/subagents` to open the live fleet inspector:

- `↑` / `↓`: select a child.
- `Enter`: inspect its task, working directory, latest activity, report, and errors.
- `Esc`: return from a child to the fleet, then return to the main Pi session.

The inspector is a view in the main Pi TUI. Children run as non-interactive JSON-mode processes, so they cannot be switched into as separate terminal sessions. Their activity and latest report update live in the inspector.

## Safety and limits

- Do not give parallel children overlapping write scopes. They share the same working tree.
- Ctrl+C aborts running children.
- Failed child exit codes and stderr are returned to the parent.
- Returned child reports are capped at Pi's normal 50 KB / 2,000-line tool-output limit.
- This extension disables itself in child processes, so subagents cannot recursively call `subagent`.

## Development

```bash
npm install
npm run typecheck
npm test
```

## License

MIT

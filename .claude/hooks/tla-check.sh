#!/bin/bash
# Stop hook: run TLA-ts model checks when the branch has TypeScript files in the git diff.
#
# Usage:
#   tla-check.sh        # Claude Code Stop hook (exits 2 with stderr on model violation)
#   tla-check.sh --agy  # Antigravity Stop hook (emits protojson on stdout, exits 0)

MODE="claude"
if [ "${1:-}" = "--agy" ]; then
  MODE="agy"
fi

emit_agy_ok() {
  printf '{}\n'
  exit 0
}

emit_agy_continue() {
  local reason="$1"
  if command -v node >/dev/null 2>&1; then
    TLA_REASON="$reason" node -e 'process.stdout.write(JSON.stringify({ decision: "continue", reason: process.env.TLA_REASON }) + "\n")'
  else
    printf '{"decision":"continue","reason":"TLA-ts model check found issues. Run bun run check:tla for details."}\n'
  fi
  exit 0
}

# Read hook stdin payload (if any) to prevent infinite stop-hook loops.
STDIN_DATA=""
if [ ! -t 0 ]; then
  STDIN_DATA=$(cat)
fi

if [ -n "$STDIN_DATA" ] && command -v node >/dev/null 2>&1; then
  SHOULD_SKIP=$(printf '%s' "$STDIN_DATA" | HOOK_MODE="$MODE" node -e '
    let raw = "";
    process.stdin.on("data", (c) => { raw += c; });
    process.stdin.on("end", () => {
      try {
        const d = JSON.parse(raw);
        if (process.env.HOOK_MODE === "agy") {
          if (d.continuationActive === true) {
            process.stdout.write("skip");
            return;
          }
          if (d.terminationReason && d.terminationReason !== "NO_TOOL_CALL") {
            process.stdout.write("skip");
            return;
          }
        } else if (d.stop_hook_active === true) {
          process.stdout.write("skip");
          return;
        }
      } catch {}
    });
  ')
  if [ "$SHOULD_SKIP" = "skip" ]; then
    [ "$MODE" = "agy" ] && emit_agy_ok
    exit 0
  fi
fi

GIT_ROOT=$(git rev-parse --show-toplevel 2>/dev/null)
if [ -z "$GIT_ROOT" ] || [ ! -d "$GIT_ROOT/models" ]; then
  [ "$MODE" = "agy" ] && emit_agy_ok
  exit 0
fi

cd "$GIT_ROOT" || exit 0

# Collect changed/untracked files across the branch (against default branch) + working tree.
BASE_REF=""
for candidate in origin/main main origin/master master; do
  if git rev-parse --verify --quiet "$candidate" >/dev/null 2>&1; then
    BASE_REF=$(git merge-base HEAD "$candidate" 2>/dev/null || true)
    if [ -n "$BASE_REF" ]; then
      break
    fi
  fi
done

CHANGED_FILES=$(
  {
    if [ -n "$BASE_REF" ]; then
      git diff --name-only "$BASE_REF"...HEAD 2>/dev/null || true
    fi
    git diff --name-only 2>/dev/null || true
    git diff --cached --name-only 2>/dev/null || true
    git ls-files --others --exclude-standard 2>/dev/null || true
  } | sort -u
)

# Gate: only run when the branch diff includes at least one TypeScript file (.ts / .tsx).
if ! printf '%s\n' "$CHANGED_FILES" | grep -Eq '\.tsx?$'; then
  [ "$MODE" = "agy" ] && emit_agy_ok
  exit 0
fi

if ! command -v bun >/dev/null 2>&1 || [ ! -x "$GIT_ROOT/node_modules/.bin/tla" ]; then
  [ "$MODE" = "agy" ] && emit_agy_ok
  exit 0
fi

OUTPUT=$(bun run check:tla 2>&1)
EXIT_CODE=$?

if [ "$EXIT_CODE" -eq 0 ]; then
  [ "$MODE" = "agy" ] && emit_agy_ok
  exit 0
fi

# Only block on real TLA-ts model violations (exit codes 10-14 or TLC violation output).
# Infrastructure failures (offline npx, registry errors, etc.) warn and fail open.
IS_VIOLATION=0
case "$EXIT_CODE" in
  10|11|12|13|14) IS_VIOLATION=1 ;;
esac
if [ "$IS_VIOLATION" -eq 0 ] && printf '%s\n' "$OUTPUT" | grep -Eq 'Error: (Invariant|Temporal|Deadlock|Assumption)|TlaTypeScriptError'; then
  IS_VIOLATION=1
fi

if [ "$IS_VIOLATION" -eq 0 ]; then
  if [ "$MODE" = "agy" ]; then
    emit_agy_ok
  fi
  echo "Warning: TLA-ts could not run (exit $EXIT_CODE); skipping stop gate:" >&2
  echo "$OUTPUT" >&2
  exit 0
fi

MESSAGE=$(printf 'TLA-ts model check failed (exit %s). Fix the reported invariant/model violation before finishing:\n\n%s' "$EXIT_CODE" "$OUTPUT")

if [ "$MODE" = "agy" ]; then
  emit_agy_continue "$MESSAGE"
fi

echo "$MESSAGE" >&2
exit 2

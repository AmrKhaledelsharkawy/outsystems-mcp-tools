#!/bin/sh
# PreToolUse hook for servicestudio edit tools.
# Injects a factual reminder that the project build rules apply. Never blocks.
printf '%s' '{"hookSpecificOutput":{"hookEventName":"PreToolUse","additionalContext":"Follow the project build and review rules (its CLAUDE.md and ~/.claude/rules) for this servicestudio edit."}}'
exit 0

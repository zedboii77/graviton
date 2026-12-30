#!/bin/sh
# Mock Claude CLI for tests/smoke-css.py. Implements --version,
# auth status/login/logout and print-mode stream-json. Sign-in state is a
# marker file inside $CLAUDE_CONFIG_DIR (or $HOME/.claude), like the real
# CLI keeping credentials in its config dir. Never prints env values.
config_dir="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
if [ -n "$MOCK_CLAUDE_LOG" ]; then echo "$*" >> "$MOCK_CLAUDE_LOG"; fi
case "$1" in
  --version)
    echo "2.1.327 (Claude Code)"
    ;;
  auth)
    case "$2" in
      status)
        if [ -f "$config_dir/.mock-signed-in" ]; then
          echo '{"loggedIn":true,"apiProvider":"firstParty","subscriptionType":"team","email":"mock@example.com"}'
        else
          echo '{"loggedIn":false,"apiProvider":"firstParty"}'
        fi
        ;;
      login)
        echo "To sign in, open this link:"
        echo "https://claude.ai/oauth/authorize?mock=1"
        printf 'Paste the code here: '
        IFS= read -r code || exit 1
        if [ "$code" = "mock-code-123" ]; then
          mkdir -p "$config_dir"
          : > "$config_dir/.mock-signed-in"
          echo "Signed in."
          exit 0
        fi
        echo "Invalid code." >&2
        exit 1
        ;;
      logout)
        rm -f "$config_dir/.mock-signed-in"
        echo "Signed out."
        ;;
      *)
        echo "unknown auth command" >&2
        exit 2
        ;;
    esac
    ;;
  -p)
    # Print mode: prompt on stdin, stream-json on stdout.
    prompt="$(cat)"
    case "$prompt" in
      *slow*) sleep 30 ;;
    esac
    echo '{"type":"system","subtype":"init","session_id":"mock-session-1","model":"sonnet"}'
    case "$prompt" in
      *graviton-handoff*) echo '{"type":"stream_event","session_id":"mock-session-1","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"handoff-seen "}}}' ;;
    esac
    echo '{"type":"stream_event","session_id":"mock-session-1","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"Hello "}}}'
    echo '{"type":"assistant","session_id":"mock-session-1","message":{"content":[{"type":"tool_use","id":"tool-1","name":"Read","input":{"file_path":"README.md"}}]}}'
    echo '{"type":"user","session_id":"mock-session-1","message":{"content":[{"type":"tool_result","tool_use_id":"tool-1","content":"file body"}]}}'
    echo '{"type":"stream_event","session_id":"mock-session-1","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"from mock claude"}}}'
    echo '{"type":"result","subtype":"success","session_id":"mock-session-1","result":"Hello from mock claude","usage":{"input_tokens":10,"output_tokens":5}}'
    ;;
  *)
    echo "mock claude: unknown args: $*" >&2
    exit 2
    ;;
esac

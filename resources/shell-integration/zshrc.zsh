# spark-shell-integration (zshrc)
#
# Emits OSC 7 (cwd) + OSC 133 A/B/C/D (prompt-start / prompt-end / pre-exec /
# command-done-with-exit-code) + OSC 633;E (escaped command line) so the host
# can detect command boundaries, identify `claude`/`codex` launches, and
# track cwd without re-parsing the prompt. `status` is a read-only special in
# zsh, so we shadow $? into `_spark_ret`.

{
  _spark_user_zdotdir="${SPARK_USER_ZDOTDIR:-$HOME}"
  [ -f "$_spark_user_zdotdir/.zshrc" ] && source "$_spark_user_zdotdir/.zshrc"
  unset _spark_user_zdotdir
}

# Follow the Active account. A plain user pane carries
# SPARK_FOLLOW_ACTIVE_ACCOUNT=1 and main rewrites
# $SPARK_HOME_DIR/shell/active-cli-env on every account switch. The file is
# data, never sourced or evaluated: only CLAUDE_CONFIG_DIR, CODEX_HOME and
# GROK_HOME lines whose value sits under this Codara home's directory for
# that CLI are honored, and a variable is only ever written when it is unset
# or itself inside that root or matches the personal home supplied at spawn.
# A different value the user exports manually is never touched.
# Cost per prompt is one builtin read of the header line: no fork, no stat,
# and an unchanged revision returns before anything else is parsed. Every
# failure (missing file, unreadable, bad header) is silent and leaves the
# environment alone. Builtins only, no subshell.
#
# Runs from precmd AND preexec. precmd alone is too late for the common
# case: the prompt is already drawn when the user switches accounts in
# Settings, so a `claude` typed next would still start under the old
# selector and only the command after it would follow. preexec runs in the
# shell right before the fork, so the switch lands on that very command.
_spark_follow_active_account() {
  emulate -L zsh
  [[ "$SPARK_FOLLOW_ACTIVE_ACCOUNT" = "1" ]] || return 0
  local spark_home="${SPARK_HOME_DIR:-$HOME/.codarastudio}"
  local file="$spark_home/shell/active-cli-env"
  local claude_root="$spark_home/claude-cli/"
  # Every call, before the revision: once the person picks a Claude home
  # or login of their own in this shell, Codara's value goes at once.
  if [[ "${SPARK_CLAUDE_ACCOUNT_DIALOG_SET-}" = 1 ]] && ! _spark_follow_codara_claude "$claude_root"; then
    _spark_follow_dialog ""
  fi
  local word version rev
  { IFS=' ' read -r word version rev < "$file"; } 2>/dev/null || return 0
  [[ "$word" = "codara-active-cli-env" ]] || return 0
  [[ -n "$rev" ]] || return 0
  [[ "$rev" = "$__SPARK_ACTIVE_ENV_REV" ]] && return 0
  local codex_root="$spark_home/codex-cli/accounts/"
  local grok_root="$spark_home/grok-cli/accounts/"
  local line value claude="" codex="" grok="" dialog=""
  {
    while IFS= read -r line || [[ -n "$line" ]]; do
      case "$line" in
        CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1) dialog=1; continue ;;
        CLAUDE_CONFIG_DIR=*|CODEX_HOME=*|GROK_HOME=*) ;;
        *) continue ;;
      esac
      value="${line#*=}"
      case "$value" in
        *[[:cntrl:]]*|*"/../"*|*"/..") continue ;;
      esac
      case "$line" in
        CLAUDE_CONFIG_DIR=*)
          case "$value" in "$claude_root"?*) claude="$value" ;; esac ;;
        CODEX_HOME=*)
          case "$value" in "$codex_root"?*) codex="$value" ;; esac ;;
        GROK_HOME=*)
          case "$value" in "$grok_root"?*) grok="$value" ;; esac ;;
      esac
    done < "$file"
  } 2>/dev/null || return 0
  _spark_follow_var CLAUDE_CONFIG_DIR "$claude_root" "$claude" "${SPARK_PERSONAL_CLAUDE_CONFIG_DIR-}"
  _spark_follow_var CODEX_HOME "$codex_root" "$codex" "${SPARK_PERSONAL_CODEX_HOME-}"
  _spark_follow_var GROK_HOME "$grok_root" "$grok" "${SPARK_PERSONAL_GROK_HOME-}"
  [[ -n "$claude" && "${CLAUDE_CONFIG_DIR-}" = "$claude" ]] && _spark_follow_codara_claude "$claude_root" || dialog=""
  _spark_follow_dialog "$dialog"
  __SPARK_ACTIVE_ENV_REV="$rev"
}

# True while Claude Code in this shell runs on a Codara home ($1, the
# claude-cli/ root) with none of the variables that pick another login
# (CLAUDE_CLI_CREDENTIAL_OVERRIDE_ENV_NAMES in
# claude-cli-profile-environment.ts; a test keeps the two lists equal).
# Builtins only: it runs before every command.
_spark_follow_codara_claude() {
  emulate -L zsh
  case "${CLAUDE_CONFIG_DIR-}" in "$1"?*) ;; *) return 1 ;; esac
  [ -z "${ANTHROPIC_API_KEY-}${ANTHROPIC_AUTH_TOKEN-}${ANTHROPIC_OAUTH_TOKEN-}${ANTHROPIC_BASE_URL-}" ] || return 1
  [ -z "${ANTHROPIC_CUSTOM_HEADERS-}${ANTHROPIC_AWS_API_KEY-}${ANTHROPIC_AWS_BASE_URL-}" ] || return 1
  [ -z "${ANTHROPIC_AWS_WORKSPACE_ID-}${ANTHROPIC_BEDROCK_BASE_URL-}${ANTHROPIC_BEDROCK_MANTLE_BASE_URL-}" ] || return 1
  [ -z "${ANTHROPIC_MANTLE_BASE_URL-}${ANTHROPIC_FOUNDRY_API_KEY-}${ANTHROPIC_FOUNDRY_AUTH_TOKEN-}" ] || return 1
  [ -z "${ANTHROPIC_FOUNDRY_BASE_URL-}${ANTHROPIC_FOUNDRY_RESOURCE-}${ANTHROPIC_VERTEX_BASE_URL-}" ] || return 1
  [ -z "${ANTHROPIC_VERTEX_PROJECT_ID-}${CLAUDE_CODE_OAUTH_TOKEN-}${CLAUDE_CODE_OAUTH_REFRESH_TOKEN-}" ] || return 1
  [ -z "${CLAUDE_CODE_OAUTH_SCOPES-}${CLAUDE_SECURESTORAGE_CONFIG_DIR-}${CLAUDE_CODE_HOST_CREDS_FILE-}" ] || return 1
  [ -z "${CLAUDE_CODE_HOST_AUTH_ENV_VAR-}${CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST-}" ] || return 1
  [ -z "${USE_LOCAL_OAUTH-}${USE_STAGING_OAUTH-}${CLAUDE_LOCAL_OAUTH_API_BASE-}${CLAUDE_CODE_USE_ANTHROPIC_AWS-}" ] || return 1
  [ -z "${CLAUDE_CODE_USE_BEDROCK-}${CLAUDE_CODE_USE_VERTEX-}${CLAUDE_CODE_USE_FOUNDRY-}" ] || return 1
  [ -z "${CLAUDE_CODE_USE_MANTLE-}${CLAUDE_CODE_SKIP_BEDROCK_AUTH-}${CLAUDE_CODE_SKIP_ANTHROPIC_AWS_AUTH-}" ] || return 1
  [ -z "${CLAUDE_CODE_SKIP_VERTEX_AUTH-}${CLAUDE_CODE_SKIP_FOUNDRY_AUTH-}${CLAUDE_CODE_SKIP_MANTLE_AUTH-}" ] || return 1
  [ -z "${AWS_BEARER_TOKEN_BEDROCK-}" ] || return 1
}

# CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1 while this shell runs Claude Code in
# Codara's live slot and the setting is on. Set only when unset, and taken
# back only while SPARK_CLAUDE_ACCOUNT_DIALOG_SET (Codara's mark) says the
# value is Codara's: a value the person set is never touched. A marked value
# the person unset turns the mark to 0, and nothing sets it again here.
_spark_follow_dialog() {
  emulate -L zsh
  if [[ -n "$1" ]]; then
    (( ${+CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG} )) && return 0
    case "${SPARK_CLAUDE_ACCOUNT_DIALOG_SET-}" in 0|1) export SPARK_CLAUDE_ACCOUNT_DIALOG_SET=0; return 0 ;; esac
    export CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1 SPARK_CLAUDE_ACCOUNT_DIALOG_SET=1
  elif [[ "${SPARK_CLAUDE_ACCOUNT_DIALOG_SET-}" = 1 ]]; then
    if [[ "${CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG-}" = 1 ]]; then unset CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG; fi
    unset SPARK_CLAUDE_ACCOUNT_DIALOG_SET
  fi
}

# Write one selector: only when the current value is unset, empty, or
# already under the managed root (the spawn-time selector and a previous
# hook write both look like that), or still matches the saved personal home.
# An empty target restores that home; an originally unset selector stays unset.
_spark_follow_var() {
  emulate -L zsh
  local name="$1" root="$2" target="$3" personal="${4-}" current
  current="${(P)name}"
  if [[ -n "$current" && "$current" != "$personal" ]]; then
    case "$current" in
      "$root"*) ;;
      *) return 0 ;;
    esac
  fi
  target="${target:-$personal}"
  if [[ -n "$target" ]]; then
    [[ "$current" = "$target" ]] || export "$name=$target"
  elif [[ -n "$current" ]]; then
    unset "$name"
  fi
}

# A `claude` or `codex` typed in a Codara pane gets Codara's hooks, MCP
# server and Codex notify as flags read from $SPARK_AGENT_ARGS_DIR (one
# argument per line, data that is never evaluated), so nothing is written
# to the user's own CLI config. Defined only when Codara set that folder and
# the user has no function of that name. An alias such as
# `claude='claude --verbose'` still reaches the function, since its
# expansion starts with that word; assigning through $functions keeps the
# alias from being expanded in the definition itself, which a `name()`
# definition would do. Management subcommands and a missing file run the
# CLI untouched. A `--settings` of the user's
# keeps Codara's out (Claude honors only the last one), and
# `--strict-mcp-config` keeps Codara's server out of that strict set.
_spark_agent_exec() {
  emulate -L zsh
  local cli="$1" file line arg own_settings=0 strict=0 skip=0
  shift
  local -a extra
  case "$cli:${1-}" in
    claude:auth|claude:mcp|claude:config|claude:doctor|claude:update|claude:upgrade|claude:install|claude:setup-token|claude:plugin|claude:plugins|claude:migrate-installer|\
    claude:agents|claude:attach|claude:logs|claude:rm|claude:stop|claude:kill|claude:respawn|claude:purge|claude:auto-mode|claude:import|claude:gateway|claude:ultrareview|\
    claude:-v|claude:--version|claude:-h|claude:--help|\
    grok:agent|grok:clone|grok:completions|grok:cursor-worker|grok:dashboard|grok:doctor|grok:du|grok:disk-usage|grok:export|grok:help|grok:inspect|grok:leader|grok:login|grok:logout|grok:mcp|grok:memory|grok:models|grok:plugin|grok:sessions|grok:setup|grok:trace|grok:update|grok:usage|grok:version|grok:v|grok:worktree|grok:wrap|grok:-h|grok:--help|grok:-v|grok:-V|grok:--version|\
    pi:-h|pi:--help|pi:-v|pi:--version|pi:[^-]*|\
    agy:-h|agy:--help|agy:-v|agy:--version|agy:[^-]*|\
    codex:login|codex:logout|codex:mcp|codex:completion|codex:update|codex:doctor|codex:sandbox|codex:debug|codex:apply|codex:plugin|codex:app-server|codex:remote-control|codex:agents|codex:--version|codex:-V|codex:--help|codex:-h)
      command "$cli" "$@"
      return ;;
  esac
  file="${SPARK_AGENT_ARGS_DIR-}/$cli/args.txt"
  if [[ -n "${SPARK_AGENT_ARGS_DIR-}" && -r "$file" ]]; then
    for arg in "$@"; do
      case "$arg" in
        --settings|--settings=*) own_settings=1 ;;
        --strict-mcp-config) strict=1 ;;
      esac
    done
    {
      while IFS= read -r line || [[ -n "$line" ]]; do
        if (( skip )); then skip=0; continue; fi
        if [[ "$line" = "--settings" ]] && (( own_settings )); then skip=1; continue; fi
        if [[ "$line" = --mcp-config=* ]] && (( strict )); then continue; fi
        extra+=("$line")
      done < "$file"
    } 2>/dev/null
  fi
  if [[ "$cli" = claude ]] && _spark_agent_own_claude; then
    ( unset CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG SPARK_CLAUDE_ACCOUNT_DIALOG_SET
      command "$cli" "${extra[@]}" "$@" )
    return
  fi
  command "$cli" "${extra[@]}" "$@"
}

# True when Codara's CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1 is still exported
# but this very `claude` runs on the person's own home or login: a prefix
# (`CLAUDE_CONFIG_DIR=~/.claude claude`) or an export earlier on the same
# line, which preexec ran before.
_spark_agent_own_claude() {
  emulate -L zsh
  [[ "${SPARK_CLAUDE_ACCOUNT_DIALOG_SET-}" = 1 && "${CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG-}" = 1 ]] || return 1
  (( $+functions[_spark_follow_codara_claude] )) || return 0
  ! _spark_follow_codara_claude "${SPARK_HOME_DIR:-$HOME/.codarastudio}/claude-cli/"
}

if [[ -n "${SPARK_AGENT_ARGS_DIR-}" ]]; then
  if (( ! $+functions[claude] )); then
    functions[claude]='_spark_agent_exec claude "$@"'
  fi
  if (( ! $+functions[codex] )); then
    functions[codex]='_spark_agent_exec codex "$@"'
  fi
  # grok, pi and agy get only the flags set in Settings > Accounts > Startup flags.
  if (( ! $+functions[grok] )); then
    functions[grok]='_spark_agent_exec grok "$@"'
  fi
  if (( ! $+functions[pi] )); then
    functions[pi]='_spark_agent_exec pi "$@"'
  fi
  if (( ! $+functions[agy] )); then
    functions[agy]='_spark_agent_exec agy "$@"'
  fi
fi

# Worker and agent sessions (Claude / Codex hosted in zsh) set this var so
# the prompt integration is skipped: its OSC writes confuse Ink-based TUIs
# that take over the alternate screen. The account-follow hook writes
# nothing to the terminal, so a pane that carries the follow flag still
# installs it: an agent pane's shell (the one left after `claude` exits)
# follows the Active account exactly like a plain pane.
if [[ "$SPARK_NO_SHELL_INTEGRATION" = "1" ]]; then
  if [[ -z "$__SPARK_HOOKS_LOADED" && "$SPARK_FOLLOW_ACTIVE_ACCOUNT" = "1" ]]; then
    __SPARK_HOOKS_LOADED=1
    autoload -Uz add-zsh-hook 2>/dev/null
    if (( $+functions[add-zsh-hook] )); then
      add-zsh-hook precmd _spark_follow_active_account
      add-zsh-hook preexec _spark_follow_active_account
    fi
    _spark_follow_active_account
  fi
  return 0 2>/dev/null
fi

# Re-source guard within a single shell (e.g. user runs `source ~/.zshrc`).
# This is NOT exported, so each nested zsh installs its own hooks; desired,
# since every interactive shell needs its own prompt integration.
if [[ -z "$__SPARK_HOOKS_LOADED" ]]; then
  __SPARK_HOOKS_LOADED=1
  autoload -Uz add-zsh-hook 2>/dev/null

  # URL-encode $PWD byte-wise so multi-byte paths stay valid in the `file://`
  # URI emitted via OSC 7. `no_multibyte` forces ${s[i]} to index bytes (not
  # code points), and LC_ALL=C keeps the [a-zA-Z0-9...] class single-byte.
  _spark_urlencode() {
    emulate -L zsh
    setopt localoptions no_multibyte
    local LC_ALL=C s="$1" i byte
    for (( i=1; i<=${#s}; i++ )); do
      byte="${s[i]}"
      case "$byte" in
        [a-zA-Z0-9/._~-]) printf '%s' "$byte" ;;
        *) printf '%%%02X' "'$byte" ;;
      esac
    done
  }

  _spark_precmd() {
    local _spark_ret=$?
    _spark_follow_active_account
    printf '\e]133;D;%s\e\\' "$_spark_ret"
    printf '\e]7;file://%s%s\e\\' "${HOST}" "$(_spark_urlencode "$PWD")"
    # Re-inject prompt-end marker in case a framework rebuilt PS1 (p10k, starship).
    if [[ "$PS1" != *$'\e]133;B\e\\'* ]]; then
      PS1=$'%{\e]133;B\e\\%}'"$PS1"
    fi
    printf '\e]133;A\e\\'
  }

  _spark_osc633_esc() {
    emulate -L zsh
    setopt localoptions no_multibyte
    local LC_ALL=C s="$1" i byte
    for (( i=1; i<=${#s}; i++ )); do
      byte="${s[i]}"
      case "$byte" in
        [\;\\]|[[:cntrl:]]) printf '\\x%02X' "'$byte" ;;
        *) printf '%s' "$byte" ;;
      esac
    done
  }

  _spark_preexec() {
    _spark_follow_active_account
    printf '\e]633;E;%s\e\\' "$(_spark_osc633_esc "$1")"
    printf '\e]133;C\e\\'
  }

  if (( $+functions[add-zsh-hook] )); then
    add-zsh-hook precmd _spark_precmd
    add-zsh-hook preexec _spark_preexec
  fi

  # spark_open: open file in editor tab via OSC 8888.
  # Usage: spark_open <file>
  spark_open() {
    local file="$1"

    if [[ -z "$file" ]]; then
      printf "usage: spark_open <file>\n" >&2
      return 1
    fi

    # Resolve relative paths relative to PWD.
    if [[ "$file" != /* ]]; then
      file="$PWD/$file"
    fi

    # Check that the path exists and is a regular file.
    if [[ ! -f "$file" ]]; then
      printf "spark_open: not a file: %s\n" "$file" >&2
      return 1
    fi

    # Emit OSC 8888 with URL-encoded file path.
    printf '\e]8888;file=%s\e\\' "$(_spark_urlencode "$file")"
  }

  # Shorthand alias.
  alias tp='spark_open'

  _spark_precmd
fi
:

# Codara shell integration for PowerShell.
#
# Emits FinalTerm OSC 133 + VS Code OSC 633 boundary markers around each
# prompt and command so the renderer can group output into per-command
# blocks. Implemented from the public OSC 133 / 633 specs; see
# https://code.visualstudio.com/docs/terminal/shell-integration for the
# wire format.
#
# Sequences emitted:
#   OSC 633 ; A ST                  prompt start
#   OSC 633 ; B ST                  prompt end
#   OSC 633 ; E ; <commandline> ST  explicit commandline (escaped)
#   OSC 633 ; C ST                  pre-execution
#   OSC 633 ; D ; <exitcode> ST     execution finished
#   OSC 633 ; P ; Cwd=<path> ST     property: cwd
#
# OSC = ESC ]   ST = BEL (0x07)

# A `claude` or `codex` typed in a Codara pane gets Codara's hooks, MCP
# server and Codex notify as flags read from $env:SPARK_AGENT_ARGS_DIR (one
# argument per line, data that is never evaluated), so nothing is written to
# the user's own CLI config. Defined before the early return below so agent
# panes get them too, and only when Codara set that folder and no function
# or alias of that name exists. Management subcommands and a missing file
# run the CLI untouched. A `--settings` of the user's keeps Codara's out
# (Claude honors only the last one), and `--strict-mcp-config` keeps
# Codara's server out of that strict set.
function Global:__Spark-AgentExec {
    param([string]$cli, [object[]]$rest)
    $target = Get-Command -Name $cli -CommandType Application, ExternalScript -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $target) {
        Write-Error "${cli}: command not found"
        return
    }
    if ($null -eq $rest) { $rest = @() }
    $first = if ($rest.Count -gt 0) { [string]$rest[0] } else { '' }
    $passThrough = if ($cli -eq 'claude') {
        @('auth', 'mcp', 'config', 'doctor', 'update', 'upgrade', 'install', 'setup-token', 'plugin', 'plugins', 'migrate-installer',
          'agents', 'attach', 'logs', 'rm', 'stop', 'kill', 'respawn', 'purge', 'auto-mode', 'import', 'gateway', 'ultrareview',
          '-v', '--version', '-h', '--help')
    } elseif ($cli -eq 'codex') {
        @('login', 'logout', 'mcp', 'completion', 'update', 'doctor', 'sandbox', 'debug', 'apply', 'plugin', 'app-server', 'remote-control', 'agents', '--version', '-V', '--help', '-h')
    } elseif ($cli -eq 'grok') {
        @('agent', 'clone', 'completions', 'cursor-worker', 'dashboard', 'doctor', 'du', 'disk-usage', 'export', 'help', 'inspect', 'leader',
          'login', 'logout', 'mcp', 'memory', 'models', 'plugin', 'sessions', 'setup', 'trace', 'update', 'usage', 'version', 'v', 'worktree', 'wrap',
          '-h', '--help', '-v', '-V', '--version')
    } else {
        @('-h', '--help', '-v', '--version')
    }
    # Pi's and agy's subcommands are not listed, so any first word that is not a flag runs it untouched.
    if (($cli -eq 'pi' -or $cli -eq 'agy') -and $first -ne '' -and -not $first.StartsWith('-')) { $passThrough = @($first) }
    $extra = @()
    $file = if ($env:SPARK_AGENT_ARGS_DIR) { Join-Path (Join-Path $env:SPARK_AGENT_ARGS_DIR $cli) 'args.txt' } else { $null }
    if ($file -and ($passThrough -cnotcontains $first) -and [System.IO.File]::Exists($file)) {
        $ownSettings = $false
        $strict = $false
        foreach ($arg in $rest) {
            $text = [string]$arg
            if ($text -ceq '--settings' -or $text.StartsWith('--settings=', [System.StringComparison]::Ordinal)) { $ownSettings = $true }
            if ($text -ceq '--strict-mcp-config') { $strict = $true }
        }
        try {
            $lines = [System.IO.File]::ReadAllLines($file)
        } catch {
            $lines = @()
        }
        for ($i = 0; $i -lt $lines.Length; $i++) {
            if ($lines[$i] -ceq '--settings' -and $ownSettings) {
                $i++
                continue
            }
            if ($strict -and $lines[$i].StartsWith('--mcp-config=', [System.StringComparison]::Ordinal)) { continue }
            $extra += $lines[$i]
        }
    }
    # Codara's CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1 is still set but this
    # very `claude` runs on the person's own home or login, set earlier on
    # the same line ($env:CLAUDE_CONFIG_DIR = '...'; claude), which the
    # prompt hook only sees after the command: the child starts without it.
    $ownClaude = $false
    if ($cli -eq 'claude' -and $env:SPARK_CLAUDE_ACCOUNT_DIALOG_SET -eq '1' -and $env:CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG -eq '1') {
        $ownClaude = $true
        if (Get-Command -Name __Spark-CodaraClaude -CommandType Function -ErrorAction SilentlyContinue) {
            $sparkHome = $env:SPARK_HOME_DIR
            if (-not $sparkHome) { $sparkHome = Join-Path $HOME '.codarastudio' }
            $sep = [System.IO.Path]::DirectorySeparatorChar
            $cmp = if ($sep -eq '\') { [System.StringComparison]::OrdinalIgnoreCase } else { [System.StringComparison]::Ordinal }
            $ownClaude = -not (__Spark-CodaraClaude ((Join-Path $sparkHome 'claude-cli') + $sep) $cmp)
        }
    }
    if (-not $ownClaude) {
        & $target @extra @rest
        return
    }
    Remove-Item -Path Env:CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG, Env:SPARK_CLAUDE_ACCOUNT_DIALOG_SET -ErrorAction SilentlyContinue
    try {
        & $target @extra @rest
    } finally {
        # Back for the prompt hook, which takes both away once it sees the
        # person's own login (it runs before every prompt).
        [System.Environment]::SetEnvironmentVariable('CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG', '1')
        [System.Environment]::SetEnvironmentVariable('SPARK_CLAUDE_ACCOUNT_DIALOG_SET', '1')
    }
}

if ($env:SPARK_AGENT_ARGS_DIR) {
    if (-not (Get-Command -Name claude -CommandType Function, Alias -ErrorAction SilentlyContinue)) {
        function Global:claude { __Spark-AgentExec 'claude' $args }
    }
    if (-not (Get-Command -Name codex -CommandType Function, Alias -ErrorAction SilentlyContinue)) {
        function Global:codex { __Spark-AgentExec 'codex' $args }
    }
    # grok, pi and agy get only the flags set in Settings > Accounts > Startup flags.
    if (-not (Get-Command -Name grok -CommandType Function, Alias -ErrorAction SilentlyContinue)) {
        function Global:grok { __Spark-AgentExec 'grok' $args }
    }
    if (-not (Get-Command -Name pi -CommandType Function, Alias -ErrorAction SilentlyContinue)) {
        function Global:pi { __Spark-AgentExec 'pi' $args }
    }
    if (-not (Get-Command -Name agy -CommandType Function, Alias -ErrorAction SilentlyContinue)) {
        function Global:agy { __Spark-AgentExec 'agy' $args }
    }
}

# Worker sessions (Claude / Codex hosted in pwsh) set this var so the
# integration is skipped: its OSC writes confuse Ink-based TUIs and the
# PSReadLine key hook can desync the cursor before claude takes over.
if ($env:SPARK_NO_SHELL_INTEGRATION -eq '1') { return }
if ($env:SPARK_SHELL_INTEGRATION_LOADED -eq '1') { return }
$env:SPARK_SHELL_INTEGRATION_LOADED = '1'

$Global:__SparkPromptStarted = $false
$Global:__SparkOriginalPrompt = $function:Prompt
$Global:__SparkLastHistoryId = 0

function Global:__Spark-Esc {
    param([string]$value)
    if ($null -eq $value) { return '' }
    $sb = [System.Text.StringBuilder]::new($value.Length)
    foreach ($ch in $value.ToCharArray()) {
        $code = [int]$ch
        if ($code -lt 0x20 -or $ch -eq ';' -or $ch -eq '\') {
            [void]$sb.AppendFormat('\x{0:X2}', $code)
        } else {
            [void]$sb.Append($ch)
        }
    }
    return $sb.ToString()
}

function Global:__Spark-Osc {
    param([string]$payload)
    return ([char]27 + ']' + $payload + [char]7)
}

# URL-encode a UTF-8 string so multi-byte paths stay valid in the `file://`
# URI emitted via OSC 7. Spec-correct (unreserved chars + slash kept as-is).
function Global:__Spark-UrlEncode {
    param([string]$s)
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($s)
    $sb = [System.Text.StringBuilder]::new($bytes.Length)
    foreach ($b in $bytes) {
        if (($b -ge 0x30 -and $b -le 0x39) -or
            ($b -ge 0x41 -and $b -le 0x5A) -or
            ($b -ge 0x61 -and $b -le 0x7A) -or
            $b -eq 0x2F -or $b -eq 0x2E -or $b -eq 0x5F -or
            $b -eq 0x7E -or $b -eq 0x2D) {
            [void]$sb.Append([char]$b)
        } else {
            [void]$sb.AppendFormat('%{0:X2}', $b)
        }
    }
    $sb.ToString()
}

# spark_open: open file in editor tab via OSC 8888.
# Usage: spark_open <file>
function Global:spark_open {
    param([Parameter(Mandatory)][string]$file)
    if (-not $file) {
        Write-Error 'usage: spark_open <file>'
        return
    }
    if (-not [System.IO.Path]::IsPathRooted($file)) {
        $file = Join-Path (Get-Location).Path $file
    }
    if (-not (Test-Path -LiteralPath $file -PathType Leaf)) {
        Write-Error "spark_open: not a file: $file"
        return
    }
    $encoded = __Spark-UrlEncode $file
    [Console]::Write((__Spark-Osc "8888;file=$encoded"))
}

Set-Alias -Name tp -Value spark_open -Scope Global -ErrorAction SilentlyContinue

# Follow the Active account. A plain user pane carries
# SPARK_FOLLOW_ACTIVE_ACCOUNT=1 and main rewrites
# $env:SPARK_HOME_DIR\shell\active-cli-env on every account switch. The file
# is data, never dot-sourced or invoked: only CLAUDE_CONFIG_DIR, CODEX_HOME
# and GROK_HOME lines whose value sits under this Codara home's directory for
# that CLI are honored, and a variable is only ever written when it is unset or itself
# inside that root or matches the personal home supplied at spawn. A different
# value the user sets manually is never touched. Cost per
# prompt is one read of the header line; an unchanged revision returns before
# anything else is parsed. Every failure (missing file, unreadable, bad
# header) is silent and leaves the environment alone.
function Global:__Spark-FollowVar {
    param([string]$name, [string]$root, [string]$target, [System.StringComparison]$cmp, [string]$personal)
    $current = [System.Environment]::GetEnvironmentVariable($name)
    if ($current -and -not $current.StartsWith($root, $cmp) -and -not [string]::Equals($current, $personal, $cmp)) { return }
    if (-not $target) { $target = $personal }
    if ($target) {
        if ($current -ne $target) { [System.Environment]::SetEnvironmentVariable($name, $target) }
    } elseif ($current) {
        [System.Environment]::SetEnvironmentVariable($name, $null)
    }
}

# The variables that pick a Claude login other than the home's
# (CLAUDE_CLI_CREDENTIAL_OVERRIDE_ENV_NAMES in
# claude-cli-profile-environment.ts; a test keeps the two lists equal).
$Global:__SparkClaudeOwnLoginNames = @(
    'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_OAUTH_TOKEN', 'ANTHROPIC_BASE_URL',
    'ANTHROPIC_CUSTOM_HEADERS', 'ANTHROPIC_AWS_API_KEY', 'ANTHROPIC_AWS_BASE_URL', 'ANTHROPIC_AWS_WORKSPACE_ID',
    'ANTHROPIC_BEDROCK_BASE_URL', 'ANTHROPIC_BEDROCK_MANTLE_BASE_URL', 'ANTHROPIC_MANTLE_BASE_URL',
    'ANTHROPIC_FOUNDRY_API_KEY', 'ANTHROPIC_FOUNDRY_AUTH_TOKEN', 'ANTHROPIC_FOUNDRY_BASE_URL',
    'ANTHROPIC_FOUNDRY_RESOURCE', 'ANTHROPIC_VERTEX_BASE_URL', 'ANTHROPIC_VERTEX_PROJECT_ID',
    'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_OAUTH_REFRESH_TOKEN', 'CLAUDE_CODE_OAUTH_SCOPES',
    'CLAUDE_SECURESTORAGE_CONFIG_DIR', 'CLAUDE_CODE_HOST_CREDS_FILE', 'CLAUDE_CODE_HOST_AUTH_ENV_VAR',
    'CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST', 'USE_LOCAL_OAUTH', 'USE_STAGING_OAUTH', 'CLAUDE_LOCAL_OAUTH_API_BASE',
    'CLAUDE_CODE_USE_ANTHROPIC_AWS', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX',
    'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDE_CODE_USE_MANTLE', 'CLAUDE_CODE_SKIP_BEDROCK_AUTH',
    'CLAUDE_CODE_SKIP_ANTHROPIC_AWS_AUTH', 'CLAUDE_CODE_SKIP_VERTEX_AUTH', 'CLAUDE_CODE_SKIP_FOUNDRY_AUTH',
    'CLAUDE_CODE_SKIP_MANTLE_AUTH', 'AWS_BEARER_TOKEN_BEDROCK'
)

# True while Claude Code in this shell runs on a Codara home ($root, the
# claude-cli root) with none of those variables set.
function Global:__Spark-CodaraClaude {
    param([string]$root, [System.StringComparison]$cmp)
    $dir = [string]$env:CLAUDE_CONFIG_DIR
    if (-not ($dir.Length -gt $root.Length -and $dir.StartsWith($root, $cmp))) { return $false }
    foreach ($name in $Global:__SparkClaudeOwnLoginNames) {
        if ([System.Environment]::GetEnvironmentVariable($name)) { return $false }
    }
    return $true
}

# CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1 while this shell runs Claude Code in
# Codara's live slot and the setting is on. Set only when unset, and taken
# back only while SPARK_CLAUDE_ACCOUNT_DIALOG_SET (Codara's mark) says the
# value is Codara's: a value the person set is never touched.
function Global:__Spark-FollowDialog {
    param([bool]$on)
    $current = [System.Environment]::GetEnvironmentVariable('CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG')
    if ($on) {
        if ($null -ne $current) { return }
        # A marked value the person removed: the mark turns to 0 and stays.
        if ($env:SPARK_CLAUDE_ACCOUNT_DIALOG_SET -eq '1' -or $env:SPARK_CLAUDE_ACCOUNT_DIALOG_SET -eq '0') {
            [System.Environment]::SetEnvironmentVariable('SPARK_CLAUDE_ACCOUNT_DIALOG_SET', '0')
            return
        }
        [System.Environment]::SetEnvironmentVariable('CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG', '1')
        [System.Environment]::SetEnvironmentVariable('SPARK_CLAUDE_ACCOUNT_DIALOG_SET', '1')
    } elseif ($env:SPARK_CLAUDE_ACCOUNT_DIALOG_SET -eq '1') {
        # Remove-Item, not SetEnvironmentVariable($null): PowerShell passes
        # $null as an empty string, which leaves the variable set elsewhere.
        if ($current -eq '1') { Remove-Item -Path Env:CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG -ErrorAction SilentlyContinue }
        Remove-Item -Path Env:SPARK_CLAUDE_ACCOUNT_DIALOG_SET -ErrorAction SilentlyContinue
    }
}

function Global:__Spark-FollowActiveAccount {
    if ($env:SPARK_FOLLOW_ACTIVE_ACCOUNT -ne '1') { return }
    try {
        $sparkHome = $env:SPARK_HOME_DIR
        if (-not $sparkHome) { $sparkHome = Join-Path $HOME '.codarastudio' }
        $file = Join-Path (Join-Path $sparkHome 'shell') 'active-cli-env'
        $sep = [System.IO.Path]::DirectorySeparatorChar
        # Windows paths compare case-insensitively; elsewhere the prefix
        # rule is byte-exact like the bash and zsh hooks.
        $cmp = if ($sep -eq '\') { [System.StringComparison]::OrdinalIgnoreCase } else { [System.StringComparison]::Ordinal }
        $claudeRoot = (Join-Path $sparkHome 'claude-cli') + $sep
        # Every call, before the revision: once the person picks a Claude
        # home or login of their own in this shell, Codara's value goes at once.
        if ($env:SPARK_CLAUDE_ACCOUNT_DIALOG_SET -eq '1' -and -not (__Spark-CodaraClaude $claudeRoot $cmp)) {
            __Spark-FollowDialog $false
        }
        # .NET reads, not Get-Content: a cmdlet that fails on a missing
        # pointer appends to $Error on every prompt, and one file read is
        # the whole per-prompt cost.
        if (-not [System.IO.File]::Exists($file)) { return }
        $reader = [System.IO.File]::OpenText($file)
        try { $header = $reader.ReadLine() } finally { $reader.Dispose() }
        if (-not $header) { return }
        $parts = ([string]$header) -split ' '
        if ($parts.Length -lt 3 -or $parts[0] -ne 'codara-active-cli-env' -or -not $parts[2]) { return }
        $rev = $parts[2]
        if ($rev -eq $Global:__SparkActiveEnvRev) { return }
        $lines = [System.IO.File]::ReadAllLines($file)
        if ($null -eq $lines) { return }
        $codexRoot = (Join-Path (Join-Path $sparkHome 'codex-cli') 'accounts') + $sep
        $grokRoot = (Join-Path (Join-Path $sparkHome 'grok-cli') 'accounts') + $sep
        $claude = ''
        $codex = ''
        $grok = ''
        $dialog = $false
        foreach ($line in @($lines)) {
            $text = [string]$line
            if ($text -ceq 'CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1') { $dialog = $true; continue }
            $eq = $text.IndexOf('=')
            if ($eq -lt 1) { continue }
            $key = $text.Substring(0, $eq)
            $value = $text.Substring($eq + 1)
            if ($key -ne 'CLAUDE_CONFIG_DIR' -and $key -ne 'CODEX_HOME' -and $key -ne 'GROK_HOME') { continue }
            if ($value -match '[\x00-\x1f\x7f]' -or $value -match '(^|[\\/])\.\.([\\/]|$)') { continue }
            if ($key -eq 'CLAUDE_CONFIG_DIR') {
                if ($value.Length -gt $claudeRoot.Length -and $value.StartsWith($claudeRoot, $cmp)) { $claude = $value }
            } elseif ($key -eq 'CODEX_HOME') {
                if ($value.Length -gt $codexRoot.Length -and $value.StartsWith($codexRoot, $cmp)) { $codex = $value }
            } else {
                if ($value.Length -gt $grokRoot.Length -and $value.StartsWith($grokRoot, $cmp)) { $grok = $value }
            }
        }
        __Spark-FollowVar 'CLAUDE_CONFIG_DIR' $claudeRoot $claude $cmp $env:SPARK_PERSONAL_CLAUDE_CONFIG_DIR
        __Spark-FollowVar 'CODEX_HOME' $codexRoot $codex $cmp $env:SPARK_PERSONAL_CODEX_HOME
        __Spark-FollowVar 'GROK_HOME' $grokRoot $grok $cmp $env:SPARK_PERSONAL_GROK_HOME
        $inSlot = $claude -and [string]::Equals($env:CLAUDE_CONFIG_DIR, $claude, $cmp) -and (__Spark-CodaraClaude $claudeRoot $cmp)
        __Spark-FollowDialog ($dialog -and $inSlot)
        $Global:__SparkActiveEnvRev = $rev
    } catch {
        # Silent by contract: the environment is left alone.
    }
}

function Global:Prompt {
    $exit = $LASTEXITCODE
    if ($null -eq $exit) { $exit = if ($?) { 0 } else { 1 } }

    __Spark-FollowActiveAccount

    $out = ''

    # We emit C live (on Enter, see PSReadLine hook below). If a TUI ate the
    # whole turn without ever yielding C (e.g. shell crash, Ctrl-C before
    # exec), fall back to the retroactive E+C path so the block still closes.
    if ($Global:__SparkPromptStarted) {
        if (-not $Global:__SparkCommandRunning) {
            $hist = Get-History -Count 1
            if ($hist -and $hist.Id -ne $Global:__SparkLastHistoryId) {
                $Global:__SparkLastHistoryId = $hist.Id
                $out += __Spark-Osc ('633;E;' + (__Spark-Esc $hist.CommandLine))
                $out += __Spark-Osc '633;C'
            }
        }
        $out += __Spark-Osc "633;D;$exit"
    }
    $Global:__SparkCommandRunning = $false

    $loc = Get-Location
    if ($loc -and $loc.Provider.Name -eq 'FileSystem') {
        $cwd = $loc.ProviderPath
        $out += __Spark-Osc ('633;P;Cwd=' + (__Spark-Esc $cwd))
        # OSC 7: classic cwd reporting consumed by VS Code, iTerm2, kitty,
        # and the Codara renderer's TerminalStrip. Forward-slashed and
        # leading-slashed for Windows so the URL parses as a real `file://`.
        $cwdNorm = $cwd -replace '\\','/'
        if ($cwdNorm -match '^[A-Za-z]:') { $cwdNorm = "/$cwdNorm" }
        $hostName = [System.Environment]::MachineName
        $out += __Spark-Osc ("7;file://$hostName" + (__Spark-UrlEncode $cwdNorm))
    }

    $out += __Spark-Osc '633;A'
    # Emit FinalTerm OSC 133 ; A so the strip's prompt-marker tracker can
    # land an inline marker. VS Code's 633 is a superset, but the strip's
    # generic OSC 7/133/8888 module also listens to plain 133.
    $out += __Spark-Osc '133;A'

    try {
        $out += & $Global:__SparkOriginalPrompt
    } catch {
        $out += "PS $cwd> "
    }

    $out += __Spark-Osc '633;B'
    $Global:__SparkPromptStarted = $true
    return $out
}

# Hook Enter so OSC 633;C fires the moment the user submits, *before* the
# command starts producing output. Without this, claude/codex run for minutes
# without the renderer knowing the pane is busy, because the next Prompt
# (which emits C retroactively) only fires once the TUI exits.
#
# We don't replace PSReadLine's AcceptLine logic; we just emit the markers
# straight to the host's RawUI BEFORE forwarding to the original handler.
# That keeps PSReadLine's cursor/selection bookkeeping intact, which is what
# previously broke when the integration tried to fully take over Enter.
if (Get-Module -ListAvailable PSReadLine) {
    Import-Module PSReadLine -ErrorAction SilentlyContinue
    # Disable inline prediction (gray-text autocomplete). PredictionSource was
    # added in PSReadLine 2.1; on Windows PowerShell 5.1 the bundled module is
    # often 2.0, where the parameter doesn't exist and -ErrorAction can't
    # suppress the binding error. Probe the cmdlet first so older hosts stay
    # silent.
    $__sparkPsrCmd = Get-Command Set-PSReadLineOption -ErrorAction SilentlyContinue
    if ($__sparkPsrCmd -and $__sparkPsrCmd.Parameters.ContainsKey('PredictionSource')) {
        Set-PSReadLineOption -PredictionSource None -ErrorAction SilentlyContinue
    }
    if (Get-Command Set-PSReadLineKeyHandler -ErrorAction SilentlyContinue) {
        $Global:__SparkAcceptLine = {
            param($key, $arg)
            $line = $null
            $cursor = $null
            [Microsoft.PowerShell.PSConsoleReadLine]::GetBufferState([ref]$line, [ref]$cursor)
            $marker = (__Spark-Osc ('633;E;' + (__Spark-Esc $line))) + (__Spark-Osc '633;C')
            [Console]::Write($marker)
            $Global:__SparkCommandRunning = $true
            # Prompt alone is too late: it ran before the user switched
            # accounts in Settings. Re-read the pointer on Enter so the
            # command about to run starts under the Active account.
            __Spark-FollowActiveAccount
            [Microsoft.PowerShell.PSConsoleReadLine]::AcceptLine($key, $arg)
        }
        Set-PSReadLineKeyHandler -Key Enter -ScriptBlock $Global:__SparkAcceptLine
        Set-PSReadLineKeyHandler -Key Ctrl+m -ScriptBlock $Global:__SparkAcceptLine
    }
}

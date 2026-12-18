export const zshCompletion = `#compdef mcp-to-codemode

_mcp_to_codemode() {
  local curcontext="$curcontext" state line
  typeset -A opt_args
  local -a commands profiles profile_files
  local state_dir
  commands=(
    'serv:Start the MCP gateway'
    'config:Manage server configuration'
    'setup:Migrate an MCP client'
    'stats:Show usage statistics'
    'completion:Generate shell completion'
  )
  state_dir=\${MCP_TO_CODEMODE_HOME:-\${XDG_CONFIG_HOME:-$HOME/.config}/mcp-to-codemode}
  if [[ -z $MCP_TO_CODEMODE_HOME && $OSTYPE == darwin* ]]; then
    state_dir="$HOME/Library/Application Support/mcp-to-codemode"
  fi
  profile_files=("$state_dir"/profiles/*.json(N))
  profiles=(manual \${profile_files:t:r})
  local -a common
  common=('(--help -h)'{--help,-h}'[Show help]' '--version[Show version]')
  _arguments -C "\${common[@]}" '1:command:->command' '*::argument:->args'
  case $state in
    command) _describe 'command' commands ;;
    args)
      case $words[1] in
        serv) _arguments '--config[Configuration file]:file:_files' '--profile[Statistics profile]:profile:($profiles)' ;;
        config) _arguments '--config[Configuration file]:file:_files' ;;
        setup) _arguments '1:client:(codex kiro)' '--scope[Migration scope]:scope:(user project all)' '--project[Project directory]:directory:_directories' '--dry-run[Preview changes]' '--undo[Restore migration]' ;;
        stats) _arguments '--json[JSON report]' '--days[Days to include]:days:' '--model-latency[Model latency in seconds]:seconds:' '--profile[Statistics profile]:profile:($profiles)' ;;
        completion) _arguments '1:shell:(zsh)' ;;
      esac ;;
  esac
}

_mcp_to_codemode "$@"
`;
